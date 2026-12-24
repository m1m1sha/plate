//! 单布靶优先的精度评估与多标靶提示门禁（2026-12-24）。
//!
//! 业务约定：用户**优先使用单布靶**（一张纸 4 枚角标，任意角色纸均可独立使用）。
//! 但单靶只有纸内 197×300 mm（A3）或 150×235 mm（A4）的基线，没有跨纸基线，
//! 大板/远距离外推时误差随距离平方增长（`docs/18`、`docs/23`），不能仅凭像素 RMS 判断达标。
//!
//! 本模块给出基于合成标定（`docs/18`、`docs/23` 的 S1/S4 对照）的**经验误差估计**：
//! - 单靶典型上界（角标像素边长 ≈47 px、RMS ≤0.06 px）：A3 0.90 mm、A4 1.20 mm；
//! - 角标像素边长缩放 `(47 / side_px)²`（角标越小，单位 mm 对应的亚像素噪声越大、外推越远）；
//! - RMS 放大因子 `max(1, rms_px / 0.06)`；
//! - 角标缺失因子 1.3。
//!
//! 当估计最坏误差 **>2.0 mm**（项目 2 mm 预算），或角标 <32 px、RMS >0.10 px、
//! 最大残差 >0.80 px、角标缺失时，置 `suggest_multi_target=true`，提示用户改用 S2/S4 多标靶。
//! 这是保守的几何自检估计，不替代独立钢卷尺真值计量验收。

use serde::{Deserialize, Serialize};

use crate::decoder::MarkerDetection;
use crate::multitarget::{HomographyConsensus, MultiTargetSolution, SolveMode};
use crate::paper::PaperFormat;

/// 项目 2 mm 总预算（mm）
pub const BUDGET_MM: f64 = 2.0;
/// D2 模型失配 RMS 门控（px）：联合求解与 8 参数单应残差均超此值时阻断 mm 输出
pub const MISMATCH_RMS_GATE_PX: f64 = 0.25;
/// 合成标定参考角标像素边长（px）
const REF_SIDE_PX: f64 = 47.0;
/// 单靶典型上界估计（mm，角标 47 px、RMS ≤0.06 px）
const SINGLE_BASE_MM: [(PaperFormat, f64); 2] = [(PaperFormat::A3, 0.90), (PaperFormat::A4, 1.20)];

/// 精度评估输入（可由检测与联合求解结果直接构造）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccuracyGateInput {
    pub single_sheet: bool,
    pub paper_format: PaperFormat,
    /// 检测角标边长中位数（px）；None 时按参考值 47 px 处理
    pub marker_side_px: Option<f64>,
    pub rms_px: f64,
    pub max_px: f64,
    pub markers_detected: usize,
    pub markers_expected: usize,
    pub layout_all_sheets_complete: bool,
}

/// 精度评估与「建议改用多标靶」门禁结果
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AccuracyGate {
    pub single_sheet: bool,
    pub paper_format: PaperFormat,
    /// 单布靶经验估计最坏误差（mm）；多标靶为 None
    pub estimated_max_err_mm: Option<f64>,
    pub budget_mm: f64,
    /// 在预算内但余量较小（>1.6 mm）
    pub tight_margin: bool,
    /// 是否提示用户改用多标靶（S2 对角双靶 / S4 四角四靶）
    pub suggest_multi_target: bool,
    /// 触发提示的具体原因（供页面展示）
    pub reasons: Vec<String>,
    pub note: String,
}

fn base_single_err_mm(format: PaperFormat) -> f64 {
    SINGLE_BASE_MM
        .iter()
        .find(|(f, _)| *f == format)
        .map(|(_, v)| *v)
        .unwrap_or(1.20)
}

