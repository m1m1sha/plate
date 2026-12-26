//! 多靶跨板相对位置联合求解（docs/15 §5，A1/A2）。
//!
//! 问题：真实 S2/S4 布靶时，多张独立标定纸在板面上的相对位置未知，模板锚点先验无法用于生产。
//! 本模块在同一张图内，把「参考纸坐标系 → 图像 单应 H」与「各纸相对参考纸的二维刚体位姿 G_r」
//! 作为未知量联合求解：
//!   p_img = H(G_r(p_local))
//! 纸内角点坐标由纸内标称几何给定（角标中心 197×300 mm、边长 38 mm），尺度自带；参考纸取一张
//! 完整纸（G_ref = I），板面几何最终表达在参考纸局部坐标系中——整体刚体变换不改变长度/角度。
//!
//! 求解分两步：
//! 1. 初始化：按纸做 4-环移搜索 + Hartley 归一化 DLT 得各纸 H_r；参考纸 H_ref 作全局 H 初值，
//!    其余纸由 G_r = H_ref⁻¹ H_r 提取刚体位姿（单角标纸由 H_ref⁻¹ 反投影 + 刚体拟合）。
//! 2. 全局平差：Levenberg–Marquardt 最小化像素重投影误差，参数 = H(8) + 每张非参考纸(θ,tx,ty)；
//!    数值中心差分雅可比，正规方程 LU 求解（参数 ≤ 44、观测 ≤ 128，WASM 可用）。
//!
//! 假设与降级见 docs/15 §5.3：各纸共面、1:1 打印、同一图内、无镜像；纸仅 1 个角标时存在 4 重
//! 旋转歧义（`rotation_ambiguous=true`）；仅 1 张纸时退化为单应（`SolveMode::SingleSheet`）。

use std::collections::BTreeMap;

use nalgebra::{DMatrix, DVector, Matrix3, SVD, Vector3};
use serde::{Deserialize, Serialize};

use crate::calibration::{PointPair, apply_homography};
use crate::decoder::{Corners, MarkerDetection};
use crate::error::{ApiError, Severity, codes};
use crate::layout::{LayoutReport, SheetRole, identify_layout};
use crate::paper::{PaperFormat, marker_corners_mm};

pub use crate::paper::{MARKER_HALF_MM, MARKER_SIDE_MM};

/// A3 版式纸内角标中心（mm，纸面左上为原点，y 向下；与真实样片/合成器一致）：
/// 相对纸内序号 k = id % 4：0 右下、1 左下、2 左上、3 右上。
/// 保留为 A3 兼容常量；A4 及通用查询请用 `PaperFormat::geometry()` / `marker_local_corners_for`。
pub const MARKER_CENTERS_MM: [(i32, (f64, f64)); 4] = [
    (0, (247.0, 360.0)),
    (1, (50.0, 360.0)),
    (2, (50.0, 60.0)),
    (3, (247.0, 60.0)),
];

/// 纸内角标中心（mm，A3 版式兼容接口）；`marker_id` 须为有效 0..=49。
/// 需要指定 A3/A4 时用 `marker_center_mm_for`。
pub fn marker_center_mm(marker_id: i32) -> Option<(f64, f64)> {
    marker_center_mm_for(PaperFormat::A3, marker_id)
}

/// 指定规格的纸内角标中心（mm）
pub fn marker_center_mm_for(format: PaperFormat, marker_id: i32) -> Option<(f64, f64)> {
    format.geometry().marker_center(marker_id)
}

/// 纸内角标 4 个角点（mm，A3 版式兼容接口），顺序与检测 canonical 顺序在正向摆放时一致：
/// TL、TR、BR、BL。
pub fn marker_local_corners(marker_id: i32) -> Option<Corners> {
    marker_local_corners_for(PaperFormat::A3, marker_id)
}

/// 指定规格的纸内角标 4 个角点（mm，TL、TR、BR、BL）
pub fn marker_local_corners_for(format: PaperFormat, marker_id: i32) -> Option<Corners> {
    marker_corners_mm(format, marker_id)
}

/// 求解模式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SolveMode {
    /// 仅 1 张纸：退化为单应 DLT（无跨纸基线）
    SingleSheet,
    /// 多张纸：联合平差求解跨纸相对位置
    MultiSheet,
}

/// 单张纸的求解结果
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SheetSolution {
    pub role: SheetRole,
    pub role_code: String,
    pub markers_used: Vec<i32>,
    /// 检测角点顺序相对纸内顺序的环移（0 表示连续正向；由残差搜索得到）
    pub cyclic_shift: usize,
    pub is_reference: bool,
    /// 仅 1 个角标参与：存在 4 重旋转歧义，不用于板面定位
    pub rotation_ambiguous: bool,
    /// 纸局部 → 参考纸坐标系 刚体位姿
    pub rotation_rad: f64,
    pub translation_mm: [f64; 2],
    pub rms_px: f64,
}

/// 多靶联合求解结果
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MultiTargetSolution {
    pub layout: LayoutReport,
    /// 实际使用的标定纸版式（A3/A4；自动识别结果或调用方指定）
    pub paper_format: PaperFormat,
    pub mode: SolveMode,
    pub reference_role: SheetRole,
    pub reference_code: String,
    /// 参考纸局部坐标系（mm）→ 图像（px）单应（h22=1）
    pub plane_to_image: [[f64; 3]; 3],
    pub sheets: Vec<SheetSolution>,
    /// 被鲁棒剔除的异常角标 ID（残差超过阈值；正常图正常应为空）
    pub excluded_markers: Vec<i32>,
    pub observations: usize,
    pub parameters: usize,
    pub iterations: usize,
    /// 像素重投影残差（px）：sqrt(mean(dx²+dy²))
    pub rms_px: f64,
    pub max_px: f64,
}

impl MultiTargetSolution {
    /// 参考纸坐标系（mm）→ 图像（px）
    pub fn homography(&self) -> Matrix3<f64> {
        let m = &self.plane_to_image;
        Matrix3::new(
            m[0][0], m[0][1], m[0][2], m[1][0], m[1][1], m[1][2], m[2][0], m[2][1], m[2][2],
        )
    }

    /// 参考纸坐标系点（mm）→ 图像（px）
    pub fn plane_to_px(&self, p: (f64, f64)) -> (f64, f64) {
        apply_homography(&self.homography(), p)
    }

    /// 图像点（px）→ 参考纸坐标系（mm）
    pub fn px_to_plane(&self, px: (f64, f64)) -> Option<(f64, f64)> {
        let inv = self.homography().try_inverse()?;
        Some(apply_homography(&inv, px))
    }

    /// 指定纸局部点（mm）→ 参考纸坐标系（mm）；`sheet_index` 对应 `self.sheets` 下标
    pub fn sheet_local_to_plane(&self, sheet_index: usize, p: (f64, f64)) -> Option<(f64, f64)> {
        let s = self.sheets.get(sheet_index)?;
        let (sin, cos) = s.rotation_rad.sin_cos();
        Some((
            cos * p.0 - sin * p.1 + s.translation_mm[0],
            sin * p.0 + cos * p.1 + s.translation_mm[1],
        ))
    }
}

// ---------------- 内部数学工具 ----------------

/// 二维刚体变换：p' = R(θ) p + t
#[derive(Debug, Clone, Copy)]
struct Rigid {
    c: f64,
    s: f64,
    tx: f64,
    ty: f64,
}

impl Rigid {
    fn identity() -> Self {
        Self {
            c: 1.0,
            s: 0.0,
            tx: 0.0,
            ty: 0.0,
        }
    }

    fn apply(&self, p: (f64, f64)) -> (f64, f64) {
        (
            self.c * p.0 - self.s * p.1 + self.tx,
            self.s * p.0 + self.c * p.1 + self.ty,
        )
    }

    /// 从已按 (2,2) 归一的单应提取最接近的二维刚体（旋转取线性部分极化，平移取 (0,2)/(1,2)）
    fn from_homography_normalized(m: &Matrix3<f64>) -> Self {
        let c = 0.5 * (m[(0, 0)] + m[(1, 1)]);
        let s = 0.5 * (m[(1, 0)] - m[(0, 1)]);
        let theta = s.atan2(c);
        let (s, c) = theta.sin_cos();
        Self {
            c,
            s,
            tx: m[(0, 2)],
            ty: m[(1, 2)],
        }
    }
}

