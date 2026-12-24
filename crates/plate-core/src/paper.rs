//! 标定纸版式几何：A3 / A4 四角标整纸版式（2026-12-24）。
//!
//! 两种纸张共用同一套 ID 绑定（每张纸占连续 4 个 ID，`layout.rs`）与同一角标尺寸
//! （DICT_4X4_50、38 mm 角标、纸内四角各一枚，黑白打印），仅纸面尺寸与角标中心距不同：
//! - **A3**：纸面 297×420 mm，角标中心 (50,60)/(247,60)/(50,360)/(247,360)，中心距 197×300 mm；
//! - **A4**：纸面 210×297 mm，角标中心 (30,31)/(180,31)/(30,266)/(180,266)，中心距 150×235 mm。
//!
//! A4 版式**不缩小角标**（仍 38 mm，单角标像素精度与 A3 完全一致），仅在 A4 纸面内把四枚角标
//! 尽量撑开：角标外缘到纸边 11 mm（横向）/ 12 mm（纵向），兼容常见打印机不可打印边距。
//! 两种版式的「中心距 / 角标边长」显著不同（A3 5.18 / 7.89，A4 3.95 / 6.18），
//! 因此可由角点几何自动判别实际打印的是 A3 还是 A4（见 `multitarget::identify_paper_format`）。
//!
//! 纸内坐标系：纸面左上角为原点，x 向右、y 向下（mm）。纸内序号 `k = id % 4`：
//! 0 右下、1 左下、2 左上、3 右上（与真实样片、合成器及 `docs/15` §1 一致）。

use serde::{Deserialize, Serialize};

/// 角标边长（mm，A3/A4 相同）
pub const MARKER_SIDE_MM: f64 = 38.0;
/// 角标半边长（mm）
pub const MARKER_HALF_MM: f64 = 19.0;

/// 标定纸纸张规格（四角标整纸版式）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PaperFormat {
    A3,
    A4,
}

impl PaperFormat {
    pub const ALL: [PaperFormat; 2] = [PaperFormat::A3, PaperFormat::A4];

    pub fn code(self) -> &'static str {
        match self {
            Self::A3 => "A3",
            Self::A4 => "A4",
        }
    }

    pub fn from_code(s: &str) -> Option<Self> {
        match s.trim().to_ascii_uppercase().as_str() {
            "A3" => Some(Self::A3),
            "A4" => Some(Self::A4),
            _ => None,
        }
    }

    /// 该规格的纸内几何（A3/A4 静态表）
    pub fn geometry(self) -> &'static PaperGeometry {
        match self {
            Self::A3 => &A3_GEOMETRY,
            Self::A4 => &A4_GEOMETRY,
        }
    }
}

/// 单种纸张规格的四角标整纸版式几何（纸内坐标，mm，y 向下）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PaperGeometry {
    pub format: PaperFormat,
    pub page_w_mm: f64,
    pub page_h_mm: f64,
    pub marker_side_mm: f64,
    /// 纸内角标中心，按 `k = id % 4` 索引：0 右下、1 左下、2 左上、3 右上
    pub centers_by_k: [(f64, f64); 4],
}

impl PaperGeometry {
    /// 角标中心（纸内 mm）；`marker_id` 须为 0..=49。
    pub fn marker_center(&self, marker_id: i32) -> Option<(f64, f64)> {
        if !(0..=crate::layout::DICT_MAX_ID).contains(&marker_id) {
            return None;
        }
        Some(self.centers_by_k[marker_id.rem_euclid(4) as usize])
    }

    /// 角标 4 个角点（纸内 mm），顺序与检测 canonical 顺序在正向摆放时一致：TL、TR、BR、BL。
    pub fn marker_corners(&self, marker_id: i32) -> Option<[(f64, f64); 4]> {
        let (cx, cy) = self.marker_center(marker_id)?;
        let h = MARKER_HALF_MM;
        Some([
            (cx - h, cy - h),
            (cx + h, cy - h),
            (cx + h, cy + h),
            (cx - h, cy + h),
        ])
    }

    /// 角标中心距（横向, 纵向）mm
    pub fn center_span_mm(&self) -> (f64, f64) {
        let tl = self.centers_by_k[2];
        let tr = self.centers_by_k[3];
        let bl = self.centers_by_k[1];
        (tr.0 - tl.0, bl.1 - tl.1)
    }

    /// 角标外缘到纸边的页边距（横向, 纵向）mm（版式左右/上下对称）
    pub fn margin_mm(&self) -> (f64, f64) {
        let tl = self.centers_by_k[2];
        (tl.0 - MARKER_HALF_MM, tl.1 - MARKER_HALF_MM)
    }

