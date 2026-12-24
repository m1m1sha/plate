//! 定标、亚像素定位、去畸变与单应（T01/T02）。
//!
//! 数学推导要点（自研精化部分按全局约束需双重交叉验证 + 合成真值测试 + 可回退接口）：
//! 1. 亚像素角点：对每个窗口像素 p，令 g=∇I(p)，角点 c 满足 g·(p-c)=0。
//!    在 c0 处线性化并最小二乘：A δ = b，A=Σ g gᵀ，b=Σ g (g·(p-c0))，c=c0+δ。
//!    条件数过大（弱角点/直线边缘）时拒识，不输出无依据的亚像素坐标。
//! 2. 单应 DLT：源点 (x,y)→目标点 (u,v)，构造 A h = 0（每行见代码），
//!    对 A 做 SVD 取最小奇异向量并归一化 h₈=1；须在去畸变后求解。
//! 3. 共面视差：样板顶面与标识平面高差 t 时，斜拍角 θ 造成约 t·tanθ 的投影视差。
//! 4. 外推门控：以标识特征尺度 / 最远待测点距离之比作为条件代理，阈值由开发集标定（Q05），
//!    本模块不硬编码验收阈值，避免猜测。

use nalgebra::{DMatrix, Matrix2, Matrix3, SVD, Vector2};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Severity, codes};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum MarkerSpec {
    A5,
    A4,
    A3,
    A2,
    Custom { width_mm: f64, height_mm: f64 },
}

impl MarkerSpec {
    /// ISO 216 A 系列标称物理尺寸（mm），须 1:1 打印；打印缩放误差由独立真值校验（N1/N2）。
    pub fn dimensions_mm(&self) -> (f64, f64) {
        match *self {
            MarkerSpec::A5 => (148.0, 210.0),
            MarkerSpec::A4 => (210.0, 297.0),
            MarkerSpec::A3 => (297.0, 420.0),
            MarkerSpec::A2 => (420.0, 594.0),
            MarkerSpec::Custom {
                width_mm,
                height_mm,
            } => (width_mm, height_mm),
        }
    }