/// 二维刚体最小二乘拟合（Kabsch）：local → target
fn rigid_fit(pairs: &[PointPair]) -> Rigid {
    let n = pairs.len() as f64;
    let (mut lx, mut ly, mut px, mut py) = (0.0, 0.0, 0.0, 0.0);
    for &((x, y), (u, v)) in pairs {
        lx += x;
        ly += y;
        px += u;
        py += v;
    }
    lx /= n;
    ly /= n;
    px /= n;
    py /= n;
    let (mut a, mut b) = (0.0, 0.0);
    for &((x, y), (u, v)) in pairs {
        let (dx, dy) = (x - lx, y - ly);
        let (du, dv) = (u - px, v - py);
        a += dx * du + dy * dv;
        b += dx * dv - dy * du;
    }
    let theta = b.atan2(a);
    let (s, c) = theta.sin_cos();
    Rigid {
        c,
        s,
        tx: px - (c * lx - s * ly),
        ty: py - (s * lx + c * ly),
    }
}

fn degenerate_error(detail: impl Into<String>) -> ApiError {
    ApiError::new(
        codes::D08_PERSPECTIVE,
        Severity::Blocking,
        "多靶平面退化，无法求解跨纸单应",
        "请确保同一图内标定纸共面、无折叠/镜像，并完整拍摄至少一张纸",
        detail.into(),
    )
}

/// Hartley 归一化：质心移到原点、平均距离缩放到 √2
fn normalize_points(pts: &[(f64, f64)]) -> (Matrix3<f64>, Vec<(f64, f64)>) {
    let n = pts.len() as f64;
    let cx = pts.iter().map(|p| p.0).sum::<f64>() / n;
    let cy = pts.iter().map(|p| p.1).sum::<f64>() / n;
    let mean_d = pts
        .iter()
        .map(|p| ((p.0 - cx).powi(2) + (p.1 - cy).powi(2)).sqrt())
        .sum::<f64>()
        / n;
    let s = if mean_d > 1e-12 {
        std::f64::consts::SQRT_2 / mean_d
    } else {
        1.0
    };
    let t = Matrix3::new(s, 0.0, -s * cx, 0.0, s, -s * cy, 0.0, 0.0, 1.0);
    let norm = pts
        .iter()
        .map(|p| (s * (p.0 - cx), s * (p.1 - cy)))
        .collect();
    (t, norm)
}

/// 归一化 DLT：`src`（纸面 mm）→ `dst`（图像 px），返回 h22=1 的单应
fn dlt_normalized(src: &[(f64, f64)], dst: &[(f64, f64)]) -> Result<Matrix3<f64>, ApiError> {
    if src.len() < 4 || src.len() != dst.len() {
        return Err(ApiError::new(
            codes::D01_MARKER_MISSING,
            Severity::Blocking,
            "联合求解对应点不足 4 个",
            "请至少让一张标定纸完整入镜",
            format!("pairs={}", src.len()),
        ));
    }
    let (ts, ps) = normalize_points(src);
    let (td, pd) = normalize_points(dst);
    let n = ps.len();
    // 最小配置 4 对点只有 8 个方程（<9 个未知量）：补零行使矩阵行数 ≥ 9，
    // 零空间不变且 V_t 为完整 9×9（nalgebra 的 thin V 在 m<n 时只有 8 行，会读越界）
    let mut a = DMatrix::<f64>::zeros((2 * n).max(9), 9);
    for i in 0..n {
        let (x, y) = ps[i];
        let (u, v) = pd[i];
        a[(2 * i, 0)] = x;
        a[(2 * i, 1)] = y;
        a[(2 * i, 2)] = 1.0;
        a[(2 * i, 6)] = -u * x;
        a[(2 * i, 7)] = -u * y;
        a[(2 * i, 8)] = -u;
        a[(2 * i + 1, 3)] = x;
        a[(2 * i + 1, 4)] = y;
        a[(2 * i + 1, 5)] = 1.0;
        a[(2 * i + 1, 6)] = -v * x;
        a[(2 * i + 1, 7)] = -v * y;
        a[(2 * i + 1, 8)] = -v;
    }
    let svd = SVD::new(a, false, true);
    let v_t = svd
        .v_t
        .ok_or_else(|| degenerate_error("SVD v_t unavailable"))?;
    let row = v_t.row(8);
    let hn = Matrix3::new(
        row[0], row[1], row[2], row[3], row[4], row[5], row[6], row[7], row[8],
    );
    let td_inv = td
        .try_inverse()
        .ok_or_else(|| degenerate_error("target normalize singular"))?;
    let mut h = td_inv * hn * ts;
    if !h.iter().all(|v| v.is_finite()) {
        return Err(degenerate_error("homography non-finite"));
    }
    let w = h[(2, 2)];
    if w.abs() < 1e-12 {
        return Err(degenerate_error("h22 near zero"));
    }
    h /= w;
    Ok(h)
}

fn rms_of_residuals(r: &[f64]) -> f64 {
    let pts = (r.len() / 2).max(1) as f64;
    (r.as_chunks::<2>()
        .0
        .iter()
        .map(|c| c[0] * c[0] + c[1] * c[1])
        .sum::<f64>()
        / pts)
        .sqrt()
}

// ---------------- 求解器 ----------------

struct WorkSheet {
    role: SheetRole,
    marker_ids: Vec<i32>,
    /// 每 marker 的（纸内角点, 检测角点 canonical 顺序）
    quads: Vec<(Corners, Corners)>,
    shift: usize,
    ambiguous_rotation: bool,
    h_local_to_image: Option<Matrix3<f64>>,
}

#[derive(Clone, Copy)]
struct Obs {
    sheet: usize,
    marker: i32,
    local: (f64, f64),
    image: (f64, f64),
}

struct Model<'a> {
    n_sheets: usize,
    /// 非参考纸 → 参数块序号（0..）
    free_block: Vec<Option<usize>>,
    obs: &'a [Obs],
}

fn h_from_params(p: &[f64]) -> Matrix3<f64> {
    Matrix3::new(p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], 1.0)
}

impl Model<'_> {
    fn residuals(&self, params: &[f64], out: &mut Vec<f64>) {
        out.clear();
        let h = h_from_params(params);
        let mut poses = vec![Rigid::identity(); self.n_sheets];
        for (s, blk) in self.free_block.iter().enumerate() {
            if let Some(k) = blk {
                let theta = params[8 + 3 * k];
                let (sn, cs) = theta.sin_cos();
                poses[s] = Rigid {
                    c: cs,
                    s: sn,
                    tx: params[8 + 3 * k + 1],
                    ty: params[8 + 3 * k + 2],
                };
            }
        }
        for o in self.obs {
            let q = poses[o.sheet].apply(o.local);
            let v = h * Vector3::new(q.0, q.1, 1.0);
            if v.z.abs() < 1e-12 || !v.x.is_finite() || !v.y.is_finite() {
                out.push(1e9);
                out.push(1e9);
            } else {
                out.push(v.x / v.z - o.image.0);
                out.push(v.y / v.z - o.image.1);
            }
        }
    }
}

fn refine(model: &Model<'_>, params: &mut DVector<f64>) -> (usize, Vec<f64>, f64) {
    let p = params.len();
    let n_res = model.obs.len() * 2;
    let mut r = vec![0.0; n_res];
    model.residuals(params.as_slice(), &mut r);
    let mut cost: f64 = r.iter().map(|v| v * v).sum();
    let mut lambda = 1e-3;
    let mut iterations = 0usize;
    for iter in 0..60 {
        iterations = iter + 1;
        let mut jac = DMatrix::<f64>::zeros(n_res, p);
        let mut rp = vec![0.0; n_res];
        let mut rm = vec![0.0; n_res];
        for j in 0..p {
            let eps = 1e-6 * (1.0 + params[j].abs());
            let mut pj = params.clone();
            pj[j] += eps;
            model.residuals(pj.as_slice(), &mut rp);
            let mut mj = params.clone();
            mj[j] -= eps;
            model.residuals(mj.as_slice(), &mut rm);
            for i in 0..n_res {
                jac[(i, j)] = (rp[i] - rm[i]) / (2.0 * eps);
            }
        }
        let jt = jac.transpose();
        let a = &jt * &jac;
        let g = &jt * DVector::from_column_slice(&r);
        let neg_g = -&g;
        let mut accepted = false;
        for _ in 0..14 {
            let mut ad = a.clone();
            for j in 0..p {
                ad[(j, j)] += lambda * a[(j, j)].max(1e-12) + 1e-12;
            }
            let step = match ad.lu().solve(&neg_g) {
                Some(d) if d.iter().all(|v| v.is_finite()) => d,
                _ => {
                    lambda *= 10.0;
                    continue;
                }
            };
            let cand = params.clone() + step;
            let mut rc = vec![0.0; n_res];
            model.residuals(cand.as_slice(), &mut rc);
            let cc: f64 = rc.iter().map(|v| v * v).sum();
            if cc.is_finite() && cc < cost {
                let improvement = cost - cc;
                *params = cand;
                r = rc;
                cost = cc;
                lambda = (lambda / 3.0).max(1e-12);
                accepted = true;
                if improvement <= 1e-14 * cost.max(1e-12) {
                    return (iterations, r, cost);
                }
                break;
            }
            lambda *= 10.0;
        }
        if !accepted {
            break;
        }
    }
    (iterations, r, cost)
}