    /// 四枚角标是否全部落在纸面内（含 0 边距校验）
    pub fn markers_within_page(&self) -> bool {
        let (mx, my) = self.margin_mm();
        let (sx, sy) = self.center_span_mm();
        mx >= 0.0
            && my >= 0.0
            && mx * 2.0 + sx + self.marker_side_mm <= self.page_w_mm + 1e-9
            && my * 2.0 + sy + self.marker_side_mm <= self.page_h_mm + 1e-9
    }
}

static A3_GEOMETRY: PaperGeometry = PaperGeometry {
    format: PaperFormat::A3,
    page_w_mm: 297.0,
    page_h_mm: 420.0,
    marker_side_mm: MARKER_SIDE_MM,
    // k: 0 右下、1 左下、2 左上、3 右上
    centers_by_k: [(247.0, 360.0), (50.0, 360.0), (50.0, 60.0), (247.0, 60.0)],
};

static A4_GEOMETRY: PaperGeometry = PaperGeometry {
    format: PaperFormat::A4,
    page_w_mm: 210.0,
    page_h_mm: 297.0,
    marker_side_mm: MARKER_SIDE_MM,
    centers_by_k: [(180.0, 266.0), (30.0, 266.0), (30.0, 31.0), (180.0, 31.0)],
};

/// 指定规格的纸内角标中心（mm）
pub fn marker_center_mm(format: PaperFormat, marker_id: i32) -> Option<(f64, f64)> {
    format.geometry().marker_center(marker_id)
}

/// 指定规格的纸内角标 4 角点（mm，TL、TR、BR、BL）
pub fn marker_corners_mm(format: PaperFormat, marker_id: i32) -> Option<[(f64, f64); 4]> {
    format.geometry().marker_corners(marker_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a3_geometry_matches_legacy_expectations() {
        let g = PaperFormat::A3.geometry();
        assert_eq!((g.page_w_mm, g.page_h_mm), (297.0, 420.0));
        assert_eq!(g.center_span_mm(), (197.0, 300.0));
        assert_eq!(g.margin_mm(), (31.0, 41.0));
        assert!(g.markers_within_page());
        assert_eq!(g.marker_center(2), Some((50.0, 60.0)));
        assert_eq!(g.marker_center(0), Some((247.0, 360.0)));
        assert!(g.marker_center(50).is_none());
    }

    #[test]
    fn a4_geometry_keeps_38mm_markers_and_fits_page() {
        let g = PaperFormat::A4.geometry();
        assert_eq!((g.page_w_mm, g.page_h_mm), (210.0, 297.0));
        assert_eq!(g.marker_side_mm, 38.0);
        assert_eq!(g.center_span_mm(), (150.0, 235.0));
        assert_eq!(g.margin_mm(), (11.0, 12.0));
        assert!(g.markers_within_page());
        // 角标外缘距纸边 ≥ 10 mm（常见打印机不可打印边距上限约 5 mm）
        let (mx, my) = g.margin_mm();
        assert!(mx >= 10.0 && my >= 10.0);
        // 纸内排布：左上 id+2、右上 id+3、左下 id+1、右下 id+0
        let base = 12; // BR 槽位
        assert_eq!(
            PaperFormat::A4.geometry().marker_center(base),
            Some((180.0, 266.0))
        );
        assert_eq!(
            PaperFormat::A4.geometry().marker_center(base + 1),
            Some((30.0, 266.0))
        );
        assert_eq!(
            PaperFormat::A4.geometry().marker_center(base + 2),
            Some((30.0, 31.0))
        );
        assert_eq!(
            PaperFormat::A4.geometry().marker_center(base + 3),
            Some((180.0, 31.0))
        );
        let c = marker_corners_mm(PaperFormat::A4, base + 2).unwrap();
        assert_eq!(c, [(11.0, 12.0), (49.0, 12.0), (49.0, 50.0), (11.0, 50.0)]);
    }

    #[test]
    fn formats_are_distinguishable_by_span_to_marker_ratio() {
        let (wx3, wy3) = PaperFormat::A3.geometry().center_span_mm();
        let (wx4, wy4) = PaperFormat::A4.geometry().center_span_mm();
        let r3 = wx3 / MARKER_SIDE_MM;
        let r4 = wx4 / MARKER_SIDE_MM;
        assert!((r3 - 197.0 / 38.0).abs() < 1e-12);
        assert!((r4 - 150.0 / 38.0).abs() < 1e-12);
        // 横向中心距/边长比相差约 24%，足以自动判别
        assert!((r3 / r4 - 1.0) > 0.2);
        assert!(wy3 / MARKER_SIDE_MM - wy4 / MARKER_SIDE_MM > 1.0);
        assert_eq!(PaperFormat::from_code("a4"), Some(PaperFormat::A4));
        assert_eq!(PaperFormat::from_code(" A3 "), Some(PaperFormat::A3));
        assert_eq!(PaperFormat::from_code("A5"), None);
    }
}