/// 由检测角标估计角标边长中位数（px）
pub fn estimate_marker_side_px(
    detections: &[MarkerDetection],
    solution: &MultiTargetSolution,
) -> Option<f64> {
    let mut sides = Vec::new();
    for d in detections {
        if solution.excluded_markers.contains(&d.id) {
            continue;
        }
        for i in 0..4 {
            let a = d.corners_px[i];
            let b = d.corners_px[(i + 1) % 4];
            let e = ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt();
            if e.is_finite() && e > 0.0 {
                sides.push(e);
            }
        }
    }
    if sides.is_empty() {
        return None;
    }
    sides.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Some(sides[sides.len() / 2])
}

/// 经验精度评估：单靶估计误差超预算或质量不足时，提示改用多标靶。
pub fn evaluate_accuracy(input: AccuracyGateInput) -> AccuracyGate {
    if !input.single_sheet {
        return AccuracyGate {
            single_sheet: false,
            paper_format: input.paper_format,
            estimated_max_err_mm: None,
            budget_mm: BUDGET_MM,
            tight_margin: false,
            suggest_multi_target: false,
            reasons: Vec::new(),
            note: "多标靶联合求解（具备跨纸基线）；仍须按 docs/15 §3.2 执行畸变自标定与失配门禁"
                .to_string(),
        };
    }
    let side = input.marker_side_px.unwrap_or(REF_SIDE_PX).max(10.0);
    let scale = (REF_SIDE_PX / side).powi(2);
    let rms_factor = (input.rms_px / 0.06).max(1.0);
    let missing =
        input.markers_detected < input.markers_expected || !input.layout_all_sheets_complete;
    let miss_factor = if missing { 1.3 } else { 1.0 };
    let est = base_single_err_mm(input.paper_format) * scale * rms_factor * miss_factor;

    let mut reasons = Vec::new();
    if est > BUDGET_MM {
        reasons.push(format!(
            "单布靶估计最坏误差 ≈{:.2} mm，超过 {:.1} mm 预算",
            est, BUDGET_MM
        ));
    }
    if side < 32.0 {
        reasons.push(format!(
            "角标边长约 {:.0} px，低于 32 px 可靠解码下限（建议 ≥36 px）",
            side
        ));
    }
    if input.rms_px > 0.10 {
        reasons.push(format!(
            "联合求解像素 RMS {:.3} px 偏高（建议 ≤0.10 px）",
            input.rms_px
        ));
    }
    if input.max_px > 0.80 {
        reasons.push(format!("最大角点残差 {:.2} px 偏高", input.max_px));
    }
    if missing {
        reasons.push(format!(
            "标定纸角标不完整（{}/{}）",
            input.markers_detected, input.markers_expected
        ));
    }
    let suggest_multi_target = !reasons.is_empty();
    let tight_margin = !suggest_multi_target && est > 1.6;
    let note = if suggest_multi_target {
        "建议改用 S2 对角双靶或 S4 四角四靶并重新拍摄；单靶无跨纸基线，无法抑制大板外推误差。"
            .to_string()
    } else if tight_margin {
        "单布靶在预算内但余量较小；大板/远距离场景建议用 S2/S4 多标靶复核。".to_string()
    } else {
        "单布靶优先：当前估计误差在 2 mm 预算内；板面较大时仍建议多标靶复核。".to_string()
    };
    AccuracyGate {
        single_sheet: true,
        paper_format: input.paper_format,
        estimated_max_err_mm: Some(est),
        budget_mm: BUDGET_MM,
        tight_margin,
        suggest_multi_target,
        reasons,
        note,
    }
}

/// 由联合求解结果和检测角标直接构造精度评估
pub fn gate_from_solution(
    solution: &MultiTargetSolution,
    detections: &[MarkerDetection],
) -> AccuracyGate {
    let single_sheet = solution.mode == SolveMode::SingleSheet || solution.layout.single_sheet;
    let markers_detected = solution.layout.detected_markers.saturating_sub(
        solution
            .excluded_markers
            .len()
            .min(solution.layout.detected_markers),
    );
    evaluate_accuracy(AccuracyGateInput {
        single_sheet,
        paper_format: solution.paper_format,
        marker_side_px: estimate_marker_side_px(detections, solution),
        rms_px: solution.rms_px,
        max_px: solution.max_px,
        markers_detected,
        markers_expected: solution.layout.expected_markers,
        layout_all_sheets_complete: solution.layout.all_sheets_complete
            && solution.excluded_markers.is_empty(),
    })
}

