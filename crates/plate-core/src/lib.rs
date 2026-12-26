//! plate-core：Web(WASM) 与 Rust 后端共享的标定、亚像素、单应、保真矢量化与 2 mm 度量核心。
//! 纯 Rust 实现，无 C++ FFI；所有自研精化附数学推导（见模块头）、合成真值测试与可回退接口。

pub mod accuracy;
pub mod calibration;
pub mod corner_refine;
pub mod decoder;
pub mod distortion;
pub mod error;
pub mod layout;
pub mod metrics;
pub mod multitarget;
pub mod paper;
#[doc(hidden)]
pub mod rectify;
pub mod vectorize;

pub use accuracy::{
    AccuracyGate, AccuracyGateInput, BUDGET_MM, estimate_marker_side_px, evaluate_accuracy,
    gate_from_solution,
};
pub use calibration::{
    MarkerSpec, RadialDistortion, apply_homography, coplanar_parallax_mm, distort_point,
    extrapolation_ratio, homography_dlt, subpixel_corner_refine, verify_extrapolation,
};
pub use distortion::{
    ImageCamera, SelfCalModel, SelfCalOptions, SelfCalibratedSolution, distort_px,
    self_calibrate_multitarget, undistort_detections, undistort_px,
};
pub use error::{ApiError, Severity};
pub use layout::{LayoutKind, LayoutReport, SheetRole, identify_layout};
pub use metrics::{ElementMetric, MAX_ERROR_MM, SampleMetrics, evaluate_element, evaluate_sample};
pub use multitarget::{
    HomographyConsensus, MultiTargetSolution, PaperFormatReport, SheetSolution, SolveMode,
    identify_paper_format, marker_center_mm, marker_center_mm_for, marker_local_corners,
    marker_local_corners_for, solve_homography_consensus, solve_multitarget,
    solve_multitarget_with_format,
};
pub use paper::{PaperFormat, PaperGeometry, marker_corners_mm};
pub use vectorize::{
    Point2, VectorizeReport, fit_arc_if_bounded, max_deviation_to_polyline,
    point_to_segment_distance, simplify_bounded,
};