fn collect_detections(detections: &[MarkerDetection]) -> BTreeMap<i32, Corners> {
    let mut corners: BTreeMap<i32, (Corners, i32)> = BTreeMap::new();
    for d in detections {
        if SheetRole::from_id(d.id).is_none() {
            continue;
        }
        match corners.get(&d.id) {
            Some((_, ham)) if *ham <= d.hamming_distance => {}
            _ => {
                corners.insert(d.id, (d.corners_px, d.hamming_distance));
            }
        }
    }
    corners.into_iter().map(|(k, (c, _))| (k, c)).collect()
}

fn pairs_for_shift(local4: &Corners, image4: &Corners, shift: usize) -> [PointPair; 4] {
    std::array::from_fn(|i| (local4[i], image4[(i + shift) % 4]))
}

fn dlt_rms(h: &Matrix3<f64>, pairs: &[PointPair]) -> f64 {
    let ss: f64 = pairs
        .iter()
        .map(|&(l, img)| {
            let p = apply_homography(h, l);
            (p.0 - img.0).powi(2) + (p.1 - img.1).powi(2)
        })
        .sum();
    (ss / pairs.len().max(1) as f64).sqrt()
}

/// 标定纸规格自动识别结果（A3 / A4 四角标整纸版式）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaperFormatReport {
    /// 判定结果（证据不足时默认 A3，同时 `ambiguous = true`）
    pub format: PaperFormat,
    /// 假设为 A3 时各纸（≥2 角标）DLT 合并 RMS（px）
    pub a3_rms_px: Option<f64>,
    /// 假设为 A4 时各纸（≥2 角标）DLT 合并 RMS（px）
    pub a4_rms_px: Option<f64>,
    /// 参与判别的标定纸数（检出 ≥2 个角标的纸）
    pub sheets_used: usize,
    /// 参与判别的角标数
    pub markers_used: usize,
    /// 证据不足或两种版式残差分离不明显（差 ≤ max(1.5×最优, 最优+2 px)）
    pub ambiguous: bool,
}

/// 各纸独立单应残差中可由「纸内平滑畸变」解释的基线（px）。
/// 低于此值不视作角点随机噪声，避免把合成/清晰照片的畸变残差当成噪声放宽门禁。
pub const NOISE_FLOOR_BASELINE_PX: f64 = 0.25;

/// 估计角点定位噪声下限（px）：各纸独立 8 参数单应拟合的加权 RMS。
///
/// 单纸单应可吸收纸内透视与大部分平滑畸变，其残差主要来自角点亚像素定位噪声
/// （以及很小的纸翘）。供 D1 自标定 / D2 失配门禁区分「噪声受限」与「几何模型失配」：
/// 合成无噪声数据该值接近 0，实拍照片通常为 0.1–0.8 px。
pub fn estimate_noise_floor_px(detections: &[MarkerDetection], format: PaperFormat) -> Option<f64> {
    let corner_map = collect_detections(detections);
    format_fit_rms(&corner_map, format).0
}

/// 超出畸变基线的「真实角点噪声余量」：仅对明显噪声受限的实拍照片放宽门控。
pub fn noise_excess_px(noise_floor_px: f64) -> f64 {
    (noise_floor_px - NOISE_FLOOR_BASELINE_PX).max(0.0)
}

fn format_fit_rms(
    corner_map: &BTreeMap<i32, Corners>,
    format: PaperFormat,
) -> (Option<f64>, usize, usize) {
    let mut by_sheet: BTreeMap<u8, Vec<(i32, Corners)>> = BTreeMap::new();
    for (&mid, &corners) in corner_map {
        if let Some(role) = SheetRole::from_id(mid) {
            by_sheet
                .entry(role.slot())
                .or_default()
                .push((mid, corners));
        }
    }
    let mut ss = 0.0f64;
    let mut n_pts = 0usize;
    let mut sheets = 0usize;
    let mut markers = 0usize;
    for list in by_sheet.values() {
        if list.len() < 2 {
            continue;
        }
        let mut best = f64::INFINITY;
        for shift in 0..4usize {
            let mut src: Vec<(f64, f64)> = Vec::with_capacity(list.len() * 4);
            let mut dst: Vec<(f64, f64)> = Vec::with_capacity(list.len() * 4);
            for (mid, image) in list {
                let Some(local) = format.geometry().marker_corners(*mid) else {
                    continue;
                };
                for (l, img) in pairs_for_shift(&local, image, shift) {
                    src.push(l);
                    dst.push(img);
                }
            }
            if src.len() < 8 || src.len() != dst.len() {
                continue;
            }
            if let Ok(h) = dlt_normalized(&src, &dst) {
                let pairs: Vec<PointPair> = src.iter().copied().zip(dst.iter().copied()).collect();
                let r = dlt_rms(&h, &pairs);
                if r.is_finite() && r < best {
                    best = r;
                }
            }
        }
        if best.is_finite() {
            ss += best * best * (list.len() * 4) as f64;
            n_pts += list.len() * 4;
            sheets += 1;
            markers += list.len();
        }
    }
    if n_pts > 0 {
        (Some((ss / n_pts as f64).sqrt()), sheets, markers)
    } else {
        (None, 0, 0)
    }
}

/// 由检测角点自动识别标定纸规格（A3 / A4）。
///
/// 判别依据：两种版式角标边长同为 38 mm、纸内四角各一枚，但中心距/角标边长不同
/// （A3 197×300 / A4 150×235）。对每种候选版式，按纸（检出 ≥2 角标）做 4 环移 DLT 并
/// 取最小重投影 RMS；真版式残差远小于错版式（错版式需把 150 mm 中心距强行解释为 197 mm）。
/// 仅 1 张纸 1 个角标（或无纸有 ≥2 角标）时两者不可区分：默认 A3 且 `ambiguous = true`；
/// 此时角标本身尺寸相同，单角标纸的位姿解不受影响。
pub fn identify_paper_format(detections: &[MarkerDetection]) -> PaperFormatReport {
    let corner_map = collect_detections(detections);
    let (a3, s3, m3) = format_fit_rms(&corner_map, PaperFormat::A3);
    let (a4, s4, m4) = format_fit_rms(&corner_map, PaperFormat::A4);
    let (format, ambiguous, sheets_used, markers_used) = match (a3, a4) {
        (Some(x), Some(y)) => {
            let (fmt, best, worst) = if x <= y {
                (PaperFormat::A3, x, y)
            } else {
                (PaperFormat::A4, y, x)
            };
            // 分离度门槛：次优须大于 1.5×最优 + 2 px，否则视为证据不足
            let ambiguous =
                worst.partial_cmp(&(best * 1.5 + 2.0)) != Some(std::cmp::Ordering::Greater);
            let (sheets, markers) = if fmt == PaperFormat::A3 {
                (s3, m3)
            } else {
                (s4, m4)
            };
            (fmt, ambiguous, sheets, markers)
        }
        _ => (PaperFormat::A3, true, 0, 0),
    };
    PaperFormatReport {
        format,
        a3_rms_px: a3,
        a4_rms_px: a4,
        sheets_used,
        markers_used,
        ambiguous,
    }
}