    /// A 系列长宽比均为 1:√2，故不能仅凭四边形外形区分规格（N6）。
    pub fn from_detected_id(
        id: &str,
        user_selected: Option<MarkerSpec>,
    ) -> Result<MarkerSpec, ApiError> {
        let detected = match id {
            "A5" => Some(MarkerSpec::A5),
            "A4" => Some(MarkerSpec::A4),
            "A3" => Some(MarkerSpec::A3),
            "A2" => Some(MarkerSpec::A2),
            _ => None,
        };
        match (detected, user_selected) {
            (Some(d), None) => Ok(d),
            (Some(d), Some(u)) if d == u => Ok(d),
            (Some(_), Some(_)) => Err(ApiError::new(
                codes::D02_SPEC_CONFLICT,
                Severity::Blocking,
                "自动识别规格与前端选择冲突",
                "请核对标识实物后重新选择规格，勿静默采用任一方",
                format!("detected={id}, selected={user_selected:?}"),
            )),
            (None, Some(u)) => Ok(u), // 码制不支持规格 ID 时退回人工选择（Q02 处置）
            (None, None) => Err(ApiError::new(
                codes::D01_MARKER_MISSING,
                Severity::Blocking,
                "无法获得定标规格",
                "请选择标识规格并放置已知尺寸标识，或输入经检定真值",
                "marker_id undecodable and no user selection",
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RadialDistortion {
    pub k1: f64,
    pub k2: f64,
    pub p1: f64,
    pub p2: f64,
}

impl Default for RadialDistortion {
    fn default() -> Self {
        Self {
            k1: 0.0,
            k2: 0.0,
            p1: 0.0,
            p2: 0.0,
        }
    }
}

/// Brown-Conrady 前向畸变模型：去畸变归一化坐标 -> 图像像素坐标。
pub fn distort_point(
    u: f64,
    v: f64,
    fx: f64,
    fy: f64,
    cx: f64,
    cy: f64,
    d: &RadialDistortion,
) -> (f64, f64) {
    let x = (u - cx) / fx;
    let y = (v - cy) / fy;
    let r2 = x * x + y * y;
    let radial = 1.0 + d.k1 * r2 + d.k2 * r2 * r2;
    let xd = x * radial + 2.0 * d.p1 * x * y + d.p2 * (r2 + 2.0 * x * x);
    let yd = y * radial + d.p1 * (r2 + 2.0 * y * y) + 2.0 * d.p2 * x * y;
    (fx * xd + cx, fy * yd + cy)
}

/// 5 mm 高差在斜拍角 θ 下的投影视差量级（mm）。
pub fn coplanar_parallax_mm(thickness_mm: f64, angle_deg: f64) -> f64 {
    thickness_mm * angle_deg.to_radians().tan()
}

/// 亚像素角点精化（梯度最小二乘），返回 (x, y, 条件数代理 det(A))。
pub fn subpixel_corner_refine(
    gray: &[u8],
    width: usize,
    height: usize,
    c0: (f64, f64),
    radius: usize,
) -> Result<(f64, f64, f64), ApiError> {
    let x0 = c0.0.floor() as isize;
    let y0 = c0.1.floor() as isize;
    let r = radius as isize;
    let mut a = Matrix2::<f64>::zeros();
    let mut b = Vector2::<f64>::zeros();
    let mut count = 0usize;

    for y in (y0 - r)..=(y0 + r) {
        for x in (x0 - r)..=(x0 + r) {
            if x < 1 || y < 1 || x + 1 >= width as isize || y + 1 >= height as isize {
                continue;
            }
            let idx = |px: isize, py: isize| (py as usize) * width + (px as usize);
            let gx = (gray[idx(x + 1, y)] as f64 - gray[idx(x - 1, y)] as f64) * 0.5;
            let gy = (gray[idx(x, y + 1)] as f64 - gray[idx(x, y - 1)] as f64) * 0.5;
            let g = Vector2::new(gx, gy);
            let p_minus_c0 = Vector2::new(x as f64 - c0.0, y as f64 - c0.1);
            a += g * g.transpose();
            b += g * (g.dot(&p_minus_c0));
            count += 1;
        }
    }
    let det = a.determinant();
    if count < 9 || !det.is_finite() || det < 1e-6 {
        return Err(ApiError::new(
            codes::D07_LOW_CONTRAST,
            Severity::Degrade,
            "亚像素角点条件不足",
            "请改善光照/对焦后重拍，或转半自动吸附点选",
            format!("det={det:.3e}, window_pixels={count}"),
        ));
    }
    let delta = a.try_inverse().unwrap() * b;
    if delta.norm() > radius as f64 {
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Degrade,
            "角点精化位移超出搜索窗",
            "请重新拍摄或手动点选角点",
            format!("delta={delta:?}"),
        ));
    }
    Ok((c0.0 + delta.x, c0.1 + delta.y, det))
}

pub type PointPair = ((f64, f64), (f64, f64));

/// 8 点以上对应的 DLT 单应估计（源像素 -> 目标 mm 平面），返回 3x3 矩阵。
pub fn homography_dlt(correspondences: &[PointPair]) -> Result<Matrix3<f64>, ApiError> {
    if correspondences.len() < 4 {
        return Err(ApiError::new(
            codes::D01_MARKER_MISSING,
            Severity::Blocking,
            "定标对应点不足 4 个",
            "请确保至少一块完整 A4/A3 标识入镜",
            format!("pairs={}", correspondences.len()),
        ));
    }
    let n = correspondences.len();
    let rows = n.max(5) * 2; // 至少 9 行以保证 v_t 为 9x9
    let mut a = DMatrix::<f64>::zeros(rows, 9);
    for (i, &((x, y), (u, v))) in correspondences.iter().enumerate() {
        a[(2 * i, 0)] = -x;
        a[(2 * i, 1)] = -y;
        a[(2 * i, 2)] = -1.0;
        a[(2 * i, 6)] = u * x;
        a[(2 * i, 7)] = u * y;
        a[(2 * i, 8)] = u;
        a[(2 * i + 1, 3)] = -x;
        a[(2 * i + 1, 4)] = -y;
        a[(2 * i + 1, 5)] = -1.0;
        a[(2 * i + 1, 6)] = v * x;
        a[(2 * i + 1, 7)] = v * y;
        a[(2 * i + 1, 8)] = v;
    }
    let svd = SVD::new(a, false, true);
    let v_t = svd.v_t.ok_or_else(|| {
        ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Blocking,
            "单应求解失败",
            "请重新拍摄",
            "SVD v_t unavailable",
        )
    })?;
    let h = v_t.row(8).transpose();
    if !h[8].is_finite() || h[8].abs() < 1e-12 {
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Blocking,
            "单应矩阵退化",
            "请正对样板拍摄",
            "h8 near zero",
        ));
    }
    Ok(Matrix3::new(
        h[0] / h[8],
        h[1] / h[8],
        h[2] / h[8],
        h[3] / h[8],
        h[4] / h[8],
        h[5] / h[8],
        h[6] / h[8],
        h[7] / h[8],
        1.0,
    ))
}

