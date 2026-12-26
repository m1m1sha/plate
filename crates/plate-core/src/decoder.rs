//! 标记解码后端可切换接口（Q04：默认 aruco-rs，OpenCV 基线可切换/互证）。
//!
//! - 上层只依赖 `MarkerDecoder` / `decode()` 契约，切换后端不改 mm 折算与 2 mm 度量。
//! - 角点统一规范化为「绕质心 atan2 升序」（与 Python OpenCV 参考实现一致），消除绕向差异。
//! - `aruco-rs` 内置仅 5×5/6×6，故随库携带 OpenCV 官方 DICT_4X4_50 纯数据码表（无运行时 FFI）。

use aruco_rs::core::detector::Detector;
use aruco_rs::core::dictionary::{Dictionary, DictionaryConfig};
use aruco_rs::cv::scalar::ScalarCV;
use serde::{Deserialize, Serialize};
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

use crate::error::{ApiError, Severity, codes};

pub type Corners = [(f64, f64); 4];
pub type RawDetection = (i32, Corners, i32);
type TileDetection = (i32, Corners, i32, f64);

/// OpenCV cv2.aruco.DICT_4X4_50 bytesList 解包的 50 个 16-bit 码字（rotation 0）。
static DICT_4X4_50: DictionaryConfig = DictionaryConfig {
    n_bits: 16,
    tau: 4,
    code_list: &[
        0xb532, 0x0f9a, 0x332d, 0x9946, 0x549e, 0x79cd, 0x9e2e, 0xc4f2, 0xfeda, 0xcf56, 0xf991,
        0x11a7, 0x0eb7, 0x2a0f, 0x24b1, 0x263e, 0x4665, 0x6600, 0x6c5e, 0x76af, 0x868b, 0xb02b,
        0xccd5, 0xdd82, 0xfe47, 0x9471, 0xace4, 0xa554, 0x2123, 0x346f, 0x4415, 0x57b2, 0x9ecf,
        0xf0cb, 0x08ae, 0x0929, 0x1875, 0x04ff, 0x0df6, 0x1c5a, 0x1718, 0x2a28, 0x328c, 0x38b2,
        0x24e8, 0x2eeb, 0x2d3f, 0x4b64, 0x502e, 0x5013,
    ],
};

