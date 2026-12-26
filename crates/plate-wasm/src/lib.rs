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