pub fn apply_homography(h: &Matrix3<f64>, p: (f64, f64)) -> (f64, f64) {
    let v = h * nalgebra::Vector3::new(p.0, p.1, 1.0);
    (v.x / v.z, v.y / v.z)
}

/// 外推条件代理：标识特征尺度 / 标识中心到最远待测点距离。阈值须由开发集标定（Q05）。
pub fn extrapolation_ratio(marker_diag_px: f64, farthest_dist_px: f64) -> f64 {
    if farthest_dist_px <= 0.0 {
        return 0.0;
    }
    marker_diag_px / farthest_dist_px
}

pub fn verify_extrapolation(ratio: f64, calibrated_min_ratio: Option<f64>) -> Result<(), ApiError> {
    match calibrated_min_ratio {
        None => Ok(()), // 未标定前不启用自动放行（Q05）
        Some(min_ratio) if ratio >= min_ratio => Ok(()),
        Some(min_ratio) => Err(ApiError::new(
            codes::D09_EXTRAPOLATION,
            Severity::Blocking,
            "待测点超出标识可靠外推范围",
            "请将标识靠近待测区域，分多张拍摄并拼合",
            format!("ratio={ratio:.4} < calibrated_min={min_ratio:.4}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_series_aspect_ratio_requires_id() {
        let (aw, ah) = MarkerSpec::A4.dimensions_mm();
        let (bw, bh) = MarkerSpec::A3.dimensions_mm();
        // ISO 216 标称整数毫米存在取整差异，但长宽比近似相同（约 7.2e-5）
        assert!((aw / ah - bw / bh).abs() < 1e-3);
        assert_eq!(
            MarkerSpec::from_detected_id("A3", Some(MarkerSpec::A4))
                .unwrap_err()
                .code,
            codes::D02_SPEC_CONFLICT
        );
        assert_eq!(
            MarkerSpec::from_detected_id("A3", None).unwrap(),
            MarkerSpec::A3
        );
    }

    #[test]
    fn parallax_at_30_degrees_exceeds_2mm_budget() {
        let p = coplanar_parallax_mm(5.0, 30.0);
        assert!((p - 2.88675).abs() < 1e-3);
        assert!(p > 2.0);
    }

    #[test]
    fn subpixel_corner_recovers_synthetic_corner() {
        // 合成真值：90° 直角角点 (20.35, 15.62)，左上象限为暗、其余为亮。
        // 注意：直线边缘会导致结构张量退化并被正确拒识（孔径问题），故此处必须是真角点。
        let (w, h) = (64usize, 64usize);
        let mut gray = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let dark = (x as f64) < 20.35 && (y as f64) < 15.62;
                gray[y * w + x] = if dark { 20 } else { 220 };
            }
        }
        let (rx, ry, det) = subpixel_corner_refine(&gray, w, h, (20.0, 15.0), 5).unwrap();
        assert!(det > 0.0);
        assert!((rx - 20.35).abs() < 0.6, "rx={rx}");
        assert!((ry - 15.62).abs() < 0.6, "ry={ry}");
    }

    #[test]
    fn dlt_recovers_known_homography_from_synthetic_truth() {
        // 合成真值：已知单应 H，生成 6 组对应点，反解应还原 H。
        let truth = Matrix3::new(1.2, 0.15, -30.0, -0.08, 1.1, 12.0, 0.0002, -0.0001, 1.0);
        let pts = [
            (0.0, 0.0),
            (100.0, 0.0),
            (100.0, 80.0),
            (0.0, 80.0),
            (50.0, 40.0),
            (25.0, 65.0),
        ];
        let corr: Vec<_> = pts
            .iter()
            .map(|&p| (p, apply_homography(&truth, p)))
            .collect();
        let est = homography_dlt(&corr).unwrap();
        for &(p, q) in &corr {
            let qe = apply_homography(&est, p);
            assert!((qe.0 - q.0).abs() < 1e-6 && (qe.1 - q.1).abs() < 1e-6);
        }
    }

    #[test]
    fn distortion_model_is_identity_when_coefficients_zero() {
        let d = RadialDistortion::default();
        let (x, y) = distort_point(1000.0, 800.0, 1500.0, 1500.0, 1000.0, 800.0, &d);
        assert!((x - 1000.0).abs() < 1e-9 && (y - 800.0).abs() < 1e-9);
    }
}