/// 角点精化路径（可追溯：门禁据此区分精度来源）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RefinePath {
    /// 原生分辨率：四边梯度峰值 robust 直线拟合 + 邻边求交
    Edges,
    /// 兜底：单次梯度最小二乘亚像素
    Subpixel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MarkerDetection {
    pub id: i32,
    /// 规范化顺序的 4 个角点（像素，输入图坐标系）
    pub corners_px: Corners,
    pub hamming_distance: i32,
    pub dictionary: String,
    /// 本次角点所经精化路径
    pub refine: RefinePath,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum DecoderBackend {
    /// 当前启用：纯 Rust aruco-rs（native + WASM）
    #[default]
    ArucoRs,
    /// 可切换：OpenCV 原生基线（需外部后端/原生库，未配置时 fail-closed）
    OpencvBaseline,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecoderConfig {
    pub backend: DecoderBackend,
    /// 是否做多参数扫描（暗光图需启用；仅首配置检出 <3 个时触发）
    pub sweep: bool,
    /// 检出不足 4 个时旋转 90° 重试并合并（aruco-rs 轮廓扫描方向敏感；旋转为精确像素置换，不影响精度）
    pub orientation_retry: bool,
    /// 大图子块重试：规避 aruco-rs `not_too_near` 候选抑制（整幅宽度 5% 最小间距）误删同纸相邻角标
    pub tiled_retry: bool,
    pub adaptive_th_constant: f64,
    pub poly_epsilon: f32,
    pub min_edge_length: f32,
}

impl Default for DecoderConfig {
    fn default() -> Self {
        Self {
            backend: DecoderBackend::ArucoRs,
            sweep: true,
            orientation_retry: true,
            tiled_retry: true,
            adaptive_th_constant: 7.0,
            poly_epsilon: 0.05,
            min_edge_length: 10.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DecoderDiagnostics {
    pub backend: DecoderBackend,
    pub elapsed_ms: f64,
    pub configs_tried: usize,
    pub best_config_index: usize,
}

pub struct GrayView<'a> {
    pub width: usize,
    pub height: usize,
    pub data: &'a [u8],
}

pub trait MarkerDecoder {
    fn backend(&self) -> DecoderBackend;
    fn detect(&self, gray: &GrayView<'_>) -> Result<Vec<MarkerDetection>, ApiError>;
}

/// 角点规范化：绕质心 atan2 升序，与 Python 参考实现严格一致。
pub fn canonical_order(mut corners: Corners) -> Corners {
    let cx = corners.iter().map(|p| p.0).sum::<f64>() / 4.0;
    let cy = corners.iter().map(|p| p.1).sum::<f64>() / 4.0;
    let mut indexed: Vec<(f64, (f64, f64))> = corners
        .iter()
        .map(|&p| ((p.1 - cy).atan2(p.0 - cx), p))
        .collect();
    indexed.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    for (i, (_, p)) in indexed.into_iter().enumerate() {
        corners[i] = p;
    }
    corners
}

pub struct ArucoRsDecoder {
    pub config: DecoderConfig,
}

impl ArucoRsDecoder {
    pub fn new(config: DecoderConfig) -> Self {
        Self { config }
    }

    fn sweep_configs(&self) -> Vec<(f64, f32, f32)> {
        if !self.config.sweep {
            return vec![(
                self.config.adaptive_th_constant,
                self.config.poly_epsilon,
                self.config.min_edge_length,
            )];
        }
        vec![
            (7.0, 0.05, 10.0),
            (3.0, 0.05, 10.0),
            (11.0, 0.05, 10.0),
            (7.0, 0.08, 6.0),
            (3.0, 0.08, 6.0),
            (11.0, 0.03, 6.0),
        ]
    }
}

impl ArucoRsDecoder {
    /// 在给定灰度缓冲上检测，返回 (id, 原始四角, 汉明距离)。
    /// `allow_sweep=false` 仅首配置；`true` 时首配置检出 <3 才扫其余配置（自适应）。
    fn detect_raw(&self, gray: &GrayView<'_>, allow_sweep: bool) -> Vec<RawDetection> {
        // aruco-rs ScalarCV 期望 RGBA 输入
        let mut rgba = Vec::with_capacity(gray.width * gray.height * 4);
        for &g in &gray.data[..gray.width * gray.height] {
            rgba.extend_from_slice(&[g, g, g, 255]);
        }
        let buf = aruco_rs::ImageBuffer {
            data: &rgba,
            width: gray.width as u32,
            height: gray.height as u32,
        };
        let dict = Dictionary::new(&DICT_4X4_50);
        let configs = self.sweep_configs();
        let mut best_raw: Vec<RawDetection> = Vec::new();
        let mut best_score = (-1i32, i32::MAX); // (检出数, -汉明距离和)
        let mut saw_first = false;
        for &(th_c, eps, min_edge) in &configs {
            let mut det = Detector::new(&dict, ScalarCV);
            det.adaptive_th_constant = th_c;
            det.poly_epsilon = eps;
            det.min_edge_length = min_edge;
            let found = det.detect(&buf);
            let mut unique = Vec::with_capacity(found.len());
            Self::merge_dets(
                &mut unique,
                found.iter().map(|m| {
                    (
                        m.id,
                        std::array::from_fn(|k| (m.corners[k].x as f64, m.corners[k].y as f64)),
                        m.hamming_distance,
                    )
                }),
            );
            let score = (
                unique.len() as i32,
                -unique.iter().map(|d| d.2).sum::<i32>(),
            );
            if score > best_score {
                best_score = score;
                best_raw = unique;
            }
            // 自适应扫描：首个配置已检出 ≥3 个角标时不再扫描其余配置（原生 12MP 省 5 倍耗时）
            if !saw_first {
                saw_first = true;
                if best_raw.len() >= 3 || !allow_sweep {
                    break;
                }
            }
        }
        best_raw
    }

    /// 逆时针？顺时针旋转 90°：rot(x'=h-1-y, y'=x)=src(x,y)（精确像素置换，无插值）
    fn rotate90_cw(gray: &GrayView<'_>) -> Vec<u8> {
        let (w, h) = (gray.width, gray.height);
        let mut rot = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                rot[x * h + (h - 1 - y)] = gray.data[y * w + x];
            }
        }
        rot
    }

    // 同号且四角可按循环或逆序对应才算同一观测。阈值取较短边的 12%，至多 8 px。
    fn coincident(a: &Corners, b: &Corners) -> bool {
        let dist = |p: (f64, f64), q: (f64, f64)| (p.0 - q.0).hypot(p.1 - q.1);
        let side = |q: &Corners| {
            (0..4)
                .map(|i| dist(q[i], q[(i + 1) % 4]))
                .fold(f64::INFINITY, f64::min)
        };
        let tol = (0.12 * side(a).min(side(b))).min(8.0);
        tol > 0.0
            && (0..4).any(|start| {
                [1, 3]
                    .into_iter()
                    .any(|step| (0..4).all(|i| dist(a[i], b[(start + i * step) % 4]) <= tol))
            })
    }
    /// 同位置首选较小汉明距离，同分保留首个候选。
    fn merge_dets(a: &mut Vec<RawDetection>, b: impl IntoIterator<Item = RawDetection>) {
        for (id, quad, ham) in b {
            match a
                .iter_mut()
                .find(|(eid, old, _)| *eid == id && Self::coincident(old, &quad))
            {
                Some(e) => {
                    if ham < e.2 {
                        *e = (id, quad, ham);
                    }
                }
                None => a.push((id, quad, ham)),
            }
        }
    }
}

/// 子块边长上限（px）与重叠（px）：子块内 `not_too_near` 最小间距 = 0.05×子块宽 ≈ ≤110 px，
/// 小于同张标定纸相邻角标间距（197 mm；12MP 画幅约 150–220 px），避免误删。
pub const TILE_MAX: usize = 2200;
pub const TILE_OVERLAP: usize = 256;
/// C1：按需触发分块重试的阈值。
/// - S4 完整 16 枚、或单布靶完整 4 枚且角标足够大/不拥挤 → 跳过分块（省 ~80 ms/图）；
/// - 其余非完整状态（缺标、S2 的 8 枚、强畸变导致的 10/14 枚等）→ 触发分块补回；
/// - 角标边长中位数 <36 px（低于 docs/15 下限）或任意两角标中心距 <0.052×图宽（接近
///   aruco-rs `not_too_near` 5% 抑制半径）→ 触发分块。
pub const TILE_TRIGGER_FULL_MARKERS: usize = 16;
pub const TILE_TRIGGER_SINGLE_SHEET_MARKERS: usize = 4;
pub const TILE_TRIGGER_SMALL_EDGE_PX: f64 = 36.0;
pub const TILE_TRIGGER_CROWD_RATIO: f64 = 0.052;

/// 判断大图是否需要分块重试补回被 `not_too_near` 抑制的相邻角标。
/// 首检已完整（≥8 个角标、边长足够、无拥挤对）时跳过，省去约 80–90 ms/图。
pub fn should_run_tiled_retry(width: usize, height: usize, raw: &[RawDetection]) -> bool {
    if width <= TILE_MAX && height <= TILE_MAX {
        return false;
    }
    // 非「单布靶完整 4 枚」且非「S4 完整 16 枚」→ 视为缺标/多靶不完整，触发分块补回
    if raw.len() < TILE_TRIGGER_FULL_MARKERS && raw.len() != TILE_TRIGGER_SINGLE_SHEET_MARKERS {
        return true;
    }
    let mut edges: Vec<f64> = Vec::with_capacity(raw.len());
    let mut centers: Vec<(f64, f64)> = Vec::with_capacity(raw.len());
    for (_, q, _) in raw {
        let mut e = 0.0;
        for i in 0..4 {
            let a = q[i];
            let b = q[(i + 1) % 4];
            e += ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt();
        }
        edges.push(e / 4.0);
        centers.push((
            (q[0].0 + q[1].0 + q[2].0 + q[3].0) / 4.0,
            (q[0].1 + q[1].1 + q[2].1 + q[3].1) / 4.0,
        ));
    }
    edges.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = edges[edges.len() / 2];
    if median < TILE_TRIGGER_SMALL_EDGE_PX {
        return true;
    }
    let min_sep = TILE_TRIGGER_CROWD_RATIO * width as f64;
    let min_sep2 = min_sep * min_sep;
    for i in 0..centers.len() {
        for j in (i + 1)..centers.len() {
            let dx = centers[i].0 - centers[j].0;
            let dy = centers[i].1 - centers[j].1;
            if dx * dx + dy * dy < min_sep2 {
                return true;
            }
        }
    }
    false
}

impl ArucoRsDecoder {
    /// 把长度 `len` 切成带重叠的子区间；不超过 `max_tile` 时整幅单块。
    pub fn tile_ranges(len: usize, max_tile: usize, overlap: usize) -> Vec<(usize, usize)> {
        if len <= max_tile || max_tile <= overlap {
            return vec![(0, len)];
        }
        let n = (len - overlap).div_ceil(max_tile - overlap).max(2);
        let tile_len = (len + (n - 1) * overlap).div_ceil(n).min(len);
        let step = tile_len - overlap;
        (0..n)
            .map(|i| {
                let s = (i * step).min(len - tile_len);
                (s, s + tile_len)
            })
            .collect()
    }

    /// 分块检测（仅首配置；坐标映射回原图；同 ID 去重时优先汉明更小、其次离子块边界更远者）。
    fn detect_tiled(&self, gray: &GrayView<'_>) -> Vec<RawDetection> {
        let cols = Self::tile_ranges(gray.width, TILE_MAX, TILE_OVERLAP);
        let rows = Self::tile_ranges(gray.height, TILE_MAX, TILE_OVERLAP);
        let mut found: Vec<TileDetection> = Vec::new();
        for &(x0, x1) in &cols {
            for &(y0, y1) in &rows {
                let (tw, th) = (x1 - x0, y1 - y0);
                let mut buf = vec![0u8; tw * th];
                for y in 0..th {
                    let src = (y0 + y) * gray.width + x0;
                    buf[y * tw..(y + 1) * tw].copy_from_slice(&gray.data[src..src + tw]);
                }
                let view = GrayView {
                    width: tw,
                    height: th,
                    data: &buf,
                };
                for (id, quad, ham) in self.detect_raw(&view, false) {
                    let quad: Corners =
                        std::array::from_fn(|k| (quad[k].0 + x0 as f64, quad[k].1 + y0 as f64));
                    let mut margin = f64::INFINITY;
                    for &(px, py) in &quad {
                        let lx = px - x0 as f64;
                        let ly = py - y0 as f64;
                        margin = margin
                            .min(lx)
                            .min(ly)
                            .min(tw as f64 - lx)
                            .min(th as f64 - ly);
                    }
                    match found
                        .iter_mut()
                        .find(|e| e.0 == id && Self::coincident(&e.1, &quad))
                    {
                        Some(e) => {
                            if ham < e.2 || (ham == e.2 && margin > e.3) {
                                *e = (id, quad, ham, margin);
                            }
                        }
                        None => found.push((id, quad, ham, margin)),
                    }
                }
            }
        }
        found
            .into_iter()
            .map(|(id, quad, ham, _)| (id, quad, ham))
            .collect()
    }
}

impl MarkerDecoder for ArucoRsDecoder {
    fn backend(&self) -> DecoderBackend {
        DecoderBackend::ArucoRs
    }

    fn detect(&self, gray: &GrayView<'_>) -> Result<Vec<MarkerDetection>, ApiError> {
        if gray.width == 0 || gray.height == 0 || gray.data.len() < gray.width * gray.height {
            return Err(ApiError::new(
                codes::D14_MEMORY,
                Severity::Blocking,
                "灰度缓冲非法",
                "请重新上传图片",
                "gray buffer too small",
            ));
        }
        // 1) 首配置快扫（绝大多数图一次通过）
        let mut best_raw = self.detect_raw(gray, false);
        // 1b) 大图按需子块重试（C1）：仅首检不足/小角标/拥挤时补回 `not_too_near` 误抑制的相邻角标
        if self.config.tiled_retry && should_run_tiled_retry(gray.width, gray.height, &best_raw) {
            let tiled = self.detect_tiled(gray);
            Self::merge_dets(&mut best_raw, tiled);
        }
        // 2) 方向重试：不足 4 个时旋转 90° 首配置再检测，按 id 合并（坐标精确反映射回原图）
        let mut rot_buf: Option<(Vec<u8>, usize, usize)> = None;
        if self.config.orientation_retry && best_raw.len() < 4 {
            let (w, h) = (gray.width, gray.height);
            let rot = Self::rotate90_cw(gray);
            let rv = GrayView {
                width: h,
                height: w,
                data: &rot,
            };
            let extra = self.detect_raw(&rv, false);
            // 反映射：原图 (x, y) = (y', h-1-x')
            let mapped: Vec<RawDetection> = extra
                .into_iter()
                .map(|(id, quad, ham)| {
                    let q = std::array::from_fn(|k| (quad[k].1, (h - 1) as f64 - quad[k].0));
                    (id, q, ham)
                })
                .collect();
            Self::merge_dets(&mut best_raw, mapped);
            if best_raw.len() < 4 {
                rot_buf = Some((rot, h, w));
            }
        }
        // 3) 仍不足 4 个才做多参数扫描（原图，必要时含旋转图）
        if self.config.sweep && best_raw.len() < 4 {
            let swept = self.detect_raw(gray, true);
            if (swept.len(), -swept.iter().map(|d| d.2).sum::<i32>())
                > (best_raw.len(), -best_raw.iter().map(|d| d.2).sum::<i32>())
            {
                best_raw = swept;
            } else {
                Self::merge_dets(&mut best_raw, swept);
            }
            if let Some((rot, rw, rh)) = &rot_buf
                && best_raw.len() < 4
            {
                let rv = GrayView {
                    width: *rw,
                    height: *rh,
                    data: rot,
                };
                let extra = self.detect_raw(&rv, true);
                let h = gray.height;
                let mapped: Vec<RawDetection> = extra
                    .into_iter()
                    .map(|(id, quad, ham)| {
                        let q = std::array::from_fn(|k| (quad[k].1, (h - 1) as f64 - quad[k].0));
                        (id, q, ham)
                    })
                    .collect();
                Self::merge_dets(&mut best_raw, mapped);
            }
        }
        // 原生分辨率角点精化：aruco-rs 仅给整数近似框（原生 45–62 px 角标下约 ±1 px），
        // 用四边梯度峰值+稳健直线拟合求交（AprilTag/STag 思路）压到亚像素；失败则退回单次梯度最小二乘。
        let out: Vec<MarkerDetection> = best_raw
            .iter()
            .map(|&(id, raw, ham)| {
                match crate::corner_refine::refine_quad_by_edges(
                    gray.data,
                    gray.width,
                    gray.height,
                    raw,
                ) {
                    Some(q) => MarkerDetection {
                        id,
                        corners_px: canonical_order(q),
                        hamming_distance: ham,
                        dictionary: "DICT_4X4_50".to_string(),
                        refine: RefinePath::Edges,
                    },
                    None => {
                        let side =
                            ((raw[1].0 - raw[0].0).powi(2) + (raw[1].1 - raw[0].1).powi(2)).sqrt();
                        let win = (side * 0.12).clamp(3.0, 12.0) as usize;
                        let refined = std::array::from_fn(|i| {
                            crate::calibration::subpixel_corner_refine(
                                gray.data,
                                gray.width,
                                gray.height,
                                raw[i],
                                win,
                            )
                            .map(|(x, y, _)| (x, y))
                            .unwrap_or(raw[i])
                        });
                        MarkerDetection {
                            id,
                            corners_px: canonical_order(refined),
                            hamming_distance: ham,
                            dictionary: "DICT_4X4_50".to_string(),
                            refine: RefinePath::Subpixel,
                        }
                    }
                }
            })
            .collect();
        Ok(out)
    }
}

/// OpenCV 原生基线占位：未配置原生后端时 fail-closed，禁止静默降级。
pub struct OpencvBaselineDecoder;

impl MarkerDecoder for OpencvBaselineDecoder {
    fn backend(&self) -> DecoderBackend {
        DecoderBackend::OpencvBaseline
    }

    fn detect(&self, _gray: &GrayView<'_>) -> Result<Vec<MarkerDetection>, ApiError> {
        Err(ApiError::new(
            codes::D01_MARKER_MISSING,
            Severity::Blocking,
            "OpenCV 基线后端尚未接入原生库",
            "当前默认使用 aruco-rs；如需 OpenCV 基线请先配置原生库或互证参考进程",
            "backend=OpencvBaseline",
        ))
    }
}

/// 配置驱动的统一入口，返回检测结果与诊断信息。
pub fn decode(
    config: &DecoderConfig,
    gray: &GrayView<'_>,
) -> Result<(Vec<MarkerDetection>, DecoderDiagnostics), ApiError> {
    // wasm32-unknown-unknown 上 std::time::Instant 不可用（运行期 panic）；浏览器端耗时由 JS 侧计时
    #[cfg(not(target_arch = "wasm32"))]
    let t0 = Instant::now();
    let detections = match config.backend {
        DecoderBackend::ArucoRs => ArucoRsDecoder::new(config.clone()).detect(gray)?,
        DecoderBackend::OpencvBaseline => OpencvBaselineDecoder.detect(gray)?,
    };
    #[cfg(not(target_arch = "wasm32"))]
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    #[cfg(target_arch = "wasm32")]
    let elapsed_ms = 0.0;
    let diag = DecoderDiagnostics {
        backend: config.backend,
        elapsed_ms,
        configs_tried: if config.sweep { 6 } else { 1 },
        best_config_index: 0,
    };
    Ok((detections, diag))
}

/// 双后端互证报告（ID 一致性与角点偏差；非物理 2 mm 验收）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrossValidationReport {
    pub primary_count: usize,
    pub reference_count: usize,
    pub matched_ids: Vec<i32>,
    pub primary_only_ids: Vec<i32>,
    pub reference_only_ids: Vec<i32>,
    pub max_corner_diff_px: f64,
    pub mean_corner_diff_px: f64,
    pub all_within_tolerance: bool,
}

pub fn cross_validate(
    primary: &[MarkerDetection],
    reference: &[MarkerDetection],
    corner_tol_px: f64,
) -> CrossValidationReport {
    let p_ids: Vec<i32> = primary.iter().map(|m| m.id).collect();
    let r_ids: Vec<i32> = reference.iter().map(|m| m.id).collect();
    let mut matched = Vec::new();
    let mut diffs = Vec::new();
    for p in primary {
        if let Some(r) = reference.iter().find(|x| x.id == p.id) {
            matched.push(p.id);
            for i in 0..4 {
                diffs.push(
                    ((p.corners_px[i].0 - r.corners_px[i].0).powi(2)
                        + (p.corners_px[i].1 - r.corners_px[i].1).powi(2))
                    .sqrt(),
                );
            }
        }
    }
    let primary_only_ids = p_ids
        .iter()
        .copied()
        .filter(|id| !r_ids.contains(id))
        .collect();
    let reference_only_ids = r_ids
        .iter()
        .copied()
        .filter(|id| !p_ids.contains(id))
        .collect();
    let max_corner_diff_px = diffs.iter().copied().fold(0.0f64, f64::max);
    let mean_corner_diff_px = if diffs.is_empty() {
        0.0
    } else {
        diffs.iter().sum::<f64>() / diffs.len() as f64
    };
    CrossValidationReport {
        primary_count: primary.len(),
        reference_count: reference.len(),
        matched_ids: matched,
        primary_only_ids,
        reference_only_ids,
        max_corner_diff_px,
        mean_corner_diff_px,
        all_within_tolerance: max_corner_diff_px <= corner_tol_px,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canonical_order_is_stable_under_corner_rotation() {
        let base = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)];
        let rotated = [base[2], base[3], base[0], base[1]];
        assert_eq!(canonical_order(base), canonical_order(rotated));
    }

    #[test]
    fn tile_ranges_cover_image_with_overlap_and_cap() {
        for &len in &[4032usize, 3024, 4400, 2199, 2201, 800] {
            let t = ArucoRsDecoder::tile_ranges(len, TILE_MAX, TILE_OVERLAP);
            assert_eq!(t[0].0, 0);
            assert_eq!(t.last().unwrap().1, len);
            for &(a, b) in &t {
                assert!(b - a <= TILE_MAX, "tile too wide: {}..{}", a, b);
                assert!(a < b);
            }
            for w in t.windows(2) {
                assert!(w[0].1 >= w[1].0, "tiles gap: {:?} {:?}", w[0], w[1]);
            }
            // 重叠不超过 overlap（除单块情形）
            for w in t.windows(2) {
                assert!(
                    w[0].1 - w[1].0 >= TILE_OVERLAP.min(w[0].1 - w[0].0),
                    "overlap too small"
                );
            }
        }
    }

    #[test]
    fn merge_preserves_distinct_positions_and_ids() {
        let mut a = mk_raw(&[(100., 100.)], 76.);
        let mut b = a[0].1;
        b.rotate_left(1);
        b.reverse();
        for p in &mut b {
            p.0 += 1.;
        }
        a[0].2 = 1;
        let near = (0, b, 0);
        let far = mk_raw(&[(180., 100.)], 76.)[0];
        ArucoRsDecoder::merge_dets(&mut a, vec![near, far, (1, b, 0), near]);
        assert_eq!(a, vec![near, far, (1, b, 0)]);
        let mut offset = near.1;
        offset[0].1 += 12.;
        assert!(!ArucoRsDecoder::coincident(&near.1, &offset));
    }
    fn mk_raw(centers: &[(f64, f64)], edge: f64) -> Vec<RawDetection> {
        let h = edge / 2.0;
        centers
            .iter()
            .enumerate()
            .map(|(i, &(cx, cy))| {
                (
                    i as i32,
                    [
                        (cx - h, cy - h),
                        (cx + h, cy - h),
                        (cx + h, cy + h),
                        (cx - h, cy + h),
                    ],
                    0,
                )
            })
            .collect()
    }

    #[test]
    fn tiled_retry_threshold_judgment() {
        // 小图从不触发
        let centers_small = vec![(50.0, 50.0), (150.0, 50.0)];
        assert!(!should_run_tiled_retry(
            800,
            600,
            &mk_raw(&centers_small, 20.0)
        ));

        // 12MP 大图：S4 完整 16 枚、边长 48 px、中心距 250 px（>0.052×4032≈210）→ 跳过分块
        let centers: Vec<(f64, f64)> = (0..4)
            .flat_map(|r| (0..4).map(move |c| (400.0 + c as f64 * 250.0, 300.0 + r as f64 * 250.0)))
            .collect();
        assert!(!should_run_tiled_retry(4032, 3024, &mk_raw(&centers, 48.0)));
        // 单布靶完整 4 枚、边长足够且不拥挤 → 同样跳过分块
        assert!(!should_run_tiled_retry(
            4032,
            3024,
            &mk_raw(&centers[..4], 48.0)
        ));
        // 缺标（10 枚）或多靶不完整（8 枚）→ 触发
        assert!(should_run_tiled_retry(
            4032,
            3024,
            &mk_raw(&centers[..10], 48.0)
        ));
        assert!(should_run_tiled_retry(
            4032,
            3024,
            &mk_raw(&centers[..8], 48.0)
        ));
        // 单布靶但角标过小 → 触发
        assert!(should_run_tiled_retry(
            4032,
            3024,
            &mk_raw(&centers[..4], 30.0)
        ));
        // 小角标（中位数 <36 px，低于 docs/15 建议下限）→ 触发
        assert!(should_run_tiled_retry(4032, 3024, &mk_raw(&centers, 30.0)));
        // 拥挤对（中心距 <0.052×宽）→ 触发
        let mut crowded = centers.clone();
        crowded[1] = (400.0 + 100.0, 300.0);
        assert!(should_run_tiled_retry(4032, 3024, &mk_raw(&crowded, 48.0)));
    }

    #[test]
    fn opencv_backend_fails_closed() {
        let g = GrayView {
            width: 2,
            height: 2,
            data: &[0, 0, 0, 0],
        };
        let err = decode(
            &DecoderConfig {
                backend: DecoderBackend::OpencvBaseline,
                ..Default::default()
            },
            &g,
        )
        .unwrap_err();
        assert_eq!(err.severity, Severity::Blocking);
    }
}