/// 单轮核心求解：不做鲁棒剔除；返回解与各角标的像素残差 rms（用于离群判定）。
fn solve_core(
    detections: &[MarkerDetection],
    scales: &BTreeMap<SheetRole, (f64, f64)>,
    paper_format: PaperFormat,
) -> Result<(MultiTargetSolution, BTreeMap<i32, f64>), ApiError> {
    let layout = identify_layout(detections)?;
    let corner_map = collect_detections(detections);

    // 1) 按纸组织观测，并按纸搜索角点环移
    let mut works: Vec<WorkSheet> = Vec::new();
    for sheet in &layout.sheets {
        let marker_ids: Vec<i32> = sheet
            .detected_ids
            .iter()
            .copied()
            .filter(|id| corner_map.contains_key(id))
            .collect();
        if marker_ids.is_empty() {
            continue;
        }
        let mut quads = Vec::with_capacity(marker_ids.len());
        for &mid in &marker_ids {
            let local = marker_local_corners_for(paper_format, mid)
                .ok_or_else(|| degenerate_error(format!("marker id out of range: {mid}")))?;
            // 同时缩放角标中心与四个角，之后才由刚体位姿旋转。
            let local = match scales.get(&sheet.role) {
                Some(&(x, y)) => local.map(|(u, v)| (u * x, v * y)),
                None => local,
            };
            quads.push((local, corner_map[&mid]));
        }
        let mut shift = 0usize;
        let mut best_h: Option<Matrix3<f64>> = None;
        let ambiguous_rotation = quads.len() == 1;
        if quads.len() >= 2 {
            let mut best_rms = f64::INFINITY;
            let mut best: Option<(usize, Matrix3<f64>)> = None;
            for s in 0..4usize {
                let mut src = Vec::with_capacity(quads.len() * 4);
                let mut dst = Vec::with_capacity(quads.len() * 4);
                for (local, image) in &quads {
                    for (l, img) in pairs_for_shift(local, image, s) {
                        src.push(l);
                        dst.push(img);
                    }
                }
                let h = dlt_normalized(&src, &dst)?;
                let rms = dlt_rms(
                    &h,
                    &src.iter()
                        .copied()
                        .zip(dst.iter().copied())
                        .collect::<Vec<_>>(),
                );
                if rms < best_rms {
                    best_rms = rms;
                    best = Some((s, h));
                }
            }
            if let Some((s, h)) = best {
                shift = s;
                best_h = Some(h);
            }
        }
        works.push(WorkSheet {
            role: sheet.role,
            marker_ids,
            quads,
            shift,
            ambiguous_rotation,
            h_local_to_image: best_h,
        });
    }
    if works.is_empty() {
        return Err(ApiError::new(
            codes::D01_MARKER_MISSING,
            Severity::Blocking,
            "没有可用于联合求解的标定纸",
            "请按布靶规范放置标定纸并重新拍摄",
            "no sheet with detected markers",
        ));
    }

    // 2) 选参考纸：角标多者优先；并列按槽位 TL<TR<BL<BR<C
    let ref_idx = (0..works.len())
        .max_by_key(|&i| {
            let w = &works[i];
            (
                w.quads.len() >= 2,
                w.quads.len(),
                std::cmp::Reverse(w.role.slot()),
            )
        })
        .unwrap_or(0);

    // 参考纸若无预解单应（仅 1 角标），用其 4 角点 DLT 得初值
    let h_ref = match &works[ref_idx].h_local_to_image {
        Some(h) => *h,
        None => {
            let (local, image) = &works[ref_idx].quads[0];
            let pairs = pairs_for_shift(local, image, works[ref_idx].shift);
            let src: Vec<_> = pairs.iter().map(|p| p.0).collect();
            let dst: Vec<_> = pairs.iter().map(|p| p.1).collect();
            dlt_normalized(&src, &dst)?
        }
    };
    let h_ref_inv = h_ref
        .try_inverse()
        .ok_or_else(|| degenerate_error("reference homography singular"))?;

    // 3) 初始化各纸位姿与全局观测
    let mut poses = vec![Rigid::identity(); works.len()];
    let mut obs: Vec<Obs> = Vec::new();
    for (i, w) in works.iter().enumerate() {
        for (mi, (local, image)) in w.quads.iter().enumerate() {
            let marker = w.marker_ids[mi];
            for (l, img) in pairs_for_shift(local, image, w.shift) {
                obs.push(Obs {
                    sheet: i,
                    marker,
                    local: l,
                    image: img,
                });
            }
        }
        if i == ref_idx {
            poses[i] = Rigid::identity();
            continue;
        }
        match &w.h_local_to_image {
            Some(h_s) => {
                let mut m = h_ref_inv * h_s;
                let w22 = m[(2, 2)];
                if w22.abs() < 1e-12 {
                    return Err(degenerate_error(format!(
                        "sheet {} relative homography degenerate",
                        w.role.code()
                    )));
                }
                m /= w22;
                poses[i] = Rigid::from_homography_normalized(&m);
            }
            None => {
                // 单角标纸：纸内角点经 H_ref⁻¹ 反投影到参考纸坐标系，再做刚体拟合
                let (local, image) = &w.quads[0];
                let pairs: Vec<PointPair> = pairs_for_shift(local, image, w.shift)
                    .iter()
                    .map(|&(l, img)| (l, apply_homography(&h_ref_inv, img)))
                    .collect();
                poses[i] = rigid_fit(&pairs);
            }
        }
    }

    // 4) 参数装配：H(8) + 每张非参考纸 (θ, tx, ty)
    let free_sheets: Vec<usize> = (0..works.len()).filter(|&i| i != ref_idx).collect();
    let mut free_block = vec![None; works.len()];
    for (k, &i) in free_sheets.iter().enumerate() {
        free_block[i] = Some(k);
    }
    let n_params = 8 + 3 * free_sheets.len();
    let mut params = DVector::zeros(n_params);
    params[0] = h_ref[(0, 0)];
    params[1] = h_ref[(0, 1)];
    params[2] = h_ref[(0, 2)];
    params[3] = h_ref[(1, 0)];
    params[4] = h_ref[(1, 1)];
    params[5] = h_ref[(1, 2)];
    params[6] = h_ref[(2, 0)];
    params[7] = h_ref[(2, 1)];
    for (k, &i) in free_sheets.iter().enumerate() {
        let r = poses[i];
        params[8 + 3 * k] = r.s.atan2(r.c);
        params[8 + 3 * k + 1] = r.tx;
        params[8 + 3 * k + 2] = r.ty;
    }

    let model = Model {
        n_sheets: works.len(),
        free_block,
        obs: &obs,
    };
    let (iterations, r, _cost) = refine(&model, &mut params);

    // 5) 汇总结果
    let h_final = h_from_params(params.as_slice());
    let mut final_poses = vec![Rigid::identity(); works.len()];
    for (k, &i) in free_sheets.iter().enumerate() {
        let theta = params[8 + 3 * k];
        let (s, c) = theta.sin_cos();
        final_poses[i] = Rigid {
            c,
            s,
            tx: params[8 + 3 * k + 1],
            ty: params[8 + 3 * k + 2],
        };
    }
    // 每纸/每角标残差（obs 顺序与 r 对齐）
    let mut ss = vec![0.0f64; works.len()];
    let mut cnt = vec![0usize; works.len()];
    let mut marker_ss: BTreeMap<i32, (f64, usize)> = BTreeMap::new();
    let mut max_px = 0.0f64;
    for (idx, o) in obs.iter().enumerate() {
        let dx = r[2 * idx];
        let dy = r[2 * idx + 1];
        let e2 = dx * dx + dy * dy;
        ss[o.sheet] += e2;
        cnt[o.sheet] += 1;
        let e = marker_ss.entry(o.marker).or_insert((0.0, 0));
        e.0 += e2;
        e.1 += 1;
        max_px = max_px.max(e2.sqrt());
    }
    let marker_rms: BTreeMap<i32, f64> = marker_ss
        .iter()
        .map(|(&id, &(sum, n))| (id, (sum / n.max(1) as f64).sqrt()))
        .collect();
    let sheets: Vec<SheetSolution> = works
        .iter()
        .enumerate()
        .map(|(i, w)| {
            let rp = final_poses[i];
            SheetSolution {
                role: w.role,
                role_code: w.role.code(),
                markers_used: w.marker_ids.clone(),
                cyclic_shift: w.shift,
                is_reference: i == ref_idx,
                rotation_ambiguous: w.ambiguous_rotation,
                rotation_rad: rp.s.atan2(rp.c),
                translation_mm: if i == ref_idx {
                    [0.0, 0.0]
                } else {
                    [rp.tx, rp.ty]
                },
                rms_px: if cnt[i] > 0 {
                    (ss[i] / cnt[i] as f64).sqrt()
                } else {
                    0.0
                },
            }
        })
        .collect();
    let mut plane_to_image = [[0.0f64; 3]; 3];
    for row in 0..3 {
        for col in 0..3 {
            plane_to_image[row][col] = h_final[(row, col)];
        }
    }
    Ok((
        MultiTargetSolution {
            layout: layout.clone(),
            paper_format,
            mode: if works.len() == 1 {
                SolveMode::SingleSheet
            } else {
                SolveMode::MultiSheet
            },
            reference_role: works[ref_idx].role,
            reference_code: works[ref_idx].role.code(),
            plane_to_image,
            sheets,
            excluded_markers: Vec::new(),
            observations: obs.len(),
            parameters: n_params,
            iterations,
            rms_px: rms_of_residuals(&r),
            max_px,
        },
        marker_rms,
    ))
}

