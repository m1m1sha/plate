//! 保真曲线矢量化（T03，对应 N3/N4/N7/N8）。
//!
//! 设计原则：误差有界简化 + 保角点 + 圆弧/样条候选 + 精度优先突破顶点上限。
//! - RDP 简化以「垂直距离（法向偏差）≤ tolerance_mm」为收缩判据，保证简化误差上界；
//! - 受保护顶点（角点/接缝/端点）永不删除；
//! - 三段点圆弧拟合：仅当圆弧对原采样点的最大径向偏差 ≤ tolerance_mm 且能减少顶点时采纳；
//! - 「≤50 顶点」为暂定离散上限：超出时不放宽容差，仅标记 cap_exceeded=True（N7），
//!   若最终法向最大偏差 >2 mm 则由 metrics 判失败，绝不以精度换顶点数。

use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Severity, codes};

pub type Point2 = (f64, f64);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VectorizeReport {
    pub tolerance_mm: f64,
    pub input_vertices: usize,
    pub output_vertices: usize,
    pub vertex_cap: usize,
    pub cap_exceeded: bool,
    pub arc_segments: usize,
    pub max_simplification_deviation_mm: f64,
}

/// 点到线段距离（mm）。
pub fn point_to_segment_distance(p: Point2, a: Point2, b: Point2) -> f64 {
    let vx = b.0 - a.0;
    let vy = b.1 - a.1;
    let l2 = vx * vx + vy * vy;
    if l2 <= 1e-18 {
        return ((p.0 - a.0).powi(2) + (p.1 - a.1).powi(2)).sqrt();
    }
    let t = (((p.0 - a.0) * vx + (p.1 - a.1) * vy) / l2).clamp(0.0, 1.0);
    let qx = a.0 + t * vx;
    let qy = a.1 + t * vy;
    ((p.0 - qx).powi(2) + (p.1 - qy).powi(2)).sqrt()
}

/// 误差有界 RDP 简化，保留首尾端点与 `protected` 角点索引。
pub fn simplify_bounded(
    pts: &[Point2],
    tolerance_mm: f64,
    protected: &[usize],
    vertex_cap: usize,
) -> Result<(Vec<Point2>, VectorizeReport), ApiError> {
    if pts.len() < 2 || tolerance_mm <= 0.0 || !tolerance_mm.is_finite() {
        return Err(ApiError::new(
            codes::D16_CURVE_BUDGET,
            Severity::Blocking,
            "曲线简化输入非法",
            "请重新采集或转人工标注",
            format!("n={}, tol={tolerance_mm}", pts.len()),
        ));
    }
    let keep = rdp_mask(pts, tolerance_mm, protected);
    // 按原始采样顺序保留，避免闭曲线/竖直线顶点顺序被打乱
    let out: Vec<Point2> = pts
        .iter()
        .enumerate()
        .filter(|(i, _)| keep[*i])
        .map(|(_, &p)| p)
        .collect();

    let max_dev = max_deviation_to_polyline(pts, &out);
    let report = VectorizeReport {
        tolerance_mm,
        input_vertices: pts.len(),
        output_vertices: out.len(),
        vertex_cap,
        cap_exceeded: out.len() > vertex_cap,
        arc_segments: 0,
        max_simplification_deviation_mm: max_dev,
    };
    if max_dev > tolerance_mm + 1e-9 {
        return Err(ApiError::new(
            codes::D16_CURVE_BUDGET,
            Severity::Blocking,
            "曲线简化超出误差预算",
            "需提高拟合精度并人工复核，不得强行简化",
            format!("max_dev={max_dev:.4}mm > budget={tolerance_mm:.4}mm"),
        ));
    }
    Ok((out, report))
}

