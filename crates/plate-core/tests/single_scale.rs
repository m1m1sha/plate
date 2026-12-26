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
fn error(width: f64, print: f64, noise: f64) -> f64 {
    let observations: Vec<_> = (0..4)
        .map(|id| {
            let corners = marker_local_corners_for(PaperFormat::A4, id).unwrap();
            let pixels = std::array::from_fn(|i| {
                let (x, y) = corners[i];
                let (u, v) = project(((x - 105.0) * print, (y - 148.5) * print));
                let j = 4.0 * f64::from(id) + i as f64 + 1.0;
                (u + noise * (j * 3.7).sin(), v + noise * (j * 2.3).cos())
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
    let (x, y) = (width / 2.0, width / 4.0);
    let board = [(-x, -y), (x, -y), (x, y), (-x, y)];
    let recovered = board.map(|p| fit.px_to_plane(project(p)).unwrap());
    let distance = |a: Pt, b: Pt| (a.0 - b.0).hypot(a.1 - b.1);
    let mut worst = 0.0_f64;
    for i in 0..4 {
        for j in 0..i {
            let delta = (distance(board[i], board[j]) - distance(recovered[i], recovered[j])).abs();
            assert!(delta.is_finite());
            worst = worst.max(delta);
        }
    }
    worst
}
#[test]
fn single_sheet_scale_sensitivity() {
    // 固定误差一般不能由纸面残差揭示。四边与两条对角线取最大绝对长度差。
    println!("width_mm,ideal_mm,corner_0.05px_mm,print_99.95pct_mm,both_mm");
    for width in [500., 1000., 2000., 2500., 4000.] {
        let k = 0.9995;
        let ideal = error(width, 1., 0.);
        let noisy = error(width, 1., 0.05);
        let scaled = error(width, k, 0.);
        let both = error(width, k, 0.05);
        println!("{width:.0},{ideal:.6},{noisy:.6},{scaled:.6},{both:.6}");
        assert!(ideal < 1e-5);
        assert!((scaled - width.hypot(width / 2.) * (1. / k - 1.)).abs() < 1e-5);
        assert!(noisy > ideal);
    }
}