fn median_of(vals: &[f64]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let mut v = vals.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    v[v.len() / 2]
}

/// 多靶联合求解入口（含鲁棒剔除）：由检测角标求解跨纸单应、各纸相对位姿与残差。
///
/// 鲁棒策略：先全量求解；若某角标像素残差 > `max(6×中位残差, 1.5 px)`，将该角标整体剔除后重解
/// （最多 3 轮，且至少保留 1 个角标，重解失败回退到上一轮结果）。被剔除 ID 写入 `excluded_markers`。
pub fn solve_multitarget(detections: &[MarkerDetection]) -> Result<MultiTargetSolution, ApiError> {
    solve_multitarget_with_format(detections, None)
}

/// 同 `solve_multitarget`，但可指定标定纸版式（`None` 表示自动识别 A3/A4）。
/// 自标定迭代（D1）中应固定一次识别结果，避免优化过程中版式判定抖动。
pub fn solve_multitarget_with_format(
    detections: &[MarkerDetection],
    paper_format: Option<PaperFormat>,
) -> Result<MultiTargetSolution, ApiError> {
    solve_with_scales(detections, paper_format, &BTreeMap::new())
}

/// 已知版式时的逐纸校正。每张可见纸须恰好提供一次 (角色, 横向中心距 mm, 纵向中心距 mm)。
/// 只校正打印图案；返回的纸姿态作用于已校正的局部毫米，不代表纸边位置。
/// 不对返回值再次应用打印缩放，亦不能与名义角点的相机自标定解混用。
pub fn solve_multitarget_measured(
    detections: &[MarkerDetection],
    format: PaperFormat,
    spans: &[(SheetRole, f64, f64)],
) -> Result<MultiTargetSolution, ApiError> {
    let layout = identify_layout(detections)?;
    let (w, h) = format.geometry().center_span_mm();
    let mut scales = BTreeMap::new();
    let invalid = |role: SheetRole| {
        ApiError::new(
            codes::D02_SPEC_CONFLICT,
            Severity::Blocking,
            "标靶实测中心距不完整或不一致",
            "请逐张核对纸张编号、横纵中心距与毫米单位",
            format!("invalid measured spans for {}", role.code()),
        )
    };
    for &(role, x, y) in spans {
        let (kx, ky) = (x / w, y / h);
        if !(1.0..=1000.0).contains(&x)
            || !(1.0..=1000.0).contains(&y)
            || (ky / kx - 1.0).abs() > 0.1
            || !layout.sheets.iter().any(|s| s.role == role)
            || scales.insert(role, (kx, ky)).is_some()
        {
            return Err(invalid(role));
        }
    }
    for sheet in &layout.sheets {
        if !scales.contains_key(&sheet.role) {
            return Err(invalid(sheet.role));
        }
    }
    solve_with_scales(detections, Some(format), &scales)
}

fn solve_with_scales(
    detections: &[MarkerDetection],
    paper_format: Option<PaperFormat>,
    scales: &BTreeMap<SheetRole, (f64, f64)>,
) -> Result<MultiTargetSolution, ApiError> {
    const OUTLIER_FLOOR_PX: f64 = 1.5;
    const OUTLIER_MEDIAN_MULT: f64 = 6.0;
    let total_valid = collect_detections(detections).len();
    if total_valid == 0 {
        return Err(identify_layout(detections).unwrap_err());
    }
    let paper_format = paper_format.unwrap_or_else(|| identify_paper_format(detections).format);
    let mut excluded: std::collections::BTreeSet<i32> = std::collections::BTreeSet::new();
    let mut best: Option<MultiTargetSolution> = None;
    for _round in 0..3 {
        let filtered: Vec<MarkerDetection> = detections
            .iter()
            .filter(|d| !excluded.contains(&d.id))
            .cloned()
            .collect();
        let (mut sol, marker_rms) = match solve_core(&filtered, scales, paper_format) {
            Ok(v) => v,
            Err(e) => {
                return match best {
                    Some(b) => Ok(b),
                    None => Err(e),
                };
            }
        };
        sol.excluded_markers = excluded.iter().copied().collect();
        let vals: Vec<f64> = marker_rms.values().copied().collect();
        let cutoff = (OUTLIER_MEDIAN_MULT * median_of(&vals)).max(OUTLIER_FLOOR_PX);
        let mut newly: Vec<i32> = marker_rms
            .iter()
            .filter(|(_, rms)| **rms > cutoff)
            .map(|(id, _)| *id)
            .collect();
        newly.sort_unstable();
        if newly.is_empty() || excluded.len() + newly.len() >= total_valid {
            return Ok(sol);
        }
        best = Some(sol);
        excluded.extend(newly);
    }
    best.ok_or_else(|| {
        ApiError::new(
            codes::D01_MARKER_MISSING,
            Severity::Blocking,
            "多靶联合求解未得到有效结果",
            "请重新拍摄并确保至少一张标定纸完整入镜",
            "no stable solution after robust rounds",
        )
    })
}

/// 8 参数全局单应共识解（D2 失配兜底，对应 Python 参考 `rust_core`）。
/// 与 17 参数联合求解相比自由度更少、对畸变/非共面失配的放大更弱；不替代 D1 自标定。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HomographyConsensus {
    pub paper_format: PaperFormat,
    /// 参考纸局部坐标系（mm）→ 图像（px）单应（h22=1，纸内坐标与联合求解同系）
    pub plane_to_image: [[f64; 3]; 3],
    pub rms_px: f64,
    pub max_px: f64,
    pub observations: usize,
}

fn fit_consensus_h(
    corner_map: &BTreeMap<i32, Corners>,
    format: PaperFormat,
    shifts: &BTreeMap<i32, usize>,
) -> Result<Matrix3<f64>, ApiError> {
    let mut src: Vec<(f64, f64)> = Vec::with_capacity(corner_map.len() * 4);
    let mut dst: Vec<(f64, f64)> = Vec::with_capacity(corner_map.len() * 4);
    for (&mid, &img) in corner_map {
        let local = format
            .geometry()
            .marker_corners(mid)
            .ok_or_else(|| degenerate_error("marker id out of range"))?;
        let s = shifts.get(&mid).copied().unwrap_or(0);
        for (l, p) in pairs_for_shift(&local, &img, s) {
            src.push(l);
            dst.push(p);
        }
    }
    dlt_normalized(&src, &dst)
}