/// D2 模型失配评估结果（联合求解 17 参数 vs 全局单应 8 参数兜底）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MismatchAssessment {
    pub multi_rms_px: f64,
    /// 单布靶单应兜底 RMS；多纸场景为 None（无模板先验不可回退）
    pub consensus_rms_px: Option<f64>,
    pub rms_ratio: f64,
    /// 联合求解残差超门控时建议改用 8 参数单应兜底
    pub fallback_recommended: bool,
    /// 两种模型残差均超门控 → 几何非平面/畸变未校，不得输出 mm 结论
    pub block_mm_output: bool,
    pub reason: String,
}

/// 用全局单应共识解评估联合求解是否受模型失配（畸变/纸翘/非共面）过度放大。
///
/// 重要边界：`docs/15` §5.2 已否决固定间距模板先验，因此**多纸场景不存在无先验的
/// `rust_core` 回退**（各纸刚体位姿不同，强制单一单应会破坏几何）；单布靶（1 张纸）才允许
/// 回退到 8 参数单应。多纸失配时一律以门控阻断 mm 输出并要求 D1 自标定 / 重拍。
/// 本评估不修改 `solve_multitarget` 的默认结果，因此不降低无失配基线（S4 0.218 mm）。
pub fn assess_model_mismatch(
    multi: &MultiTargetSolution,
    consensus: Option<&HomographyConsensus>,
) -> MismatchAssessment {
    assess_model_mismatch_with_noise(multi, consensus, 0.0)
}

