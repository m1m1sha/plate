//! 统一 2 mm 几何度量与 sample 级判定（T04，对应 C/D/N7/N8/N10）。
//! 2 mm 为绝对最大误差前置硬门禁；P95 仅作诊断，不得替代 max。

use crate::vectorize::{Point2, max_deviation_to_polyline, point_to_segment_distance};
use serde::{Deserialize, Serialize};

pub const MAX_ERROR_MM: f64 = 2.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElementMetric {
    pub name: String,
    pub max_normal_deviation_mm: f64,
    pub endpoint_distance_mm: f64,
    pub arc_length_diff_mm: f64,
    pub passed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SampleMetrics {
    pub elements: Vec<ElementMetric>,
    pub max_error_mm: f64,
    pub p95_error_mm: f64,
    pub sample_pass: bool,
    pub failure_reasons: Vec<String>,
}

pub fn polyline_length(pts: &[Point2]) -> f64 {
    pts.windows(2)
        .map(|w| ((w[1].0 - w[0].0).powi(2) + (w[1].1 - w[0].1).powi(2)).sqrt())
        .sum()
}

/// 双向最大法向偏差（保守 Hausdorff 式）：auto->truth 与 truth->auto 取大者。
pub fn symmetric_normal_deviation(auto: &[Point2], truth: &[Point2]) -> f64 {
    max_deviation_to_polyline(auto, truth).max(max_deviation_to_polyline(truth, auto))
}

fn percentile95(values: &mut [f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let idx = ((values.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(values.len() - 1);
    values[idx]
}

pub fn evaluate_element(
    name: &str,
    auto: &[Point2],
    truth: &[Point2],
    closed: bool,
) -> ElementMetric {
    let max_normal_deviation_mm = symmetric_normal_deviation(auto, truth);
    let endpoint_distance_mm = if closed {
        let dist = |p: Point2, poly: &[Point2]| {
            poly.windows(2)
                .map(|w| point_to_segment_distance(p, w[0], w[1]))
                .fold(f64::INFINITY, f64::min)
        };
        dist(auto[0], truth).max(dist(truth[0], auto))
    } else {
        let de = |a: Point2, b: Point2| ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt();
        de(auto[0], truth[0]).max(de(auto[auto.len() - 1], truth[truth.len() - 1]))
    };
    let arc_length_diff_mm = (polyline_length(auto) - polyline_length(truth)).abs();
    let passed = max_normal_deviation_mm <= MAX_ERROR_MM
        && endpoint_distance_mm <= MAX_ERROR_MM
        && arc_length_diff_mm <= MAX_ERROR_MM;
    ElementMetric {
        name: name.to_string(),
        max_normal_deviation_mm,
        endpoint_distance_mm,
        arc_length_diff_mm,
        passed,
    }
}

/// 采样点级偏差集合（用于 P95 诊断；max 判据仍取全部要素的最大值）。
pub fn point_deviations(auto: &[Point2], truth: &[Point2]) -> Vec<f64> {
    let mut out = Vec::with_capacity(auto.len() + truth.len());
    for &p in auto {
        out.push(
            truth
                .windows(2)
                .map(|w| point_to_segment_distance(p, w[0], w[1]))
                .fold(f64::INFINITY, f64::min),
        );
    }
    for &p in truth {
        out.push(
            auto.windows(2)
                .map(|w| point_to_segment_distance(p, w[0], w[1]))
                .fold(f64::INFINITY, f64::min),
        );
    }
    out
}

pub fn evaluate_sample(elements: &[(String, Vec<Point2>, Vec<Point2>, bool)]) -> SampleMetrics {
    let evals: Vec<ElementMetric> = elements
        .iter()
        .map(|(n, a, t, c)| evaluate_element(n, a, t, *c))
        .collect();
    let mut all_point_devs = Vec::new();
    for (_, a, t, _) in elements {
        all_point_devs.extend(point_deviations(a, t));
    }
    // 绝对最大误差：所有要素的法向偏差、端点距离与弧长差取全局最大
    let max_error_mm = evals
        .iter()
        .map(|e| {
            e.max_normal_deviation_mm
                .max(e.endpoint_distance_mm)
                .max(e.arc_length_diff_mm)
        })
        .fold(0.0f64, f64::max);
    let p95_error_mm = percentile95(&mut all_point_devs);
    let failure_reasons: Vec<String> = evals
        .iter()
        .filter(|e| !e.passed)
        .map(|e| {
            format!(
                "{}: normal={:.3}mm, endpoint={:.3}mm, length={:.3}mm",
                e.name, e.max_normal_deviation_mm, e.endpoint_distance_mm, e.arc_length_diff_mm
            )
        })
        .collect();
    SampleMetrics {
        elements: evals,
        max_error_mm,
        p95_error_mm,
        sample_pass: failure_reasons.is_empty(),
        failure_reasons,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn within_2mm_passes_and_over_2mm_fails() {
        let truth = vec![
            (0.0, 0.0),
            (1000.0, 0.0),
            (1000.0, 500.0),
            (0.0, 500.0),
            (0.0, 0.0),
        ];
        let good: Vec<Point2> = truth.iter().map(|&(x, y)| (x + 1.2, y - 0.8)).collect();
        let m = evaluate_sample(&[("outer".into(), good, truth.clone(), true)]);
        assert!(m.sample_pass, "{:?}", m.failure_reasons);
        assert!(m.max_error_mm <= 2.0);

        let bad: Vec<Point2> = truth.iter().map(|&(x, y)| (x + 2.5, y)).collect();
        let m2 = evaluate_sample(&[("outer".into(), bad, truth, true)]);
        assert!(!m2.sample_pass);
        assert!(m2.max_error_mm > 2.0);
    }

    #[test]
    fn p95_never_masks_max_failure() {
        let truth = vec![(0.0, 0.0), (4000.0, 0.0)];
        let mut auto = vec![(0.0, 0.0)];
        for i in 1..100 {
            auto.push((i as f64 * 40.0, 0.1));
        }
        auto.push((4000.0, 3.0)); // 单点 3 mm 超差
        let m = evaluate_sample(&[("edge".into(), auto, truth, false)]);
        assert!(!m.sample_pass);
        assert!(m.max_error_mm > 2.0 && m.p95_error_mm < 2.0);
    }
}
