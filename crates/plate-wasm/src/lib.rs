//! WASM 导出层（wasm-bindgen）：浏览器端直接调用 `plate-core` 的识别、布局、标定纸规格、
//! 多靶联合求解与畸变自标定，与原生 CLI（`plate-aruco-poc`）共用同一核心，不另写一套精度逻辑。
//!
//! 导出（`--target web` / `--target no-modules` 均可，页面使用 no-modules + 内联 base64 以支持 file://）：
//! - `plate_wasm_version() -> String`
//! - `analyze_gray(gray, width, height, f_px?) -> String`：灰度像素（行优先，长度 = width×height）
//! - `analyze_rgba(rgba, width, height, f_px?) -> String`：画布 RGBA 像素（内部按 Rec.601 转灰度）
//!
//! 返回 JSON 字符串（避免 `serde-wasm-bindgen` 额外依赖，便于单测与调试）：
//! ```json
//! {"ok":true,"width":4032,"height":3024,"marker_count":16,"markers":[...],
//!  "layout":{"layout_id":"S4-CORNERS",...},"layout_error":null,
//!  "paper":{"format":"A4","a3_rms_px":7.7,"a4_rms_px":0.12,"sheets_used":4,"markers_used":16,"ambiguous":false},
//!  "multitarget":{...},"multitarget_error":null,
//!  "selfcal":{...},"selfcal_error":null,"selfcal_status":"completed","min_sheets":4}
//! ```
//! 仅输入非法（尺寸/缓冲区不匹配）返回 `ok:false`；识别流程内的错误（无角标、布局/求解失败、
//! 自标定被拒绝等）放在对应 `*_error` 字段并给出结构化错误码，与 CLI 行为一致。
//! 注意：`wasm32-unknown-unknown` 不提供系统时钟，浏览器端耗时由 JS 侧 `performance.now()` 计量。

#[cfg(all(feature = "rectify-lab", target_arch = "wasm32"))]
mod rectify_lab;
#[cfg(any(test, all(feature = "peaks-lab", target_arch = "wasm32")))]
mod vote_lab;

use plate_core::accuracy::{
    AccuracyGate, MismatchAssessment, assess_model_mismatch_with_noise, gate_from_solution,
};
use plate_core::decoder::{DecoderConfig, GrayView, MarkerDetection, decode};
use plate_core::distortion::{
    ImageCamera, SelfCalOptions, SelfCalibratedSolution, self_calibrate_multitarget,
};
use plate_core::error::ApiError;
use plate_core::layout::{LayoutReport, identify_layout};
use plate_core::multitarget::{
    HomographyConsensus, MultiTargetSolution, PaperFormatReport, estimate_noise_floor_px,
    identify_paper_format, solve_homography_consensus, solve_multitarget,
};
use serde::Serialize;

#[derive(Serialize)]
struct Analysis {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<ApiError>,
    width: u32,
    height: u32,
    marker_count: usize,
    markers: Vec<MarkerDetection>,
    layout: Option<LayoutReport>,
    layout_error: Option<String>,
    paper: Option<PaperFormatReport>,
    multitarget: Option<MultiTargetSolution>,
    multitarget_error: Option<String>,
    /// 单布靶优先的精度评估与「建议改用多标靶」门禁
    accuracy: Option<AccuracyGate>,
    /// D2：8 参数单应兜底与模型失配门控
    consensus: Option<HomographyConsensus>,
    mismatch_assessment: Option<MismatchAssessment>,
    selfcal: Option<SelfCalibratedSolution>,
    selfcal_error: Option<String>,
    selfcal_status: &'static str,
    min_sheets: usize,
}

fn invalid_input(detail: String) -> String {
    let a = Analysis {
        ok: false,
        error: Some(ApiError::new(
            "E013",
            plate_core::Severity::Blocking,
            "输入图像数据无效",
            "请传入与宽高一致的灰度或 RGBA 像素数据",
            detail,
        )),
        width: 0,
        height: 0,
        marker_count: 0,
        markers: Vec::new(),
        layout: None,
        layout_error: None,
        paper: None,
        multitarget: None,
        multitarget_error: None,
        accuracy: None,
        consensus: None,
        mismatch_assessment: None,
        selfcal: None,
        selfcal_error: None,
        selfcal_status: "unavailable",
        min_sheets: SelfCalOptions::default().min_sheets,
    };
    serde_json::to_string(&a).unwrap_or_else(|_| "{\"ok\":false}".to_string())
}

