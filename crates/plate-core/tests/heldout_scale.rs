//! 单张 A4 居中，固定相机投影，真实 Rust 单应求解。仅测几何，不含提线、镜头畸变与纸面变形。
use plate_core::{
    decoder::{MarkerDetection, RefinePath, canonical_order},
    multitarget::{marker_local_corners_for, solve_multitarget},
    paper::PaperFormat,
};
type Pt = (f64, f64);
fn project((x, y): Pt) -> Pt {
    // 约 4.5 m 视野，绕纵轴偏转 12°，主点 (2048,1536)。
    let angle = 12_f64.to_radians();
    let scale = 3200.0 / (3600.0 + x * angle.sin());
    (2048.0 + scale * x * angle.cos(), 1536.0 + scale * y)
}
// 用同一组投影观测对比不同校正策略，测试不写入样本文件。
#[test]
fn heldout_scale() {
    for (scenario, sx, sy, noise) in [
        ("print", 0.9995, 0.9995, 0.0),
        ("axes", 0.9995, 1.0005, 0.0),
        ("mixed", 0.9995, 1.0005, 0.05),
    ] {
        for phase in 0..if noise == 0.0 { 1 } else { 32 } {
            let angle = f64::from(phase) * std::f64::consts::TAU / 32.0;

            let observations: Vec<_> = (0..4)
                .map(|id| {
                    let corners = marker_local_corners_for(PaperFormat::A4, id).unwrap();
                    let pixels = std::array::from_fn(|i| {
                        let (x, y) = corners[i];
                        let (u, v) = project(((x - 105.0) * sx, (y - 148.5) * sy));
                        let j = 4.0 * f64::from(id) + i as f64 + 1.0;
                        (
                            u + noise * (j * 3.7 + angle).sin(),
                            v + noise * (j * 2.3 + 3.0 * angle).cos(),
                        )
                    });
                    MarkerDetection {
                        id,
                        corners_px: canonical_order(pixels),
                        hamming_distance: 0,
                        dictionary: "DICT_4X4_50".into(),
                        refine: RefinePath::Edges,
                    }
                })
                .collect();
            let fit = solve_multitarget(&observations).unwrap();
            assert_eq!(fit.paper_format, PaperFormat::A4);
            assert!(fit.layout.single_sheet);

            for width in [500., 1000., 2000., 2500., 4000.] {
                let (x, y) = (width / 2., width / 4.);
                let truth = [
                    (-x, -y),
                    (x, -y),
                    (x, y),
                    (-x, y),
                    (-0.7 * x, 0.4 * y),
                    (0.55 * x, -0.2 * y),
                ];
                let observed = truth.map(|p| fit.px_to_plane(project(p)).unwrap());
                assert!(observed.iter().all(|p| p.0.is_finite() && p.1.is_finite()));
                if std::env::var_os("PLATE_HELDOUT").is_some() {
                    let mut line = format!("PLATE_SAMPLE,{scenario},{phase},{width},{sx},{sy}");
                    for (x, y) in truth.into_iter().chain(observed) {
                        use std::fmt::Write;
                        write!(&mut line, ",{x},{y}").unwrap();
                    }
                    println!("{line}");
                }
            }
        }
    }
}