/// 全部检出角标拟合单一全局单应（含每角标 4 环移纠偏），作为联合求解的模型失配兜底。
pub fn solve_homography_consensus(
    detections: &[MarkerDetection],
) -> Result<HomographyConsensus, ApiError> {
    let corner_map = collect_detections(detections);
    if corner_map.is_empty() {
        return Err(identify_layout(detections).unwrap_err());
    }
    let format = identify_paper_format(detections).format;
    // 全局 4 环移初始化：图像整体旋转 90° 时 shift=0 的 DLT 会退化，先选最优全局环移
    let mut shifts: BTreeMap<i32, usize> = BTreeMap::new();
    let mut best_global = f64::INFINITY;
    let mut h = None;
    for g in 0..4usize {
        let cand_shifts: BTreeMap<i32, usize> = corner_map.keys().map(|&id| (id, g)).collect();
        if let Ok(cand_h) = fit_consensus_h(&corner_map, format, &cand_shifts) {
            let mut ss = 0.0f64;
            let mut n = 0usize;
            for (&mid, &img) in &corner_map {
                let local = format.geometry().marker_corners(mid).unwrap();
                for (l, p) in pairs_for_shift(&local, &img, g) {
                    let q = apply_homography(&cand_h, l);
                    ss += (q.0 - p.0).powi(2) + (q.1 - p.1).powi(2);
                    n += 1;
                }
            }
            let rms = (ss / n.max(1) as f64).sqrt();
            if rms < best_global {
                best_global = rms;
                h = Some(cand_h);
                shifts = cand_shifts;
            }
        }
    }
    let mut h = h.ok_or_else(|| degenerate_error("consensus homography init failed"))?;
    for _ in 0..2 {
        let mut changed = false;
        for (&mid, &img) in &corner_map {
            let local = format.geometry().marker_corners(mid).unwrap();
            let (mut best_s, mut best_e) = (0usize, f64::INFINITY);
            for s in 0..4usize {
                let e = dlt_rms(&h, &pairs_for_shift(&local, &img, s));
                if e.is_finite() && e < best_e {
                    best_e = e;
                    best_s = s;
                }
            }
            if shifts.get(&mid).copied().unwrap_or(0) != best_s {
                changed = true;
                shifts.insert(mid, best_s);
            }
        }
        h = fit_consensus_h(&corner_map, format, &shifts)?;
        if !changed {
            break;
        }
    }
    let mut ss = 0.0f64;
    let mut max_px = 0.0f64;
    let mut observations = 0usize;
    for (&mid, &img) in &corner_map {
        let local = format.geometry().marker_corners(mid).unwrap();
        let s = shifts.get(&mid).copied().unwrap_or(0);
        for (l, p) in pairs_for_shift(&local, &img, s) {
            let q = apply_homography(&h, l);
            let e2 = (q.0 - p.0).powi(2) + (q.1 - p.1).powi(2);
            ss += e2;
            max_px = max_px.max(e2.sqrt());
            observations += 1;
        }
    }
    let mut plane_to_image = [[0.0f64; 3]; 3];
    for r in 0..3 {
        for c in 0..3 {
            plane_to_image[r][c] = h[(r, c)];
        }
    }
    Ok(HomographyConsensus {
        paper_format: format,
        plane_to_image,
        rms_px: (ss / observations.max(1) as f64).sqrt(),
        max_px,
        observations,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decoder::{RefinePath, canonical_order};

    fn sample_h() -> Matrix3<f64> {
        // 模拟 12MP 斜拍：约 0.55 px/mm，含轻微透视
        Matrix3::new(0.55, 0.03, 900.0, -0.02, 0.52, 500.0, 2.0e-5, -3.0e-5, 1.0)
    }

    fn proj(h: &Matrix3<f64>, p: (f64, f64)) -> (f64, f64) {
        let v = h * Vector3::new(p.0, p.1, 1.0);
        (v.x / v.z, v.y / v.z)
    }

    fn scene_detections_with(
        h_plane: &Matrix3<f64>,
        sheets: &[(SheetRole, Rigid)],
        format: PaperFormat,
    ) -> Vec<MarkerDetection> {
        let mut out = Vec::new();
        for &(role, pose) in sheets {
            let base = role.slot() as i32 * 4;
            for k in 0..4i32 {
                let mid = base + k;
                let local = marker_local_corners_for(format, mid).unwrap();
                let img: Corners = std::array::from_fn(|i| {
                    let q = pose.apply(local[i]);
                    proj(h_plane, q)
                });
                out.push(MarkerDetection {
                    id: mid,
                    corners_px: canonical_order(img),
                    hamming_distance: 0,
                    dictionary: "DICT_4X4_50".to_string(),
                    refine: RefinePath::Edges,
                });
            }
        }
        out
    }

    fn scene_detections(
        h_plane: &Matrix3<f64>,
        sheets: &[(SheetRole, Rigid)],
    ) -> Vec<MarkerDetection> {
        scene_detections_with(h_plane, sheets, PaperFormat::A3)
    }

    fn rigid(theta: f64, tx: f64, ty: f64) -> Rigid {
        let (s, c) = theta.sin_cos();
        Rigid { c, s, tx, ty }
    }

    #[test]
    fn measured_xy_rotated_holdout() {
        let h = sample_h();
        let mut worst = 0.0f64;
        let mut baseline = 0.0f64;
        let mut noisy_max = 0.0f64;
        let mut noisy_old = 0.0f64;
        let mut count = 0;
        for (fmt, w, height) in [(PaperFormat::A4, 150., 235.), (PaperFormat::A3, 197., 300.)] {
            for angle in [0.0f64, 45., 90., 180., -32.] {
                let sheets = [
                    (SheetRole::TopLeft, rigid(0., 0., 0.)),
                    (SheetRole::TopRight, rigid(angle.to_radians(), 1600., 360.)),
                    (SheetRole::BottomLeft, rigid(-0.32, 50., 850.)),
                    (SheetRole::BottomRight, rigid(1.12, 1750., 790.)),
                ];
                let factors = [(0.996, 1.006), (1.005, 0.997), (1., 1.), (1.002, 0.999)];
                let mut det = scene_detections_with(&h, &sheets, fmt);
                for d in &mut det {
                    let i = d.id as usize / 4;
                    let (kx, ky) = factors[i];
                    let pose = sheets[i].1;
                    let local = marker_local_corners_for(fmt, d.id).unwrap();
                    d.corners_px =
                        canonical_order(local.map(|(x, y)| proj(&h, pose.apply((x * kx, y * ky)))));
                }
                det.reverse();
                let spans: Vec<_> = sheets
                    .iter()
                    .zip(factors)
                    .rev()
                    .map(|((role, _), (x, y))| (*role, x * w, y * height))
                    .collect();
                let sol = solve_multitarget_measured(&det, fmt, &spans).unwrap();
                assert_eq!(sol.observations, 64);
                assert!(sol.excluded_markers.is_empty());
                let old = solve_multitarget_with_format(&det, Some(fmt)).unwrap();
                let mut perturbed = det.clone();
                for d in &mut perturbed {
                    for (k, pt) in d.corners_px.iter_mut().enumerate() {
                        let t = f64::from(d.id) * 4.0 + k as f64;
                        pt.0 += 0.12 * (1.71 * t + angle).sin();
                        pt.1 += 0.12 * (2.13 * t - angle).cos();
                    }
                }
                let noisy = solve_multitarget_measured(&perturbed, fmt, &spans).unwrap();
                let noisy_base = solve_multitarget_with_format(&perturbed, Some(fmt)).unwrap();
                assert_eq!(noisy.observations, 64);
                for x in [0., 510., 1030., 1500., 2000.] {
                    for y in [0., 555., 1100.] {
                        let px = proj(&h, (x, y));
                        let err = |s: &MultiTargetSolution| {
                            let (u, v) = s.px_to_plane(px).unwrap();
                            (u - x).hypot(v - y)
                        };
                        worst = worst.max(err(&sol));
                        baseline = baseline.max(err(&old));
                        noisy_max = noisy_max.max(err(&noisy));
                        noisy_old = noisy_old.max(err(&noisy_base));
                        count += 1;
                    }
                }
            }
        }
        println!("holdout={count} nominal_max_mm={baseline:.6} corrected_max_mm={worst:.9}");
        println!("perturbed={count} nominal_max_mm={noisy_old:.6} corrected_max_mm={noisy_max:.6}");
        assert!(noisy_max < noisy_old);
        assert!(baseline > 0.5 && worst < 0.001);
    }
    #[test]
    fn measured_xy_rejects_incomplete_or_conflicting_rows() {
        let a = SheetRole::TopLeft;
        let b = SheetRole::BottomRight;
        let fmt = PaperFormat::A4;
        let det = scene_detections_with(
            &sample_h(),
            &[(a, rigid(0., 0., 0.)), (b, rigid(0., 900., 700.))],
            fmt,
        );
        let run = |spans: &[(SheetRole, f64, f64)]| solve_multitarget_measured(&det, fmt, spans);
        let one = (a, 150., 235.);
        let two = (b, 150., 235.);
        assert!(run(&[one]).is_err());
        assert!(run(&[one, one, two]).is_err());
        assert!(run(&[one, two, (SheetRole::Center, 150., 235.)]).is_err());
        for v in [0., f64::INFINITY, f64::NAN, 150.] {
            assert!(run(&[one, (b, 150., v)]).is_err())
        }
        assert_eq!(
            run(&[two, one]).unwrap().plane_to_image,
            solve_multitarget_with_format(&det, Some(fmt))
                .unwrap()
                .plane_to_image
        );
    }

    #[test]
    fn marker_local_geometry_is_nominal() {
        // id 2 左上、3 右上、1 左下、0 右下（纸内坐标 y 向下）
        assert_eq!(marker_center_mm(2), Some((50.0, 60.0)));
        assert_eq!(marker_center_mm(3), Some((247.0, 60.0)));
        assert_eq!(marker_center_mm(1), Some((50.0, 360.0)));
        assert_eq!(marker_center_mm(0), Some((247.0, 360.0)));
        // 中心距 197×300 mm
        assert_eq!(247.0 - 50.0, 197.0);
        assert_eq!(360.0 - 60.0, 300.0);
        let c = marker_local_corners(2).unwrap();
        assert_eq!(c, [(31.0, 41.0), (69.0, 41.0), (69.0, 79.0), (31.0, 79.0)]);
        // 边缘 id 可映射，非法 ID 拒绝
        assert!(marker_local_corners(49).is_some());
        assert!(marker_local_corners(-1).is_none());
        assert!(marker_local_corners(50).is_none());
    }

    #[test]
    fn solves_four_sheet_scene_without_layout_prior() {
        let h = sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.08, 1900.0, 40.0)),
            (SheetRole::BottomLeft, rigid(-0.05, 20.0, 700.0)),
            (SheetRole::BottomRight, rigid(0.03, 1950.0, 720.0)),
        ];
        // 真值下各纸局部点在参考纸系中的位置
        let dets = scene_detections(&h, &sheets);
        let sol = solve_multitarget(&dets).expect("solve should succeed");
        assert_eq!(sol.mode, SolveMode::MultiSheet);
        assert_eq!(sol.reference_role, SheetRole::TopLeft);
        assert_eq!(sol.reference_code, "TL");
        assert_eq!(sol.sheets.len(), 4);
        assert_eq!(sol.observations, 64);
        assert_eq!(sol.parameters, 8 + 3 * 3);
        assert!(sol.rms_px < 1e-3, "rms={}", sol.rms_px);
        assert!(sol.max_px < 1e-3, "max={}", sol.max_px);
        // 各纸局部测试点在参考系中的重建误差
        for (si, &(role, truth)) in sheets.iter().enumerate() {
            let s = sol.sheets.iter().find(|s| s.role == role).unwrap();
            let idx = sol.sheets.iter().position(|s| s.role == role).unwrap();
            assert!(!s.rotation_ambiguous);
            assert_eq!(si, idx, "sheet order must follow layout slots");
            for &p in &[(0.0, 0.0), (148.5, 210.0), (297.0, 420.0), (50.0, 60.0)] {
                let want = truth.apply(p);
                let got = sol.sheet_local_to_plane(idx, p).unwrap();
                let e = ((got.0 - want.0).powi(2) + (got.1 - want.1).powi(2)).sqrt();
                assert!(e < 0.01, "sheet {:?} point {:?} err={} mm", role, p, e);
            }
        }
        // 平面→图像与真值一致
        for &p in &[(0.0, 0.0), (1200.0, 600.0), (2200.0, 1100.0)] {
            let want = proj(&h, p);
            let got = sol.plane_to_px(p);
            let e = ((got.0 - want.0).powi(2) + (got.1 - want.1).powi(2)).sqrt();
            assert!(e < 0.01, "plane point {:?} px err={}", p, e);
        }
    }

    #[test]
    fn handles_missing_marker_and_image_rotation() {
        // 旋转 90° 画面：canonical 角点顺序产生环移，需由环移搜索纠正
        let rot = Matrix3::new(0.0, -1.0, 2000.0, 1.0, 0.0, 50.0, 0.0, 0.0, 1.0);
        let h = rot * sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.06, 1900.0, 30.0)),
            (SheetRole::BottomLeft, rigid(-0.03, 25.0, 680.0)),
            (SheetRole::BottomRight, rigid(0.02, 1930.0, 700.0)),
        ];
        let mut dets = scene_detections(&h, &sheets);
        // 去掉 BR 的一个角标（id 13）
        dets.retain(|d| d.id != 13);
        let sol = solve_multitarget(&dets).expect("solve should succeed");
        assert_eq!(sol.mode, SolveMode::MultiSheet);
        assert_eq!(sol.sheets.len(), 4);
        assert!(sol.rms_px < 1e-3, "rms={}", sol.rms_px);
        let br = sol
            .sheets
            .iter()
            .find(|s| s.role == SheetRole::BottomRight)
            .unwrap();
        assert_eq!(br.markers_used.len(), 3);
        let want = 0.02f64;
        let e = (br.rotation_rad - want).abs();
        assert!(e < 1e-3, "BR rotation err={} rad", e);
        let want_t = (1930.0, 700.0);
        let et = ((br.translation_mm[0] - want_t.0).powi(2)
            + (br.translation_mm[1] - want_t.1).powi(2))
        .sqrt();
        assert!(et < 0.5, "BR translation err={} mm", et);
    }

    #[test]
    fn single_sheet_falls_back_to_single_homography() {
        let h = sample_h();
        let sheets = [(SheetRole::Center, rigid(0.04, 600.0, 300.0))];
        let dets = scene_detections(&h, &sheets);
        let sol = solve_multitarget(&dets).expect("solve should succeed");
        assert_eq!(sol.mode, SolveMode::SingleSheet);
        assert_eq!(sol.reference_role, SheetRole::Center);
        assert_eq!(sol.sheets.len(), 1);
        assert_eq!(sol.parameters, 8);
        assert!(sol.rms_px < 1e-3, "rms={}", sol.rms_px);
        // 求解坐标系 = 参考纸局部坐标系（参考纸位姿固定为 I），单应应把纸内角点投回检测像素
        for d in &dets {
            for i in 0..4 {
                let l = marker_local_corners(d.id).unwrap()[i];
                let got = sol.plane_to_px(l);
                let e = ((got.0 - d.corners_px[i].0).powi(2) + (got.1 - d.corners_px[i].1).powi(2))
                    .sqrt();
                assert!(e < 1e-2, "marker {} corner {} err={}", d.id, i, e);
            }
        }
    }

    #[test]
    fn single_marker_sheet_is_flagged_rotation_ambiguous() {
        let h = sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.05, 1900.0, 30.0)),
        ];
        let mut dets = scene_detections(&h, &sheets);
        // TR 仅保留 1 个角标（id 4）
        dets.retain(|d| d.id <= 4);
        let sol = solve_multitarget(&dets).expect("solve should succeed");
        assert_eq!(sol.sheets.len(), 2);
        assert!(sol.rms_px < 0.05, "rms={}", sol.rms_px);
        let tr = sol
            .sheets
            .iter()
            .find(|s| s.role == SheetRole::TopRight)
            .unwrap();
        assert!(tr.rotation_ambiguous);
        let tl = sol
            .sheets
            .iter()
            .find(|s| s.role == SheetRole::TopLeft)
            .unwrap();
        assert!(!tl.rotation_ambiguous);
    }

    #[test]
    fn identifies_a3_and_a4_paper_format_automatically() {
        let h = sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.05, 1900.0, 30.0)),
            (SheetRole::BottomLeft, rigid(-0.04, 20.0, 700.0)),
            (SheetRole::BottomRight, rigid(0.02, 1950.0, 720.0)),
        ];
        let a3 = scene_detections_with(&h, &sheets, PaperFormat::A3);
        let r3 = identify_paper_format(&a3);
        assert_eq!(r3.format, PaperFormat::A3);
        assert!(!r3.ambiguous, "report={:?}", r3);
        assert_eq!(r3.sheets_used, 4);
        assert_eq!(r3.markers_used, 16);
        assert!(r3.a3_rms_px.unwrap() < 1e-3, "r3={:?}", r3);
        // 错版式（把 A3 角点硬套成 A4 中心距）残差数 px，与真版式相差数个量级
        assert!(r3.a4_rms_px.unwrap() > 2.0, "r3={:?}", r3);

        let a4 = scene_detections_with(&h, &sheets, PaperFormat::A4);
        let r4 = identify_paper_format(&a4);
        assert_eq!(r4.format, PaperFormat::A4);
        assert!(!r4.ambiguous, "report={:?}", r4);
        assert!(r4.a4_rms_px.unwrap() < 1e-3, "r4={:?}", r4);
        assert!(r4.a3_rms_px.unwrap() > 2.0, "r4={:?}", r4);
    }

    #[test]
    fn solves_a4_scene_with_auto_format_and_poses() {
        let h = sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.07, 1900.0, 40.0)),
            (SheetRole::BottomLeft, rigid(-0.05, 20.0, 690.0)),
            (SheetRole::BottomRight, rigid(0.03, 1940.0, 710.0)),
        ];
        let dets = scene_detections_with(&h, &sheets, PaperFormat::A4);
        let sol = solve_multitarget(&dets).expect("A4 solve should succeed");
        assert_eq!(sol.paper_format, PaperFormat::A4);
        assert_eq!(sol.layout.layout_id, "S4-CORNERS");
        assert_eq!(sol.reference_role, SheetRole::TopLeft);
        assert!(sol.rms_px < 1e-3, "rms={}", sol.rms_px);
        assert!(sol.max_px < 1e-3, "max={}", sol.max_px);
        assert_eq!(sol.observations, 64);
        // A4 纸内坐标的位姿重建误差（参考纸坐标系 mm）
        for (role, truth) in &sheets {
            let idx = sol.sheets.iter().position(|s| s.role == *role).unwrap();
            assert!(!sol.sheets[idx].rotation_ambiguous);
            for &p in &[
                (0.0, 0.0),
                (105.0, 148.5),
                (210.0, 297.0),
                (30.0, 31.0),
                (180.0, 266.0),
            ] {
                let want = truth.apply(p);
                let got = sol.sheet_local_to_plane(idx, p).unwrap();
                let e = ((got.0 - want.0).powi(2) + (got.1 - want.1).powi(2)).sqrt();
                assert!(e < 0.01, "{:?} point {:?} err={} mm", role, p, e);
            }
        }
        // 平面→图像单应与真值一致（板面点仍为 mm，与纸规格无关）
        for &p in &[(0.0, 0.0), (1200.0, 600.0), (2200.0, 1100.0)] {
            let want = proj(&h, p);
            let got = sol.plane_to_px(p);
            let e = ((got.0 - want.0).powi(2) + (got.1 - want.1).powi(2)).sqrt();
            assert!(e < 0.01, "plane point {:?} px err={}", p, e);
        }
    }

    #[test]
    fn a4_allows_missing_marker_and_image_rotation() {
        let rot = Matrix3::new(0.0, -1.0, 2000.0, 1.0, 0.0, 50.0, 0.0, 0.0, 1.0);
        let h = rot * sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.06, 1900.0, 30.0)),
            (SheetRole::BottomLeft, rigid(-0.03, 25.0, 680.0)),
            (SheetRole::BottomRight, rigid(0.02, 1930.0, 700.0)),
        ];
        let mut dets = scene_detections_with(&h, &sheets, PaperFormat::A4);
        dets.retain(|d| d.id != 13);
        let sol = solve_multitarget(&dets).expect("A4 rotated solve should succeed");
        assert_eq!(sol.paper_format, PaperFormat::A4);
        assert_eq!(sol.sheets.len(), 4);
        assert!(sol.rms_px < 1e-3, "rms={}", sol.rms_px);
    }

    #[test]
    fn format_detection_is_ambiguous_with_insufficient_evidence() {
        let h = sample_h();
        let sheets = [(SheetRole::TopLeft, rigid(0.0, 0.0, 0.0))];
        let dets: Vec<_> = scene_detections_with(&h, &sheets, PaperFormat::A4)
            .into_iter()
            .filter(|d| d.id == 2)
            .collect();
        let r = identify_paper_format(&dets);
        assert!(r.ambiguous);
        assert_eq!(r.sheets_used, 0);
        assert!(r.a3_rms_px.is_none() && r.a4_rms_px.is_none());
        // 单角标纸在两种版式下仅差平移，仍可求解
        let sol = solve_multitarget(&dets);
        assert!(sol.is_ok());
    }

    #[test]
    fn format_detection_survives_strong_barrel_distortion_on_a3() {
        use crate::calibration::RadialDistortion;
        use crate::distortion::ImageCamera;
        let h = Matrix3::new(1.15, 0.04, 700.0, -0.03, 1.12, 500.0, 8.0e-6, -1.0e-5, 1.0);
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.04, 1850.0, 25.0)),
            (SheetRole::BottomLeft, rigid(-0.03, 15.0, 640.0)),
            (SheetRole::BottomRight, rigid(0.02, 1880.0, 650.0)),
        ];
        let cam = ImageCamera::centered(4032, 3024, 3100.0);
        let d = RadialDistortion {
            k1: 0.08,
            k2: 0.0,
            p1: 0.0,
            p2: 0.0,
        };
        // 注意：上述 h 输出的是图像坐标附近的点，需先平移进 4032×3024 画幅
        let mut dets = scene_detections_with(&h, &sheets, PaperFormat::A3);
        for det in dets.iter_mut() {
            for c in det.corners_px.iter_mut() {
                *c = crate::distortion::distort_px(*c, &cam, &d);
            }
        }
        let r = identify_paper_format(&dets);
        assert_eq!(r.format, PaperFormat::A3, "report={:?}", r);
        assert!(!r.ambiguous, "report={:?}", r);
        assert!(
            r.a3_rms_px.unwrap() < r.a4_rms_px.unwrap() * 0.5,
            "report={:?}",
            r
        );
    }

    #[test]
    fn consensus_homography_recovers_single_sheet_clean_and_rotated() {
        let h = sample_h();
        let sheets = [(SheetRole::TopLeft, rigid(0.0, 0.0, 0.0))];
        let dets = scene_detections(&h, &sheets);
        let c = solve_homography_consensus(&dets).expect("consensus should solve");
        assert_eq!(c.paper_format, PaperFormat::A3);
        assert_eq!(c.observations, 16);
        assert!(c.rms_px < 1e-3, "rms={}", c.rms_px);

        let rot = Matrix3::new(0.0, -1.0, 2000.0, 1.0, 0.0, 50.0, 0.0, 0.0, 1.0);
        let dets_rot = scene_detections(&(rot * h), &sheets);
        let cr = solve_homography_consensus(&dets_rot).expect("rotated consensus should solve");
        assert!(cr.rms_px < 1e-3, "rot rms={}", cr.rms_px);
    }

    #[test]
    fn no_detections_returns_d01() {
        let err = solve_multitarget(&[]).unwrap_err();
        assert_eq!(err.code, codes::D01_MARKER_MISSING);
    }

    #[test]
    fn whole_sheet_missing_is_solved_as_custom_layout() {
        // 四角布靶但 BR 整张纸丢失 → 布局识别为自定义组合，仍可联合求解
        let h = sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.05, 1900.0, 30.0)),
            (SheetRole::BottomLeft, rigid(-0.04, 20.0, 700.0)),
            (SheetRole::BottomRight, rigid(0.02, 1950.0, 720.0)),
        ];
        let dets: Vec<_> = scene_detections(&h, &sheets)
            .into_iter()
            .filter(|d| d.id < 12)
            .collect();
        let sol = solve_multitarget(&dets).expect("solve should succeed");
        assert_eq!(sol.mode, SolveMode::MultiSheet);
        assert!(
            sol.layout.layout_id.starts_with("CUSTOM-"),
            "layout={}",
            sol.layout.layout_id
        );
        assert_eq!(sol.sheets.len(), 3);
        assert_eq!(sol.observations, 48);
        assert!(sol.rms_px < 1e-3);
        assert!(sol.excluded_markers.is_empty());
        for (role, truth) in sheets.iter().filter(|(r, _)| *r != SheetRole::BottomRight) {
            let idx = sol.sheets.iter().position(|s| s.role == *role).unwrap();
            let want = truth.apply((150.0, 200.0));
            let got = sol.sheet_local_to_plane(idx, (150.0, 200.0)).unwrap();
            let e = ((got.0 - want.0).powi(2) + (got.1 - want.1).powi(2)).sqrt();
            assert!(e < 0.01, "{:?} err={}", role, e);
        }
    }

    #[test]
    fn corrupted_marker_is_rejected_and_recomputed() {
        // 将 TR 的一个角标（id 5）四角平移 12 px 模拟误检；应被鲁棒剔除，其余解仍准确
        let h = sample_h();
        let sheets = [
            (SheetRole::TopLeft, rigid(0.0, 0.0, 0.0)),
            (SheetRole::TopRight, rigid(0.05, 1900.0, 30.0)),
            (SheetRole::BottomLeft, rigid(-0.04, 20.0, 700.0)),
            (SheetRole::BottomRight, rigid(0.02, 1950.0, 720.0)),
        ];
        let mut dets = scene_detections(&h, &sheets);
        for d in dets.iter_mut() {
            if d.id == 5 {
                for c in d.corners_px.iter_mut() {
                    c.0 += 12.0;
                    c.1 -= 9.0;
                }
            }
        }
        let sol = solve_multitarget(&dets).expect("solve should succeed");
        assert_eq!(sol.mode, SolveMode::MultiSheet);
        assert_eq!(sol.excluded_markers, vec![5]);
        assert!(sol.rms_px < 1e-3, "rms={}", sol.rms_px);
        let tr = sol
            .sheets
            .iter()
            .find(|s| s.role == SheetRole::TopRight)
            .unwrap();
        assert_eq!(tr.markers_used, vec![4, 6, 7]);
        assert_eq!(sol.observations, 60);
        for (role, truth) in &sheets {
            let idx = sol.sheets.iter().position(|s| s.role == *role).unwrap();
            let want = truth.apply((120.0, 260.0));
            let got = sol.sheet_local_to_plane(idx, (120.0, 260.0)).unwrap();
            let e = ((got.0 - want.0).powi(2) + (got.1 - want.1).powi(2)).sqrt();
            assert!(e < 0.01, "{:?} err={} mm", role, e);
        }
    }
}
