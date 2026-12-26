//! 布靶布局自动识别（N5）：由检出的角标 ID 自动判断实际使用了哪种布靶组合，
//! 不做「小板只能用 S2」之类的尺寸限制；任何布靶组合都能被识别并如实上报。
//!
//! 约定（docs/15-calibration-layout-spec.md）：每张标定纸占连续 4 个 ID，纸角色由 ID 区段唯一决定：
//! - 0–3：左上 TL；4–7：右上 TR；8–11：左下 BL；12–15：右下 BR；16–19：中心 C；
//! - 20–47：扩展槽位 Extra(5..=11)；48–49 属于不完整槽位 Extra(12)。
//!
//! 纸内排布与真实样片一致（左上 id+2、右上 id+3、左下 id+1、右下 id+0）。
//! 某张纸只要检出 ≥1 个角标即视为「在场」，同时报告该纸完整/缺失角标；布局按在场纸的角色集合判定：
//! - {C} → S1 单靶（中心）
//! - {TL,BR} 或 {TR,BL} → S2 对角双靶
//! - {TL,TR,BL,BR} → S4 四角四靶
//! - 其余 → 自定义组合 CUSTOM-<角色>（不阻断使用，仅 recommended=false）
//!
//! 板尺寸/形状不参与判定；识别结果供后续几何求解选择对应的布靶模板。

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::decoder::MarkerDetection;
use crate::error::{ApiError, Severity, codes};

/// 每张标定纸的角标数（4×4_50 码制单纸 4 个角标）
pub const MARKERS_PER_SHEET: i32 = 4;
/// DICT_4X4_50 最大 ID（0..=49）
pub const DICT_MAX_ID: i32 = 49;

/// 标定纸在布靶模板中的角色（由 ID 区段唯一决定）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum SheetRole {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
    Center,
    Extra(u8),
}

impl SheetRole {
    /// 由角标 ID 推断所属标定纸角色；非法 ID 返回 None。
    pub fn from_id(id: i32) -> Option<Self> {
        if !(0..=DICT_MAX_ID).contains(&id) {
            return None;
        }
        match id / MARKERS_PER_SHEET {
            0 => Some(Self::TopLeft),
            1 => Some(Self::TopRight),
            2 => Some(Self::BottomLeft),
            3 => Some(Self::BottomRight),
            4 => Some(Self::Center),
            s => Some(Self::Extra(s as u8)),
        }
    }

    /// 槽位序号（0..=12），用于排序与稳定输出。
    pub fn slot(&self) -> u8 {
        match self {
            Self::TopLeft => 0,
            Self::TopRight => 1,
            Self::BottomLeft => 2,
            Self::BottomRight => 3,
            Self::Center => 4,
            Self::Extra(s) => *s,
        }
    }

    /// 角色短代码（TL/TR/BL/BR/C/X5…）。
    pub fn code(&self) -> String {
        match self {
            Self::TopLeft => "TL".to_string(),
            Self::TopRight => "TR".to_string(),
            Self::BottomLeft => "BL".to_string(),
            Self::BottomRight => "BR".to_string(),
            Self::Center => "C".to_string(),
            Self::Extra(s) => format!("X{s}"),
        }
    }

    /// 该纸应有的 4 个角标 ID（不超过码表上限时截断）。
    pub fn expected_ids(&self) -> Vec<i32> {
        let base = self.slot() as i32 * MARKERS_PER_SHEET;
        (base..base + MARKERS_PER_SHEET)
            .filter(|&id| id <= DICT_MAX_ID)
            .collect()
    }
}

/// 布靶布局类别
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum LayoutKind {
    /// 单张中心靶（S1）
    SingleCenter,
    /// 对角两张靶（S2）
    Diagonal,
    /// 四角四张靶（S4）
    CornersFour,
    /// 其它组合（自定义/偏置/非推荐）
    Custom,
}

/// 单张标定纸的检出状态
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SheetStatus {
    pub role: SheetRole,
    pub detected_ids: Vec<i32>,
    pub missing_ids: Vec<i32>,
    pub complete: bool,
}