/// RGBA（行优先，sRGB 全范围）→ 灰度（Rec.601，与 `image::DynamicImage::to_luma8` 同系）。
pub fn rgba_to_gray(rgba: &[u8]) -> Vec<u8> {
    rgba.as_chunks::<4>()
        .0
        .iter()
        .map(|p| {
            // Rec.601 亮度 0.299R + 0.587G + 0.114B，四舍五入（与 image::to_luma8 同系）
            (0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64 + 0.5) as u8
        })
        .collect()
}

fn analyze_gray_inner(gray: &[u8], width: u32, height: u32, f_px: Option<f64>) -> String {
    let need = width as usize * height as usize;
    if width == 0 || height == 0 || gray.len() != need {
        return invalid_input(format!(
            "gray_len={} size={}x{} expected={}",
            gray.len(),
            width,
            height,
            need
        ));
    }
    let view = GrayView {
        width: width as usize,
        height: height as usize,
        data: gray,
    };
    let (detections, _diag) = match decode(&DecoderConfig::default(), &view) {
        Ok(v) => v,
        Err(e) => {
            let a = Analysis {
                ok: true,
                error: None,
                width,
                height,
                marker_count: 0,
                markers: Vec::new(),
                layout: None,
                layout_error: Some(e.to_string()),
                paper: None,
                multitarget: None,
                multitarget_error: None,
                accuracy: None,
                consensus: None,
                mismatch_assessment: None,
                selfcal: None,
                selfcal_error: None,
                selfcal_status: "unavailable",
                min_sheets: SelfCalOptions::default().min_sheets,
            };
            return serde_json::to_string(&a).unwrap_or_default();
        }
    };
    analyze_markers(detections, width, height, f_px)
}