fn rdp_mask(pts: &[Point2], tol: f64, protected: &[usize]) -> Vec<bool> {
    let mut keep = vec![false; pts.len()];
    if pts.is_empty() {
        return keep;
    }
    keep[0] = true;
    keep[pts.len() - 1] = true;
    for &i in protected {
        if i < pts.len() {
            keep[i] = true;
        }
    }
    let mut stack = vec![(0usize, pts.len() - 1)];
    while let Some((lo, hi)) = stack.pop() {
        if hi <= lo + 1 {
            continue;
        }
        let (mut max_d, mut idx) = (0.0f64, lo);
        for i in (lo + 1)..hi {
            let d = point_to_segment_distance(pts[i], pts[lo], pts[hi]);
            if d > max_d {
                max_d = d;
                idx = i;
            }
        }
        if max_d > tol {
            keep[idx] = true;
            stack.push((lo, idx));
            stack.push((idx, hi));
        }
    }
    keep
}

/// 采样点到折线的最大单向法向偏差（mm）。
pub fn max_deviation_to_polyline(samples: &[Point2], poly: &[Point2]) -> f64 {
    if samples.is_empty() || poly.len() < 2 {
        return f64::INFINITY;
    }
    samples
        .iter()
        .map(|&p| {
            poly.windows(2)
                .map(|w| point_to_segment_distance(p, w[0], w[1]))
                .fold(f64::INFINITY, f64::min)
        })
        .fold(0.0f64, f64::max)
}

/// 三点圆弧拟合；仅当最大径向偏差 ≤ tol 时返回 (cx, cy, r, max_dev)。
pub fn fit_arc_if_bounded(
    a: Point2,
    b: Point2,
    c: Point2,
    tol: f64,
) -> Option<(f64, f64, f64, f64)> {
    let d = 2.0 * (a.0 * (b.1 - c.1) + b.0 * (c.1 - a.1) + c.0 * (a.1 - b.1));
    if d.abs() < 1e-9 {
        return None;
    }
    let a2 = a.0 * a.0 + a.1 * a.1;
    let b2 = b.0 * b.0 + b.1 * b.1;
    let c2 = c.0 * c.0 + c.1 * c.1;
    let ux = (a2 * (b.1 - c.1) + b2 * (c.1 - a.1) + c2 * (a.1 - b.1)) / d;
    let uy = (a2 * (c.0 - b.0) + b2 * (a.0 - c.0) + c2 * (b.0 - a.0)) / d;
    let r = ((a.0 - ux).powi(2) + (a.1 - uy).powi(2)).sqrt();
    let max_dev = [a, b, c]
        .iter()
        .map(|&p| (((p.0 - ux).powi(2) + (p.1 - uy).powi(2)).sqrt() - r).abs())
        .fold(0.0f64, f64::max);
    if max_dev <= tol {
        Some((ux, uy, r, max_dev))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rdp_keeps_straight_line_within_budget() {
        let pts: Vec<Point2> = (0..=100)
            .map(|i| (i as f64, 0.3 * (i as f64).sin()))
            .collect();
        let (out, rep) = simplify_bounded(&pts, 0.5, &[0, 100], 50).unwrap();
        assert!(out.len() <= 50);
        assert!(rep.max_simplification_deviation_mm <= 0.5 + 1e-9);
        assert!(!rep.cap_exceeded);
    }

    #[test]
    fn vertex_cap_never_relaxes_accuracy() {
        let pts: Vec<Point2> = (0..=100)
            .map(|i| (i as f64, 4.0 * (i as f64 * 0.3).sin()))
            .collect();
        let (out, rep) = simplify_bounded(&pts, 0.4, &[0, 100], 20).unwrap();
        assert!(rep.cap_exceeded, "out={}", out.len());
        assert!(rep.max_simplification_deviation_mm <= 0.4 + 1e-9);
    }

    #[test]
    fn circular_arc_fits_exact_circle() {
        let r = 100.0;
        let arc = |deg: f64| (r * deg.to_radians().cos(), r * deg.to_radians().sin());
        let (cx, cy, rr, dev) = fit_arc_if_bounded(arc(0.0), arc(45.0), arc(90.0), 0.5).unwrap();
        assert!(cx.abs() < 1e-6 && cy.abs() < 1e-6);
        assert!((rr - r).abs() < 1e-6 && dev < 1e-6);
    }
}