/// 布靶布局识别报告
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayoutReport {
    pub kind: LayoutKind,
    /// 规范布局编号：S1-CENTER / S2-DIAG-TL_BR / S2-DIAG-TR_BL / S4-CORNERS / CUSTOM-…
    pub layout_id: String,
    /// 是否属于推荐标准布局（S1/S2/S4）；自定义组合为 false，但不阻断使用
    pub recommended: bool,
    /// 仅 1 张标定纸在场（单布靶，允许任意角色纸独立使用，优先路径）
    pub single_sheet: bool,
    /// 在场的标定纸（按槽位排序）
    pub sheets: Vec<SheetStatus>,
    pub detected_markers: usize,
    /// 在场各纸应有角标总数（用于完整性判断）
    pub expected_markers: usize,
    /// 所有在场纸的角标是否齐全
    pub all_sheets_complete: bool,
    /// 不属于 0..=49 的异常 ID（正常解码不会出现，保留用于诊断）
    pub invalid_ids: Vec<i32>,
}

/// 由检测结果自动识别布靶布局。
/// 没有检出任何有效角标时返回 D01（定位标识缺失）错误，便于上层提示重拍。
pub fn identify_layout(detections: &[MarkerDetection]) -> Result<LayoutReport, ApiError> {
    let mut ids: BTreeSet<i32> = BTreeSet::new();
    let mut invalid: BTreeSet<i32> = BTreeSet::new();
    for d in detections {
        if SheetRole::from_id(d.id).is_some() {
            if !ids.insert(d.id) {
                return Err(ApiError::new(
                    codes::D02_SPEC_CONFLICT,
                    Severity::Blocking,
                    "同一角标编号出现多个位置，无法确定唯一标定布局",
                    "请移除重复标定纸或分开拍摄，并检查角标是否清晰",
                    format!("duplicate marker id={}", d.id),
                ));
            }
        } else {
            invalid.insert(d.id);
        }
    }
    if ids.is_empty() {
        return Err(ApiError::new(
            codes::D01_MARKER_MISSING,
            Severity::Blocking,
            "未检测到有效定位角标",
            "请检查标定纸是否完整入镜、光照与清晰度后重拍",
            "layout identify: no valid marker id",
        ));
    }

    // 按角色归组（BTreeSet 保证顺序稳定）
    let mut roles: BTreeSet<SheetRole> = BTreeSet::new();
    for &id in &ids {
        if let Some(r) = SheetRole::from_id(id) {
            roles.insert(r);
        }
    }
    let sheets: Vec<SheetStatus> = roles
        .iter()
        .map(|&role| {
            let expected = role.expected_ids();
            let detected: Vec<i32> = expected
                .iter()
                .copied()
                .filter(|id| ids.contains(id))
                .collect();
            let missing: Vec<i32> = expected
                .iter()
                .copied()
                .filter(|id| !ids.contains(id))
                .collect();
            SheetStatus {
                role,
                detected_ids: detected,
                missing_ids: missing.clone(),
                complete: missing.is_empty(),
            }
        })
        .collect();
    let detected_markers = ids.len();
    let expected_markers: usize = roles.iter().map(|r| r.expected_ids().len()).sum();
    let all_sheets_complete = sheets.iter().all(|s| s.complete);

    let set: BTreeSet<SheetRole> = roles.clone();
    let has = |r: SheetRole| set.contains(&r);
    let kind;
    let mut layout_id;
    let mut recommended = true;
    if set.len() == 1 && has(SheetRole::Center) {
        kind = LayoutKind::SingleCenter;
        layout_id = "S1-CENTER".to_string();
    } else if set.len() == 2 && has(SheetRole::TopLeft) && has(SheetRole::BottomRight) {
        kind = LayoutKind::Diagonal;
        layout_id = "S2-DIAG-TL_BR".to_string();
    } else if set.len() == 2 && has(SheetRole::TopRight) && has(SheetRole::BottomLeft) {
        kind = LayoutKind::Diagonal;
        layout_id = "S2-DIAG-TR_BL".to_string();
    } else if set.len() == 4
        && has(SheetRole::TopLeft)
        && has(SheetRole::TopRight)
        && has(SheetRole::BottomLeft)
        && has(SheetRole::BottomRight)
    {
        kind = LayoutKind::CornersFour;
        layout_id = "S4-CORNERS".to_string();
    } else {
        kind = LayoutKind::Custom;
        recommended = false;
        layout_id = format!(
            "CUSTOM-{}",
            roles.iter().map(|r| r.code()).collect::<Vec<_>>().join("+")
        );
    }
    // 防止误读：唯一的合法组合无需再改编号
    let _ = &mut layout_id;

    Ok(LayoutReport {
        kind,
        layout_id,
        recommended,
        single_sheet: sheets.len() == 1,
        sheets,
        detected_markers,
        expected_markers,
        all_sheets_complete,
        invalid_ids: invalid.into_iter().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decoder::RefinePath;

    fn mk(ids: &[i32]) -> Vec<MarkerDetection> {
        ids.iter()
            .map(|&id| MarkerDetection {
                id,
                corners_px: [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)],
                hamming_distance: 0,
                dictionary: "DICT_4X4_50".to_string(),
                refine: RefinePath::Edges,
            })
            .collect()
    }

    #[test]
    fn identifies_four_corner_layout() {
        let r = identify_layout(&mk(&(0..16).collect::<Vec<_>>())).unwrap();
        assert_eq!(r.kind, LayoutKind::CornersFour);
        assert_eq!(r.layout_id, "S4-CORNERS");
        assert!(r.recommended);
        assert!(r.all_sheets_complete);
        assert_eq!(r.sheets.len(), 4);
        assert_eq!(r.detected_markers, 16);
        assert_eq!(r.expected_markers, 16);
        let roles: Vec<SheetRole> = r.sheets.iter().map(|s| s.role).collect();
        assert_eq!(
            roles,
            vec![
                SheetRole::TopLeft,
                SheetRole::TopRight,
                SheetRole::BottomLeft,
                SheetRole::BottomRight
            ]
        );
    }

    #[test]
    fn identifies_both_diagonal_variants() {
        let tl_br: Vec<i32> = (0..4).chain(12..16).collect();
        let r = identify_layout(&mk(&tl_br)).unwrap();
        assert_eq!(r.kind, LayoutKind::Diagonal);
        assert_eq!(r.layout_id, "S2-DIAG-TL_BR");
        assert!(r.recommended);

        let tr_bl: Vec<i32> = (4..8).chain(8..12).collect();
        let r = identify_layout(&mk(&tr_bl)).unwrap();
        assert_eq!(r.kind, LayoutKind::Diagonal);
        assert_eq!(r.layout_id, "S2-DIAG-TR_BL");
        assert!(r.recommended);
    }

    #[test]
    fn identifies_center_single_layout() {
        let r = identify_layout(&mk(&[16, 17, 18, 19])).unwrap();
        assert_eq!(r.kind, LayoutKind::SingleCenter);
        assert_eq!(r.layout_id, "S1-CENTER");
        assert!(r.recommended);
        assert_eq!(r.sheets.len(), 1);
        assert_eq!(r.sheets[0].role, SheetRole::Center);
    }

    #[test]
    fn partial_markers_still_identify_layout_and_report_missing() {
        // 对角双靶只检出 4 个角标（TL 缺 1,3；BR 缺 13,14）
        let r = identify_layout(&mk(&[0, 2, 12, 15])).unwrap();
        assert_eq!(r.kind, LayoutKind::Diagonal);
        assert_eq!(r.layout_id, "S2-DIAG-TL_BR");
        assert!(!r.all_sheets_complete);
        assert_eq!(r.detected_markers, 4);
        assert_eq!(r.expected_markers, 8);
        let tl = r
            .sheets
            .iter()
            .find(|s| s.role == SheetRole::TopLeft)
            .unwrap();
        assert_eq!(tl.missing_ids, vec![1, 3]);
        let br = r
            .sheets
            .iter()
            .find(|s| s.role == SheetRole::BottomRight)
            .unwrap();
        assert_eq!(br.missing_ids, vec![13, 14]);
    }

    #[test]
    fn custom_combinations_are_recognised_not_restricted() {
        let r = identify_layout(&mk(&[0, 1, 2, 3, 4, 5, 6, 7])).unwrap();
        assert_eq!(r.kind, LayoutKind::Custom);
        assert_eq!(r.layout_id, "CUSTOM-TL+TR");
        assert!(!r.recommended);
        assert!(r.all_sheets_complete);

        // 单张角标纸放在角上（TL 角色）不是中心单靶，如实标为自定义 TL
        let r = identify_layout(&mk(&[0, 1])).unwrap();
        assert_eq!(r.kind, LayoutKind::Custom);
        assert_eq!(r.layout_id, "CUSTOM-TL");
        assert!(!r.all_sheets_complete);
    }

    #[test]
    fn extra_slot_and_invalid_ids() {
        let r = identify_layout(&mk(&[20, 21, 99])).unwrap();
        assert_eq!(r.kind, LayoutKind::Custom);
        assert_eq!(r.layout_id, "CUSTOM-X5");
        assert_eq!(r.invalid_ids, vec![99]);
        assert_eq!(r.expected_markers, 4);

        let e = identify_layout(&mk(&[])).unwrap_err();
        assert_eq!(e.code, codes::D01_MARKER_MISSING);
        assert_eq!(e.severity, Severity::Blocking);
    }
}