fn analyze_markers(
    detections: Vec<MarkerDetection>,
    width: u32,
    height: u32,
    f_px: Option<f64>,
) -> String {
    let (layout, layout_error) = match identify_layout(&detections) {
        Ok(r) => (Some(r), None),
        Err(e) => (None, Some(e.to_string())),
    };
    let paper = Some(identify_paper_format(&detections));
    let (multitarget, multitarget_error) = match solve_multitarget(&detections) {
        Ok(m) => (Some(m), None),
        Err(e) => (None, Some(e.to_string())),
    };
    let noise_floor_px = paper
        .as_ref()
        .and_then(|p| estimate_noise_floor_px(&detections, p.format))
        .unwrap_or(0.0);
    let options = SelfCalOptions::default();
    let min_sheets = options.min_sheets;
    let (selfcal, selfcal_error, selfcal_status) = match (layout.as_ref(), f_px) {
        (None, _) => (None, None, "unavailable"),
        (Some(report), _) if report.sheets.len() < min_sheets => {
            (None, None, "insufficient_sheets")
        }
        (Some(_), Some(f)) if f.is_finite() && f > 0.0 => {
            let cam = ImageCamera::centered(width, height, f);
            match self_calibrate_multitarget(&detections, &cam, &options) {
                Ok(r) => (Some(r), None, "completed"),
                Err(e) => (None, Some(e.to_string()), "failed"),
            }
        }
        _ => (None, None, "missing_focal"),
    };
    // D2 门控评估最终采用解：已执行 D1 且未失配时用去畸变后的解，否则仍用原始联合解阻断
    let final_solution = selfcal
        .as_ref()
        .filter(|s| !s.mismatch_suspected)
        .map(|s| &s.solution)
        .or(multitarget.as_ref());
    let consensus = if final_solution
        .map(|m| m.mode == plate_core::multitarget::SolveMode::SingleSheet && m.layout.single_sheet)
        .unwrap_or(false)
    {
        solve_homography_consensus(&detections).ok()
    } else {
        None
    };
    let mismatch_assessment = final_solution
        .map(|m| assess_model_mismatch_with_noise(m, consensus.as_ref(), noise_floor_px));
    let accuracy = multitarget
        .as_ref()
        .map(|m| gate_from_solution(m, &detections));
    let a = Analysis {
        ok: true,
        error: None,
        width,
        height,
        marker_count: detections.len(),
        markers: detections,
        layout,
        layout_error,
        paper,
        multitarget,
        multitarget_error,
        accuracy,
        consensus,
        mismatch_assessment,
        selfcal,
        selfcal_error,
        selfcal_status,
        min_sheets,
    };
    serde_json::to_string(&a).unwrap_or_default()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MeasuredSheet {
    role: String,
    x_mm: f64,
    y_mm: f64,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewInput {
    format: plate_core::paper::PaperFormat,
    markers: Vec<MarkerDetection>,
    sheets: Vec<MeasuredSheet>,
    #[serde(default)]
    checks: Vec<[(f64, f64); 2]>,
    #[serde(default)]
    radii: Option<Vec<[f64; 2]>>,
}
// 原片半径 radius px 圆盘内的位移上界。逆单应在 p+δ 的增量为 Jδ/(1+c·δ)。
fn pixel_bound(h: [[f64; 3]; 3], (x, y): (f64, f64), radius: f64) -> Option<f64> {
    if !radius.is_finite() || radius < 1.0 {
        return None;
    }
    let dot = |r: [f64; 3]| r[0] * x + r[1] * y + r[2];
    let z = dot(h[2]);
    let margin = z.abs() - radius * h[2][0].hypot(h[2][1]);
    if margin <= 1e-12 {
        return None;
    }
    let row = |r: [f64; 3]| {
        let q = dot(r) / z;
        (r[0] - q * h[2][0], r[1] - q * h[2][1])
    };
    let (a, b) = row(h[0]);
    let (c, d) = row(h[1]);
    // 2×2 矩阵最大奇异值。
    let bound = radius * ((a + d).hypot(b - c) + (a - d).hypot(b + c)) / (2.0 * margin);
    (bound.is_finite() && bound > 0.).then_some(bound)
}
fn pick_bounds(s: &MultiTargetSolution, pair: [(f64, f64); 2], r: [f64; 2]) -> Option<[f64; 2]> {
    let inv = s.homography().try_inverse()?;
    let rows = std::array::from_fn(|i| std::array::from_fn(|j| inv[(i, j)]));
    Some([
        pixel_bound(rows, pair[0], r[0])?,
        pixel_bound(rows, pair[1], r[1])?,
    ])
}
fn preview_xy(input: &str) -> Result<serde_json::Value, &'static str> {
    use plate_core::layout::SheetRole;
    use plate_core::multitarget::{solve_multitarget_measured, solve_multitarget_with_format};
    if input.len() > 65536 {
        return Err("角标数据过大，请重新识别");
    }
    let data: PreviewInput = serde_json::from_str(input).map_err(|_| "角标或实测记录不完整")?;
    let ds = &data.markers;
    let mut seen = std::collections::BTreeSet::new();
    if !(2..=5).contains(&data.sheets.len())
        || !(4..=20).contains(&ds.len())
        || ds.iter().any(|m| {
            !(0..20).contains(&m.id)
                || !seen.insert(m.id)
                || m.corners_px
                    .iter()
                    .any(|&(x, y)| x.abs() > 1e6 || y.abs() > 1e6)
        })
    {
        return Err("角标重复或范围异常，请检查标靶编号");
    }
    let paper = identify_paper_format(ds);
    if paper.ambiguous || paper.format != data.format {
        return Err("纸张版式不一致，请重新识别");
    }
    let mut spans = Vec::new();
    for s in data.sheets {
        let role = match s.role.as_str() {
            "TL" => SheetRole::TopLeft,
            "TR" => SheetRole::TopRight,
            "BL" => SheetRole::BottomLeft,
            "BR" => SheetRole::BottomRight,
            "C" => SheetRole::Center,
            _ => return Err("未知标靶编号"),
        };
        spans.push((role, s.x_mm, s.y_mm));
    }
    let nominal =
        solve_multitarget_with_format(ds, Some(data.format)).map_err(|_| "原始标定不可用")?;
    let candidate = solve_multitarget_measured(ds, data.format, &spans)
        .map_err(|_| "请逐张检查标靶编号和实测中心距")?;
    if nominal.reference_role != candidate.reference_role
        || nominal.excluded_markers != candidate.excluded_markers
        || [&nominal, &candidate].into_iter().any(|s| {
            !s.rms_px.is_finite()
                || s.sheets.len() != spans.len()
                || s.sheets
                    .iter()
                    .any(|p| p.rotation_ambiguous || p.markers_used.len() < 2)
        })
    {
        return Err("两次使用的角标或参考纸不同，请拍全标靶重试");
    }
    let convert = |x, y| {
        candidate
            .px_to_plane(nominal.plane_to_px((x, y)))
            .ok_or("坐标转换失败")
    };
    let length = |a: (f64, f64), b: (f64, f64)| (a.0 - b.0).hypot(a.1 - b.1);
    let x = length(convert(50., 140.)?, convert(150., 140.)?);
    let y = length(convert(100., 90.)?, convert(100., 190.)?);
    if !x.is_finite() || !y.is_finite() || x <= 0. || y <= 0. {
        return Err("投影异常，请重新拍摄");
    }
    // 只在解算完成后投影独立像素端点。核对线和实际长度均不参与拟合。
    if data.checks.len() > 32 {
        return Err("核对线过多");
    }
    let mut checks = Vec::new();
    let mut directions = Vec::new();
    let mut pick = Vec::new();
    if data.radii.as_ref().is_some_and(|r| {
        r.len() != data.checks.len() || r.iter().flatten().any(|x| !x.is_finite() || *x < 1.0)
    }) {
        return Err("选点半径无效");
    }
    for (index, [a, b]) in data.checks.into_iter().enumerate() {
        let radius = data.radii.as_ref().map_or([1.0; 2], |r| r[index]);
        if a == b
            || [a, b]
                .iter()
                .any(|&(x, y)| !(0.0..=1e6).contains(&x) || !(0.0..=1e6).contains(&y))
        {
            return Err("核对端点无效");
        }
        let dist = |s: &MultiTargetSolution| -> Option<f64> {
            let d = length(s.px_to_plane(a)?, s.px_to_plane(b)?);
            (d.is_finite() && d > 0.).then_some(d)
        };
        let p = nominal.px_to_plane(a).ok_or("起点不可投影")?;
        let q = nominal.px_to_plane(b).ok_or("终点不可投影")?;
        directions.push((q.1 - p.1).atan2(q.0 - p.0));
        pick.push([
            pick_bounds(&nominal, [a, b], radius).ok_or("原图端点靠近投影边界")?,
            pick_bounds(&candidate, [a, b], radius).ok_or("预览端点靠近投影边界")?,
        ]);
        checks.push([
            dist(&nominal).ok_or("名义投影无效")?,
            dist(&candidate).ok_or("实测投影无效")?,
        ]);
    }
    Ok(
        serde_json::json!({"ok":true,"planes":[nominal.plane_to_image,candidate.plane_to_image],"checks":checks,"pick":pick,"directions":directions,"reference":nominal.reference_code,"before":nominal.rms_px,"after":candidate.rms_px,"x":x,"y":y}),
    )
}
/// 仅比较同一组原始角点，不写入工作台标定或叠加镜头模型。
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn preview_sheet_xy(input: &str) -> String {
    preview_xy(input)
        .unwrap_or_else(|error| serde_json::json!({"ok":false,"error":error}))
        .to_string()
}

/// 灰度图全流程分析（decode → layout → paper format → multitarget → selfcal[f_px]）。
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn analyze_gray(gray: &[u8], width: u32, height: u32, f_px: Option<f64>) -> String {
    analyze_gray_inner(gray, width, height, f_px)
}

/// RGBA 图全流程分析（浏览器 canvas `getImageData` 直接传入）。
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn analyze_rgba(rgba: &[u8], width: u32, height: u32, f_px: Option<f64>) -> String {
    if rgba.len() != width as usize * height as usize * 4 || width == 0 || height == 0 {
        return invalid_input(format!(
            "rgba_len={} size={}x{} expected={}",
            rgba.len(),
            width,
            height,
            width as usize * height as usize * 4
        ));
    }
    let gray = rgba_to_gray(rgba);
    analyze_gray_inner(&gray, width, height, f_px)
}

/// 导出层版本（与 workspace 版本一致）
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn plate_wasm_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pixel_radius_bound_covers_skew_and_perspective() {
        let affine = [[0.25, 0., 0.], [0., 0.5, 0.], [0., 0., 1.]];
        assert_eq!(pixel_bound(affine, (0., 0.), 1.), Some(0.5));
        let h = [[0.4, 0.2, 13.], [-0.1, 0.5, 22.], [0.001, -0.002, 1.]];
        let project = |x: f64, y: f64| {
            let row = |r: [f64; 3]| r[0] * x + r[1] * y + r[2];
            (row(h[0]) / row(h[2]), row(h[1]) / row(h[2]))
        };
        for (x, y) in [(0., 0.), (200., 300.), (300., 610.)] {
            let (u, v) = project(x, y);
            for radius in [1., 2.5, 8.] {
                let bound = pixel_bound(h, (x, y), radius).unwrap();
                for k in 0..360 {
                    let (s, c) = f64::from(k).to_radians().sin_cos();
                    let (a, b) = project(x + radius * c, y + radius * s);
                    assert!((a - u).hypot(b - v) <= bound + 1e-9)
                }
            }
        }
        assert!(pixel_bound(h, (0., 499.5), 1.).is_none());
        assert!(pixel_bound(h, (0., 498.), 3.).is_none());
        assert!(pixel_bound(affine, (0., 0.), 0.5).is_none());
    }
    #[test]
    fn rgba_to_gray_uses_rec601_weights() {
        assert_eq!(rgba_to_gray(&[255, 0, 0, 255]), vec![76]);
        assert_eq!(rgba_to_gray(&[0, 255, 0, 255]), vec![150]);
        assert_eq!(rgba_to_gray(&[0, 0, 255, 255]), vec![29]);
        assert_eq!(rgba_to_gray(&[255, 255, 255, 255]), vec![255]);
        assert_eq!(rgba_to_gray(&[0, 0, 0, 255]), vec![0]);
        assert_eq!(rgba_to_gray(&[10, 20, 30, 0, 40, 50, 60, 128]).len(), 2);
    }

    #[test]
    fn invalid_pixel_buffer_is_reported_as_json_not_panic() {
        let s = analyze_gray(&[0u8; 10], 4, 4, None);
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"]["code"], "E013");
        let s = analyze_rgba(&[0u8; 8], 4, 4, None);
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["ok"], false);
    }

    #[test]
    fn fewer_than_required_sheets_skip_only_distortion() {
        use plate_core::{
            decoder::{RefinePath, canonical_order},
            multitarget::marker_local_corners_for,
            paper::PaperFormat,
        };
        for sheets in 1..=3 {
            let markers = (0..4 * sheets)
                .map(|id| {
                    let x = f64::from(id / 4) * 500.0;
                    let corners = marker_local_corners_for(PaperFormat::A4, id).unwrap();
                    MarkerDetection {
                        id,
                        corners_px: canonical_order(corners.map(|(u, v)| (2.0 * u + x, 2.0 * v))),
                        hamming_distance: 0,
                        dictionary: "DICT_4X4_50".into(),
                        refine: RefinePath::Edges,
                    }
                })
                .collect();
            let out = analyze_markers(markers, 1600, 800, Some(1200.0));
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert_eq!(v["selfcal_status"], "insufficient_sheets");
            assert_eq!(v["min_sheets"], 4);
            assert!(v["selfcal"].is_null() && v["selfcal_error"].is_null());
            assert!(v["multitarget"]["plane_to_image"].is_array(), "{out}");
        }
    }

    #[test]
    fn empty_scene_returns_d01_in_layout_error() {
        let s = analyze_gray(&[255u8; 16 * 16], 16, 16, None);
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["marker_count"], 0);
        assert!(v["layout_error"].as_str().unwrap().contains("E001"));
        assert!(v["multitarget_error"].as_str().unwrap().contains("E001"));
        assert_eq!(plate_wasm_version(), env!("CARGO_PKG_VERSION"));
    }
}