/// 同 `assess_model_mismatch`，但门控随角点定位噪声下限自适应。
///
/// `noise_floor_px` 由各纸独立单应残差估计（见 `multitarget::estimate_noise_floor_px`）：
/// 无噪声合成数据为 0，保留严格 0.25 px 门控；实拍照片角点噪声 0.3–0.8 px 时门控放宽到
/// `max(0.25, 1.5 × noise_floor)`，避免把噪声受限的正常识别误判为几何失配而阻断 mm 结论。
/// 调用方应传入最终采用解（已执行 D1 时传 `selfcal.solution`），否则原始未校正解仍会被门控拦截。
pub fn assess_model_mismatch_with_noise(
    multi: &MultiTargetSolution,
    consensus: Option<&HomographyConsensus>,
    noise_floor_px: f64,
) -> MismatchAssessment {
    let gate = MISMATCH_RMS_GATE_PX.max(1.5 * noise_floor_px.max(0.0));
    let gate_txt = format!("{:.2} px", gate);
    let bad_multi = !multi.rms_px.is_finite() || multi.rms_px > gate;
    let single_sheet = multi.mode == SolveMode::SingleSheet && multi.layout.single_sheet;
    let cons = consensus.filter(|_| single_sheet);
    let bad_consensus = match cons {
        Some(c) => !c.rms_px.is_finite() || c.rms_px > gate,
        None => true,
    };
    let ratio = cons
        .map(|c| c.rms_px / multi.rms_px.max(1e-12))
        .unwrap_or(f64::NAN);
    let (fallback_recommended, block_mm_output, reason) = if !bad_multi {
        (false, false, "几何自洽：保留联合求解".to_string())
    } else if single_sheet && !bad_consensus {
        (
            true,
            false,
            format!(
                "联合求解残差 >{}，单布靶可改用 8 参数单应兜底并复核 D1 自标定",
                gate_txt
            ),
        )
    } else if single_sheet {
        (
            false,
            true,
            format!(
                "单布靶联合求解与单应兜底残差均 >{}，模型失配（畸变/非共面）；不得输出 mm 结论，须 D1 自标定或重拍",
                gate_txt
            ),
        )
    } else {
        (
            false,
            true,
            format!(
                "多纸联合求解残差 >{} 且无模板先验可回退（docs/15 §5.2）；不得输出 mm 结论，须执行 D1 自标定或重拍",
                gate_txt
            ),
        )
    };
    MismatchAssessment {
        multi_rms_px: multi.rms_px,
        consensus_rms_px: cons.map(|c| c.rms_px),
        rms_ratio: ratio,
        fallback_recommended,
        block_mm_output,
        reason,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn single_input(
        format: PaperFormat,
        side_px: f64,
        rms_px: f64,
        max_px: f64,
    ) -> AccuracyGateInput {
        AccuracyGateInput {
            single_sheet: true,
            paper_format: format,
            marker_side_px: Some(side_px),
            rms_px,
            max_px,
            markers_detected: 4,
            markers_expected: 4,
            layout_all_sheets_complete: true,
        }
    }

    #[test]
    fn single_target_a3_and_a4_clean_pass_within_2mm() {
        // 对应 A3 normal_oblique（side 47, rms 0.048, 实际 0.388 mm）与 A4 normal_oblique（46.9, 0.054, 0.937 mm）
        let g3 = evaluate_accuracy(single_input(PaperFormat::A3, 47.0, 0.048, 0.24));
        assert!(!g3.suggest_multi_target, "{:?}", g3);
        assert!(g3.estimated_max_err_mm.unwrap() < 1.0);
        let g4 = evaluate_accuracy(single_input(PaperFormat::A4, 46.9, 0.054, 0.28));
        assert!(!g4.suggest_multi_target, "{:?}", g4);
        assert!(g4.estimated_max_err_mm.unwrap() < 1.5);
    }

    #[test]
    fn single_target_a4_extreme_lowq_triggers_multi_target_prompt() {
        // 对应 A4 extreme_lowq（side 39.7, rms 0.080, 实际全板最坏 3.230 mm > 2 mm）
        let g = evaluate_accuracy(single_input(PaperFormat::A4, 39.7, 0.080, 0.40));
        assert!(g.suggest_multi_target, "{:?}", g);
        assert!(g.estimated_max_err_mm.unwrap() > BUDGET_MM);
        assert!(g.reasons.iter().any(|r| r.contains("2.0 mm 预算")));
    }

    #[test]
    fn a3_extreme_oblique_passes_but_flags_tight_margin() {
        // A3 extreme_oblique（side 39.1, rms 0.056, 实际 1.301 mm）
        let g = evaluate_accuracy(single_input(PaperFormat::A3, 39.1, 0.056, 0.30));
        assert!(!g.suggest_multi_target, "{:?}", g);
        assert!(!g.tight_margin, "{:?}", g);
        assert!((g.estimated_max_err_mm.unwrap() - 1.301).abs() < 0.05);
        // A4 extreme_oblique（side 39.4, rms 0.043, 实际 0.674 mm）：估计 1.71 mm，余量偏紧但不触发多标靶提示
        let g4 = evaluate_accuracy(single_input(PaperFormat::A4, 39.4, 0.043, 0.22));
        assert!(!g4.suggest_multi_target && g4.tight_margin, "{:?}", g4);
    }

    #[test]
    fn quality_failures_always_prompt_multi_target() {
        let small = evaluate_accuracy(single_input(PaperFormat::A3, 24.0, 0.04, 0.20));
        assert!(small.suggest_multi_target && small.reasons.iter().any(|r| r.contains("32 px")));
        let noisy = evaluate_accuracy(single_input(PaperFormat::A3, 48.0, 0.12, 0.30));
        assert!(noisy.suggest_multi_target && noisy.reasons.iter().any(|r| r.contains("RMS")));
        let residual = evaluate_accuracy(single_input(PaperFormat::A3, 48.0, 0.04, 1.20));
        assert!(
            residual.suggest_multi_target
                && residual.reasons.iter().any(|r| r.contains("最大角点残差"))
        );
        let mut missing = single_input(PaperFormat::A3, 48.0, 0.04, 0.20);
        missing.markers_detected = 3;
        let g = evaluate_accuracy(missing);
        assert!(g.suggest_multi_target && g.reasons.iter().any(|r| r.contains("不完整")));
    }

    #[test]
    fn multi_sheet_has_no_single_target_warning() {
        let g = evaluate_accuracy(AccuracyGateInput {
            single_sheet: false,
            ..single_input(PaperFormat::A4, 20.0, 1.0, 5.0)
        });
        assert!(!g.suggest_multi_target);
        assert!(g.estimated_max_err_mm.is_none());
        assert!(g.reasons.is_empty());
    }

    #[test]
    fn single_tl_sheet_is_recognised_and_solved_as_single_target() {
        use crate::decoder::{RefinePath, canonical_order};
        use crate::multitarget::solve_multitarget;
        use nalgebra::{Matrix3, Vector3};
        // 用户只打印单页 TL（IDs 0–3）独立布靶，也应优先按单布靶识别并通过精度门禁
        let h = Matrix3::new(1.0, 0.02, 300.0, -0.01, 0.98, 250.0, 1.0e-5, -1.0e-5, 1.0);
        let mut dets = Vec::new();
        for mid in 0..4 {
            let local = PaperFormat::A4.geometry().marker_corners(mid).unwrap();
            let img: [(f64, f64); 4] = local.map(|p| {
                let v = h * Vector3::new(p.0, p.1, 1.0);
                (v.x / v.z, v.y / v.z)
            });
            dets.push(MarkerDetection {
                id: mid,
                corners_px: canonical_order(img),
                hamming_distance: 0,
                dictionary: "DICT_4X4_50".to_string(),
                refine: RefinePath::Edges,
            });
        }
        let sol = solve_multitarget(&dets).expect("single TL sheet should solve");
        assert_eq!(sol.mode, SolveMode::SingleSheet);
        assert!(sol.layout.single_sheet);
        assert_eq!(sol.paper_format, PaperFormat::A4);
        let gate = gate_from_solution(&sol, &dets);
        assert!(
            gate.single_sheet && !gate.suggest_multi_target,
            "{:?}",
            gate
        );
        assert!(gate.estimated_max_err_mm.unwrap() < BUDGET_MM);
    }

    #[test]
    fn d2_mismatch_gate_blocks_only_when_both_models_diverge() {
        use crate::decoder::RefinePath;
        use crate::layout::identify_layout;
        use crate::multitarget::{HomographyConsensus, MultiTargetSolution, SolveMode};
        let dets: Vec<MarkerDetection> = (0..4)
            .map(|id| MarkerDetection {
                id,
                corners_px: [(0.0, 0.0), (40.0, 0.0), (40.0, 40.0), (0.0, 40.0)],
                hamming_distance: 0,
                dictionary: "DICT_4X4_50".to_string(),
                refine: RefinePath::Edges,
            })
            .collect();
        let mut multi = MultiTargetSolution {
            layout: identify_layout(&dets).unwrap(),
            paper_format: PaperFormat::A4,
            mode: SolveMode::SingleSheet,
            reference_role: crate::layout::SheetRole::TopLeft,
            reference_code: "TL".to_string(),
            plane_to_image: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            sheets: Vec::new(),
            excluded_markers: Vec::new(),
            observations: 16,
            parameters: 8,
            iterations: 0,
            rms_px: 0.09,
            max_px: 0.2,
        };
        let mk_cons = |rms: f64| HomographyConsensus {
            paper_format: PaperFormat::A4,
            plane_to_image: multi.plane_to_image,
            rms_px: rms,
            max_px: rms * 2.0,
            observations: 16,
        };
        // 无失配基线：保留联合求解
        let g = assess_model_mismatch(&multi, Some(&mk_cons(0.10)));
        assert!(!g.fallback_recommended && !g.block_mm_output, "{:?}", g);
        // 单布靶联合求解超门控、单应仍自洽：建议兜底但不阻断
        multi.rms_px = 0.40;
        let g = assess_model_mismatch(&multi, Some(&mk_cons(0.18)));
        assert!(g.fallback_recommended && !g.block_mm_output, "{:?}", g);
        // 两者均超门控：阻断 mm 输出
        let g = assess_model_mismatch(&multi, Some(&mk_cons(2.16)));
        assert!(!g.fallback_recommended && g.block_mm_output, "{:?}", g);
        assert!(g.reason.contains("不得输出 mm 结论"));
        // 多纸失配且无模板先验：一律阻断，不提供单应兜底
        multi.mode = SolveMode::MultiSheet;
        multi.layout.single_sheet = false;
        let g = assess_model_mismatch(&multi, None);
        assert!(
            !g.fallback_recommended && g.block_mm_output && g.consensus_rms_px.is_none(),
            "{:?}",
            g
        );
        assert!(g.reason.contains("无模板先验"));
    }

    #[test]
    fn noise_aware_mismatch_gate_does_not_block_noise_limited_real_photo() {
        use crate::decoder::RefinePath;
        use crate::layout::identify_layout;
        use crate::multitarget::{MultiTargetSolution, SolveMode};
        let dets: Vec<MarkerDetection> = (0..4)
            .map(|id| MarkerDetection {
                id,
                corners_px: [(0.0, 0.0), (40.0, 0.0), (40.0, 40.0), (0.0, 40.0)],
                hamming_distance: 0,
                dictionary: "DICT_4X4_50".to_string(),
                refine: RefinePath::Edges,
            })
            .collect();
        let mut multi = MultiTargetSolution {
            layout: identify_layout(&dets).unwrap(),
            paper_format: PaperFormat::A4,
            mode: SolveMode::MultiSheet,
            reference_role: crate::layout::SheetRole::TopLeft,
            reference_code: "TL".to_string(),
            plane_to_image: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            sheets: Vec::new(),
            excluded_markers: Vec::new(),
            observations: 64,
            parameters: 17,
            iterations: 3,
            rms_px: 0.42,
            max_px: 1.1,
        };
        // 无噪声合成基线：0.42 px 仍阻断
        assert!(assess_model_mismatch(&multi, None).block_mm_output);
        // 实拍角点噪声下限 0.64 px → 门控 0.96 px，0.42 px 属噪声受限，不阻断
        let g = assess_model_mismatch_with_noise(&multi, None, 0.64);
        assert!(!g.block_mm_output && !g.fallback_recommended, "{:?}", g);
        // 真实几何失配（校正后仍 1.4 px）依然阻断
        multi.rms_px = 1.4;
        assert!(assess_model_mismatch_with_noise(&multi, None, 0.64).block_mm_output);
    }

    #[test]
    fn estimates_marker_side_px_from_detections() {
        use crate::decoder::RefinePath;
        let d = MarkerDetection {
            id: 2,
            corners_px: [(0.0, 0.0), (40.0, 0.0), (40.0, 40.0), (0.0, 40.0)],
            hamming_distance: 0,
            dictionary: "DICT_4X4_50".to_string(),
            refine: RefinePath::Edges,
        };
        // 构造一个包含该 marker 的最小解用于排除列表检查（不参与真实求解）
        let sol = MultiTargetSolution {
            layout: crate::layout::identify_layout(std::slice::from_ref(&d)).unwrap(),
            paper_format: PaperFormat::A4,
            mode: SolveMode::SingleSheet,
            reference_role: crate::layout::SheetRole::TopLeft,
            reference_code: "TL".to_string(),
            plane_to_image: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            sheets: Vec::new(),
            excluded_markers: Vec::new(),
            observations: 4,
            parameters: 8,
            iterations: 0,
            rms_px: 0.0,
            max_px: 0.0,
        };
        assert_eq!(
            estimate_marker_side_px(std::slice::from_ref(&d), &sol),
            Some(40.0)
        );
        let mut excl = sol;
        excl.excluded_markers = vec![2];
        assert_eq!(estimate_marker_side_px(&[d], &excl), None);
    }
}
