//! 多靶镜头畸变自标定与去畸变（D1，`docs/19` §5、`docs/21`）。
//!
//! 背景：手机/运动相机原始图像通常带 Brown–Conrady 径向+切向畸变（`docs/19`：S4 布局下未校正
//! |k1|=0.002 即约 2 mm）。畸变参数未知时，利用同一图内多张标定纸的冗余（纸内几何已知、纸间
//! 相对位姿与单应联合可解），用「角点级去畸变 → 联合求解重投影 RMS」作为目标函数做自标定。
//!
//! 模型（Brown–Conrady，与 `calibration::distort_point` 及合成器 `scripts/synth/lens_distortion.py` 一致）：
//! ```text
//! x = (u - cx)/fx, y = (v - cy)/fy, r² = x² + y²
//! x_d = x(1 + k1 r² + k2 r⁴) + 2 p1 x y + p2 (r² + 2x²)
//! y_d = y(1 + k1 r² + k2 r⁴) + p1 (r² + 2y²) + 2 p2 x y
//! ```
//! 去畸变为不动点迭代（`xu=(xd-dx)/rad`，默认 14 次；与合成器逆映射一致）。
//!
//! 分阶段自适应模型选择（`SelfCalModel`）：
//! 1. **k1 一维搜索**：在 `[k1_min, k1_max]` 上粗网格 + 黄金分割，最小化去畸变后联合求解 RMS；
//! 2. **k2 检查**（可关）：候选 k2 逐个配局部 k1 重优化，若 RMS 降幅 > `accept_gain_px` 才接受；
//! 3. **切向 p（p1=p2）检查**（可关）：一维黄金分割，同样以 RMS 降幅门槛决定是否接受；
//! 4. 最终以选定系数去畸变角点 → `solve_multitarget` 输出跨纸单应。
//!
//! 失配告警（`mismatch_suspected`）：k1-only 模型（或已接受模型）未接受的增益 > 噪声自适应门控、
//! 或校正后 RMS > 噪声自适应门控、或自标定未改善原残差、或 k1 搜索触边界，均置位并给出
//! `mismatch_reasons`，提示镜头模型失配/需人工复核或改用已知镜头配置文件，不得静默视为已校正。
//! 噪声下限由各纸独立单应残差估计：合成无噪声数据沿用严格绝对阈值，实拍噪声不会被误判为几何失配；
//! 未失配但残差仍高于 0.25 px 时置 `residual_warning=true`（噪声受限，提示复核但不阻断）。
//!
//! WASM：纯 f64 标量运算，无平台依赖。耗时：单图约 1.5×10² 次联合求解（release 约 0.1–0.5 ms/次）。

use serde::{Deserialize, Serialize};

use crate::calibration::RadialDistortion;
use crate::decoder::MarkerDetection;
use crate::error::{ApiError, Severity, codes};
use crate::layout::identify_layout;
use crate::multitarget::{
    MultiTargetSolution, estimate_noise_floor_px, identify_paper_format, noise_excess_px,
    solve_multitarget_with_format,
};
use crate::paper::PaperFormat;

/// 相机内参与图像尺寸（畸变模型以主点 `(cx,cy)`、像素焦距 `(fx,fy)` 归一化）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ImageCamera {
    pub width: u32,
    pub height: u32,
    pub fx: f64,
    pub fy: f64,
    pub cx: f64,
    pub cy: f64,
}

impl ImageCamera {
    /// 以图像中心为主点、`fx=fy=f_px` 构建相机（EXIF 焦距/近似先验）。
    pub fn centered(width: u32, height: u32, f_px: f64) -> Self {
        Self {
            width,
            height,
            fx: f_px,
            fy: f_px,
            cx: width as f64 / 2.0,
            cy: height as f64 / 2.0,
        }
    }

    /// 校验尺寸与内参（有限且为正）。
    pub fn validate(&self) -> Result<(), ApiError> {
        let ok = self.width > 0
            && self.height > 0
            && self.fx.is_finite()
            && self.fy.is_finite()
            && self.cx.is_finite()
            && self.cy.is_finite()
            && self.fx > 0.0
            && self.fy > 0.0;
        if ok {
            Ok(())
        } else {
            Err(ApiError::new(
                codes::D08_PERSPECTIVE,
                Severity::Blocking,
                "相机内参无效，无法自标定去畸变",
                "请提供有效的图像尺寸与像素焦距（EXIF 焦距或近似先验）",
                format!(
                    "size={}x{} fx={} fy={} cx={} cy={}",
                    self.width, self.height, self.fx, self.fy, self.cx, self.cy
                ),
            ))
        }
    }
}

/// 像素坐标正向畸变（理想 → 观测）。
pub fn distort_px(px: (f64, f64), cam: &ImageCamera, d: &RadialDistortion) -> (f64, f64) {
    crate::calibration::distort_point(px.0, px.1, cam.fx, cam.fy, cam.cx, cam.cy, d)
}

/// 像素坐标逆畸变（观测 → 理想），不动点迭代 `iters` 次。
pub fn undistort_px(
    px: (f64, f64),
    cam: &ImageCamera,
    d: &RadialDistortion,
    iters: usize,
) -> (f64, f64) {
    let xd = (px.0 - cam.cx) / cam.fx;
    let yd = (px.1 - cam.cy) / cam.fy;
    let (mut xu, mut yu) = (xd, yd);
    for _ in 0..iters {
        let r2 = xu * xu + yu * yu;
        let rad = 1.0 + d.k1 * r2 + d.k2 * r2 * r2;
        if rad.abs() < 1e-9 || !rad.is_finite() {
            break;
        }
        let dx = 2.0 * d.p1 * xu * yu + d.p2 * (r2 + 2.0 * xu * xu);
        let dy = d.p1 * (r2 + 2.0 * yu * yu) + 2.0 * d.p2 * xu * yu;
        xu = (xd - dx) / rad;
        yu = (yd - dy) / rad;
    }
    (xu * cam.fx + cam.cx, yu * cam.fy + cam.cy)
}

/// 对全部检测角点做角点级去畸变（保留 ID/顺序/精化路径，仅替换像素坐标）。
pub fn undistort_detections(
    detections: &[MarkerDetection],
    cam: &ImageCamera,
    d: &RadialDistortion,
    iters: usize,
) -> Vec<MarkerDetection> {
    detections
        .iter()
        .map(|m| {
            let mut out = m.clone();
            for c in out.corners_px.iter_mut() {
                *c = undistort_px(*c, cam, d, iters);
            }
            out
        })
        .collect()
}

/// 自标定模型选择结果
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SelfCalModel {
    /// 仅 k1（k2=p1=p2=0）
    K1Only,
    /// k1 + k2 径向
    RadialK1K2,
    /// k1 + k2 + 切向（p1=p2 对称近似）
    FullBrown,
}

/// 自标定参数（默认值与 `docs/19` §5 Python 原型一致：31 点粗网格 + 16 次黄金分割，搜索 ±0.15）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SelfCalOptions {
    pub k1_min: f64,
    pub k1_max: f64,
    pub coarse_steps: usize,
    pub golden_iters: usize,
    /// 是否尝试 k2 径向阶（仅当 RMS 降幅 > accept_gain_px 才接受）
    pub refine_k2: bool,
    pub k2_candidates: Vec<f64>,
    /// 每个 k2 候选内 k1 局部重优化窗口（±）
    pub k2_window: f64,
    pub k2_golden_iters: usize,
    /// 选定 k2 候选后连续细化：外侧黄金分割半宽与次数（内侧重优化 k1）
    pub k2_refine_window: f64,
    pub k2_refine_iters: usize,
    /// 是否尝试切向 p1=p2
    pub refine_tangential: bool,
    pub p_max: f64,
    pub tangential_iters: usize,
    /// 高阶梯（k2/切向）被接受的最小 RMS 降幅：绝对（px）或相对当前 RMS 的比例，任一满足即接受
    pub accept_gain_px: f64,
    pub accept_gain_rel: f64,
    /// 未接受的高阶增益超过该值 → 失配告警（px）
    pub mismatch_gain_px: f64,
    /// 校正后 RMS 超过该值 → 失配告警（px）
    pub mismatch_rms_px: f64,
    /// 至少需要的标定纸数。默认 4（S4 四角 4 靶）：S2（2 纸）自标定实测 0.97–2.34 mm 未达 2 mm 预算，
    /// 默认 fail-closed 拒绝；仅在试验/已知低畸变场景可显式调小。
    pub min_sheets: usize,
    /// 去畸变不动点迭代次数
    pub undistort_iters: usize,
}

impl Default for SelfCalOptions {
    fn default() -> Self {
        Self {
            k1_min: -0.15,
            k1_max: 0.15,
            coarse_steps: 31,
            golden_iters: 16,
            refine_k2: true,
            k2_candidates: vec![-0.08, -0.05, -0.02, 0.02, 0.05, 0.08],
            k2_window: 0.05,
            k2_golden_iters: 10,
            k2_refine_window: 0.03,
            k2_refine_iters: 10,
            refine_tangential: true,
            p_max: 0.005,
            tangential_iters: 14,
            accept_gain_px: 0.02,
            accept_gain_rel: 0.10,
            mismatch_gain_px: 0.005,
            mismatch_rms_px: 0.25,
            min_sheets: 4,
            undistort_iters: 14,
        }
    }
}

/// 自标定 + 去畸变后的联合求解结果
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelfCalibratedSolution {
    pub camera: ImageCamera,
    /// 标定纸版式（A3/A4；由角点自动识别后固定用于整轮自标定）
    pub paper_format: PaperFormat,
    pub model: SelfCalModel,
    /// 最终应用的 Brown–Conrady 系数（未启用/未接受的项为 0）
    pub coefficients: RadialDistortion,
    /// `coefficients.k1` 的别名（便于检索）
    pub k1_estimate: f64,
    /// 未去畸变（k=0）时联合求解 RMS；原始求解失败时为 None
    pub rms_raw_px: Option<f64>,
    /// 校正后联合求解 RMS / 最大残差（px）
    pub rms_px: f64,
    pub max_px: f64,
    /// 搜索过程的联合求解评估次数
    pub evaluations: usize,
    /// k1 最优值触及搜索边界
    pub hit_search_bound: bool,
    /// 模型失配疑似（见模块头规则；阈值随角点噪声下限自适应）
    pub mismatch_suspected: bool,
    /// 触发失配告警的具体原因（供页面给出可操作指引，避免只报一句布尔值）
    pub mismatch_reasons: Vec<String>,
    /// 未失配但校正后 RMS 仍高于绝对门控（噪声受限）：提示复核，不阻断 mm 输出
    pub residual_warning: bool,
    /// 角点定位噪声下限估计（各纸独立单应 RMS，px）
    pub noise_floor_px: Option<f64>,
    /// k2 方向未补偿前的 RMS 降幅（决定是否接受 k2 / 靠着它报失配）
    pub k2_gain_px: f64,
    /// 切向方向未补偿前的 RMS 降幅（决定是否接受 p / 靠着它报失配）
    pub tangential_gain_px: f64,
    /// 在去畸变坐标中求解的跨纸单应、各纸位姿与残差
    pub solution: MultiTargetSolution,
}

fn golden_min<F: FnMut(f64) -> f64>(mut f: F, a: f64, b: f64, iters: usize) -> (f64, f64) {
    const GR: f64 = 0.618_033_988_749_894_9;
    if b.partial_cmp(&a) != Some(std::cmp::Ordering::Greater) {
        let v = f(a);
        return (a, v);
    }
    let (mut a, mut b) = (a, b);
    let mut c = b - GR * (b - a);
    let mut d = a + GR * (b - a);
    let mut fc = f(c);
    let mut fd = f(d);
    for _ in 0..iters {
        if fc <= fd {
            b = d;
            d = c;
            fd = fc;
            c = b - GR * (b - a);
            fc = f(c);
        } else {
            a = c;
            c = d;
            fc = fd;
            d = a + GR * (b - a);
            fd = f(d);
        }
    }
    if fc <= fd { (c, fc) } else { (d, fd) }
}

struct CalibCtx<'a> {
    detections: &'a [MarkerDetection],
    camera: &'a ImageCamera,
    opts: &'a SelfCalOptions,
    format: PaperFormat,
    evaluations: usize,
}

impl CalibCtx<'_> {
    fn rms_for(&mut self, c: &RadialDistortion) -> f64 {
        self.evaluations += 1;
        let und = undistort_detections(self.detections, self.camera, c, self.opts.undistort_iters);
        match solve_multitarget_with_format(&und, Some(self.format)) {
            Ok(sol) if sol.rms_px.is_finite() => sol.rms_px,
            _ => f64::INFINITY,
        }
    }

    fn solve_for(
        &mut self,
        c: &RadialDistortion,
    ) -> Result<(Vec<MarkerDetection>, MultiTargetSolution), ApiError> {
        self.evaluations += 1;
        let und = undistort_detections(self.detections, self.camera, c, self.opts.undistort_iters);
        let sol = solve_multitarget_with_format(&und, Some(self.format))?;
        Ok((und, sol))
    }
}

/// 多靶畸变自标定 + 去畸变 + 联合求解入口（D1）。
///
/// 输入：检测角点（至少 `opts.min_sheets` 张标定纸；S1 单纸返回 D08），相机内参（EXIF 像素焦距 +
/// 图像尺寸，主点取图像中心）。输出：选定模型与系数、校正后联合求解结果、失配告警。
pub fn self_calibrate_multitarget(
    detections: &[MarkerDetection],
    camera: &ImageCamera,
    opts: &SelfCalOptions,
) -> Result<SelfCalibratedSolution, ApiError> {
    camera.validate()?;
    if opts.coarse_steps < 3 || opts.golden_iters == 0 || opts.undistort_iters == 0 {
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Blocking,
            "自标定参数无效",
            "请检查 self-cal 选项（至少 3 个粗网格点与 1 次迭代）",
            format!(
                "coarse_steps={} golden_iters={} undistort_iters={}",
                opts.coarse_steps, opts.golden_iters, opts.undistort_iters
            ),
        ));
    }
    if opts.k1_max <= opts.k1_min || !opts.k1_min.is_finite() || !opts.k1_max.is_finite() {
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Blocking,
            "畸变搜索区间无效",
            "请设置 k1_min < k1_max",
            format!("k1_min={} k1_max={}", opts.k1_min, opts.k1_max),
        ));
    }
    let layout = identify_layout(detections)?;
    if layout.sheets.len() < opts.min_sheets {
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Blocking,
            "标定纸数量不足，无法进行畸变自标定",
            format!(
                "当前畸变自标定至少需要 {} 张不同标定纸，请让整套标定纸同时入镜",
                opts.min_sheets
            ),
            format!(
                "layout={} sheets={} min_sheets={}",
                layout.layout_id,
                layout.sheets.len(),
                opts.min_sheets
            ),
        ));
    }

    // 版式（A3/A4）在整轮自标定中固定一次，避免搜索过程中在两种几何之间抖动
    let paper_format = identify_paper_format(detections).format;
    let mut ctx = CalibCtx {
        detections,
        camera,
        opts,
        format: paper_format,
        evaluations: 0,
    };
    // 0) 未校正基线
    let zero = RadialDistortion::default();
    let raw = ctx.rms_for(&zero);
    let rms_raw_px = raw.is_finite().then_some(raw);

    // 1) k1 粗网格 + 黄金分割
    let n = opts.coarse_steps;
    let step = (opts.k1_max - opts.k1_min) / (n - 1) as f64;
    let mut grid_best = f64::INFINITY;
    let mut grid_i = 0usize;
    for i in 0..n {
        let k = opts.k1_min + step * i as f64;
        let c = RadialDistortion {
            k1: k,
            k2: 0.0,
            p1: 0.0,
            p2: 0.0,
        };
        let r = ctx.rms_for(&c);
        if r < grid_best {
            grid_best = r;
            grid_i = i;
        }
    }
    if !grid_best.is_finite() {
        // 所有候选都求解失败：返回原始求解的错误（或最后一次结果）
        let (_, _) = ctx.solve_for(&zero)?;
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Blocking,
            "畸变自标定未得到有效求解",
            "请检查标定纸是否完整入镜、是否共面；必要时重拍",
            format!(
                "evaluations={} layout={}",
                ctx.evaluations, layout.layout_id
            ),
        ));
    }
    let a = opts.k1_min + step * grid_i.saturating_sub(1) as f64;
    let b = opts.k1_min + step * (grid_i + 1).min(n - 1) as f64;
    let (mut k1, mut r_cur) = golden_min(
        |x| {
            ctx.rms_for(&RadialDistortion {
                k1: x,
                k2: 0.0,
                p1: 0.0,
                p2: 0.0,
            })
        },
        a,
        b,
        opts.golden_iters,
    );
    let mut model = SelfCalModel::K1Only;

    // 2) k2 径向阶（局部重优化 k1；选定候选后再嵌套细化 k2）
    let mut k2 = 0.0f64;
    let mut k2_gain = 0.0f64;
    if opts.refine_k2 {
        let (mut best_k1, mut best_k2, mut best_r) = (k1, 0.0f64, r_cur);
        let lo_k1 = |k1c: f64| (k1c - opts.k2_window).max(opts.k1_min);
        let hi_k1 = |k1c: f64| (k1c + opts.k2_window).min(opts.k1_max);
        for &cand in &opts.k2_candidates {
            if !cand.is_finite() || cand.abs() < 1e-15 {
                continue;
            }
            let (lo, hi) = (lo_k1(k1), hi_k1(k1));
            if hi.partial_cmp(&lo) != Some(std::cmp::Ordering::Greater) {
                continue;
            }
            let (kk, rr) = golden_min(
                |x| {
                    ctx.rms_for(&RadialDistortion {
                        k1: x,
                        k2: cand,
                        p1: 0.0,
                        p2: 0.0,
                    })
                },
                lo,
                hi,
                opts.k2_golden_iters,
            );
            if rr < best_r {
                best_k1 = kk;
                best_k2 = cand;
                best_r = rr;
            }
        }
        // 连续细化 k2：外侧黄金分割，每次重优化局部 k1（嵌套）
        if best_r < r_cur
            && opts.k2_refine_iters > 0
            && opts.k2_refine_window > 0.0
            && best_r.is_finite()
        {
            let k1c = best_k1;
            let (lo, hi) = (lo_k1(k1c), hi_k1(k1c));
            let mut inner = |k2v: f64| {
                golden_min(
                    |x| {
                        ctx.rms_for(&RadialDistortion {
                            k1: x,
                            k2: k2v,
                            p1: 0.0,
                            p2: 0.0,
                        })
                    },
                    lo,
                    hi,
                    opts.k2_golden_iters,
                )
                .1
            };
            let (kk2, _) = golden_min(
                &mut inner,
                best_k2 - opts.k2_refine_window,
                best_k2 + opts.k2_refine_window,
                opts.k2_refine_iters,
            );
            drop(inner);
            let (k1f, rf) = golden_min(
                |x| {
                    ctx.rms_for(&RadialDistortion {
                        k1: x,
                        k2: kk2,
                        p1: 0.0,
                        p2: 0.0,
                    })
                },
                lo,
                hi,
                opts.k2_golden_iters,
            );
            if rf < best_r {
                best_k1 = k1f;
                best_k2 = kk2;
                best_r = rf;
            }
        }
        if r_cur.is_finite() && best_r.is_finite() {
            k2_gain = (r_cur - best_r).max(0.0);
        }
        let accept = k2_gain > opts.accept_gain_px
            || (r_cur.is_finite() && k2_gain > opts.accept_gain_rel * r_cur);
        if accept {
            k1 = best_k1;
            k2 = best_k2;
            r_cur = best_r;
            model = SelfCalModel::RadialK1K2;
        }
    }

    // 3) 切向（p1=p2）
    let mut p = 0.0f64;
    let mut p_gain = 0.0f64;
    if opts.refine_tangential && opts.p_max > 0.0 {
        let (pp, rp) = golden_min(
            |x| {
                ctx.rms_for(&RadialDistortion {
                    k1,
                    k2,
                    p1: x,
                    p2: x,
                })
            },
            -opts.p_max,
            opts.p_max,
            opts.tangential_iters,
        );
        if r_cur.is_finite() && rp.is_finite() {
            p_gain = (r_cur - rp).max(0.0);
        }
        let accept = p_gain > opts.accept_gain_px
            || (r_cur.is_finite() && p_gain > opts.accept_gain_rel * r_cur);
        if accept {
            p = pp;
            model = SelfCalModel::FullBrown;
        }
    }

    let coefficients = RadialDistortion {
        k1,
        k2,
        p1: p,
        p2: p,
    };
    let (_, solution) = ctx.solve_for(&coefficients)?;

    let bound_tol = 0.01 * (opts.k1_max - opts.k1_min);
    let hit_search_bound =
        (k1 - opts.k1_min).abs() <= bound_tol || (opts.k1_max - k1).abs() <= bound_tol;

    // 角点噪声下限：各纸独立单应残差（可吸收纸内透视与平滑畸变，主要反映角点定位噪声）。
    // 实拍照片噪声可达 0.3–0.8 px，固定 0.005 px 增益门控会把噪声过拟合误判为模型失配；
    // 合成无噪声数据该值接近 0，仍沿用严格阈值（可拦截 mixA/B 等未建模高阶项）。
    let noise_floor_px = estimate_noise_floor_px(detections, paper_format);
    let nf = noise_excess_px(noise_floor_px.unwrap_or(0.0));
    let gain_gate = opts.mismatch_gain_px.max(0.15 * nf);
    let rms_gate = opts
        .mismatch_rms_px
        .max(1.5 * noise_floor_px.unwrap_or(0.0));
    let no_improvement = rms_raw_px
        .map(|r| {
            solution.rms_px > 0.90 * r
                && solution.rms_px > opts.mismatch_rms_px
                && solution.rms_px > 1.25 * noise_floor_px.unwrap_or(0.0)
        })
        .unwrap_or(false);

    // 未接受的剩余高阶增益：k1-only 同时看 k2 与切向；k1+k2 只看切向；full 已无
    let unaccepted_gain = match model {
        SelfCalModel::K1Only => k2_gain.max(p_gain),
        SelfCalModel::RadialK1K2 => p_gain,
        SelfCalModel::FullBrown => 0.0,
    };
    let mut mismatch_reasons = Vec::new();
    if hit_search_bound {
        mismatch_reasons.push(format!(
            "k1 估计 {:.4} 触及搜索边界 [{}, {}]：焦距 f_px 先验可能不准，请按 EXIF 35mm 等效焦距填写 f_px 后重试",
            k1, opts.k1_min, opts.k1_max
        ));
    }
    if unaccepted_gain > gain_gate {
        mismatch_reasons.push(format!(
            "未建模高阶畸变增益 {:.4} px > 噪声自适应门控 {:.4} px（超基线噪声余量 {:.3} px）：镜头存在当前模型无法吸收的 k2/切向畸变",
            unaccepted_gain, gain_gate, nf
        ));
    }
    if solution.rms_px > rms_gate {
        mismatch_reasons.push(format!(
            "去畸变后联合残差 {:.3} px > 噪声自适应门控 {:.3} px：标靶可能不共面/纸翘，或畸变模型仍失配",
            solution.rms_px, rms_gate
        ));
    } else if no_improvement {
        mismatch_reasons.push(format!(
            "自标定未改善几何（原始 {:.3} px → 校正 {:.3} px）：畸变参数不可辨识或镜头模型不适用",
            rms_raw_px.unwrap_or(f64::NAN),
            solution.rms_px
        ));
    }
    let mismatch_suspected = !mismatch_reasons.is_empty();
    let residual_warning = !mismatch_suspected && solution.rms_px > opts.mismatch_rms_px;

    Ok(SelfCalibratedSolution {
        camera: *camera,
        paper_format,
        model,
        coefficients,
        k1_estimate: k1,
        rms_raw_px,
        rms_px: solution.rms_px,
        max_px: solution.max_px,
        evaluations: ctx.evaluations,
        hit_search_bound,
        mismatch_suspected,
        mismatch_reasons,
        residual_warning,
        noise_floor_px,
        k2_gain_px: k2_gain,
        tangential_gain_px: p_gain,
        solution,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decoder::{RefinePath, canonical_order};
    use crate::layout::SheetRole;
    use crate::multitarget::{MARKER_CENTERS_MM, marker_local_corners};
    use nalgebra::{Matrix3, Vector3};

    /// 与基准 normal_oblique 几何类似：约 1 px/mm、板面居中覆盖 4032×3024 画面
    fn scene_h() -> Matrix3<f64> {
        Matrix3::new(1.00, 0.05, 841.0, -0.03, 0.98, 937.0, 1.5e-6, -2.0e-6, 1.0)
    }

    fn sheets() -> [(SheetRole, f64, f64, f64); 4] {
        [
            (SheetRole::TopLeft, 0.0, 25.0, 25.0),
            (SheetRole::TopRight, 0.03, 2078.0, 25.0),
            (SheetRole::BottomLeft, -0.02, 25.0, 755.0),
            (SheetRole::BottomRight, 0.04, 2078.0, 755.0),
        ]
    }

    fn proj(h: &Matrix3<f64>, p: (f64, f64)) -> (f64, f64) {
        let v = h * Vector3::new(p.0, p.1, 1.0);
        (v.x / v.z, v.y / v.z)
    }

    fn scene_detections(cam: &ImageCamera, d: &RadialDistortion) -> Vec<MarkerDetection> {
        let h = scene_h();
        let mut out = Vec::new();
        for &(role, theta, tx, ty) in &sheets() {
            let (s, c) = theta.sin_cos();
            let base = role.slot() as i32 * 4;
            for &(k, _) in &MARKER_CENTERS_MM {
                let mid = base + k;
                let local = marker_local_corners(mid).unwrap();
                let img: [(f64, f64); 4] = std::array::from_fn(|i| {
                    let q = (
                        c * local[i].0 - s * local[i].1 + tx,
                        s * local[i].0 + c * local[i].1 + ty,
                    );
                    distort_px(proj(&h, q), cam, d)
                });
                out.push(MarkerDetection {
                    id: mid,
                    corners_px: canonical_order(img),
                    hamming_distance: 0,
                    dictionary: "DICT_4X4_50".to_string(),
                    refine: RefinePath::Edges,
                });
            }
        }
        out
    }

    fn test_opts() -> SelfCalOptions {
        SelfCalOptions {
            coarse_steps: 11,
            golden_iters: 14,
            k2_candidates: vec![-0.06, -0.02, 0.02, 0.06],
            k2_window: 0.05,
            k2_golden_iters: 8,
            k2_refine_window: 0.04,
            k2_refine_iters: 8,
            tangential_iters: 12,
            ..Default::default()
        }
    }

    fn cam_3100() -> ImageCamera {
        ImageCamera::centered(4032, 3024, 3100.0)
    }

    #[test]
    fn undistort_is_inverse_of_distort() {
        let cam = cam_3100();
        for &(k1, k2, p1, p2) in &[
            (0.0, 0.0, 0.0, 0.0),
            (-0.05, 0.0, 0.0, 0.0),
            (0.08, -0.02, 0.001, -0.001),
        ] {
            let d = RadialDistortion { k1, k2, p1, p2 };
            for &p in &[(2600.0, 800.0), (600.0, 2200.0), (2016.0, 1512.0)] {
                let pd = distort_px(p, &cam, &d);
                let pu = undistort_px(pd, &cam, &d, 30);
                assert!((pu.0 - p.0).abs() < 1e-6, "k1={k1} p={p:?} pu={pu:?}");
                assert!((pu.1 - p.1).abs() < 1e-6, "k1={k1} p={p:?} pu={pu:?}");
            }
        }
        // 零系数恒等（浮点乘法往返允许舍入误差）
        let p = (1234.5, 678.25);
        let q = undistort_px(p, &cam, &RadialDistortion::default(), 14);
        assert!((q.0 - p.0).abs() < 1e-12 && (q.1 - p.1).abs() < 1e-12);
    }

    #[test]
    fn selfcal_zero_distortion_is_noop() {
        let cam = cam_3100();
        let dets = scene_detections(&cam, &RadialDistortion::default());
        let res =
            self_calibrate_multitarget(&dets, &cam, &test_opts()).expect("selfcal should succeed");
        assert_eq!(res.model, SelfCalModel::K1Only);
        assert!(res.k1_estimate.abs() < 1e-4, "k1_hat={}", res.k1_estimate);
        assert!(res.coefficients.k2 == 0.0 && res.coefficients.p1 == 0.0);
        assert!(!res.mismatch_suspected);
        assert!(!res.hit_search_bound);
        assert!(res.rms_px < 1e-3, "rms={}", res.rms_px);
        // 参考纸 TL 位姿为 I、纸内原点在板坐标 (25,25)，plane_to_px 应与理想 H 一致
        assert_eq!(res.solution.reference_code, "TL");
        for &p in &[(1200.0, 600.0), (100.0, 100.0), (1500.0, 800.0)] {
            let want = proj(&scene_h(), (p.0 + 25.0, p.1 + 25.0));
            let got = res.solution.plane_to_px(p);
            assert!(
                (got.0 - want.0).abs() < 0.05 && (got.1 - want.1).abs() < 0.05,
                "px {p:?} got {got:?} want {want:?}"
            );
        }
    }

    #[test]
    fn selfcal_recovers_k1_and_removes_distortion() {
        let cam = cam_3100();
        let d = RadialDistortion {
            k1: -0.03,
            k2: 0.0,
            p1: 0.0,
            p2: 0.0,
        };
        let dets = scene_detections(&cam, &d);
        let res =
            self_calibrate_multitarget(&dets, &cam, &test_opts()).expect("selfcal should succeed");
        assert_eq!(res.model, SelfCalModel::K1Only, "model={:?}", res.model);
        assert!(
            (res.k1_estimate - (-0.03)).abs() < 3e-4,
            "k1_hat={}",
            res.k1_estimate
        );
        assert!(!res.mismatch_suspected);
        // 校正后单应恢复理想几何（去畸变坐标中；参考纸 TL 原点在板坐标 (25,25)）
        for &p in &[(1200.0, 600.0), (100.0, 100.0), (1500.0, 800.0)] {
            let want = proj(&scene_h(), (p.0 + 25.0, p.1 + 25.0));
            let got = res.solution.plane_to_px(p);
            let e = ((got.0 - want.0).powi(2) + (got.1 - want.1).powi(2)).sqrt();
            assert!(e < 0.05, "px {p:?} err={e}px");
        }
        // 与 k=0 基线相比残差显著下降
        assert!(
            res.rms_raw_px.unwrap() > 0.1,
            "raw rms={:?}",
            res.rms_raw_px
        );
        assert!(res.rms_px < 0.05, "corrected rms={}", res.rms_px);
    }

    #[test]
    fn selfcal_recovers_k2_radial_term() {
        let cam = cam_3100();
        let d = RadialDistortion {
            k1: 0.0,
            k2: 0.025,
            p1: 0.0,
            p2: 0.0,
        };
        let dets = scene_detections(&cam, &d);
        let res =
            self_calibrate_multitarget(&dets, &cam, &test_opts()).expect("selfcal should succeed");
        assert_eq!(res.model, SelfCalModel::RadialK1K2, "model={:?}", res.model);
        assert!(
            (res.coefficients.k2 - 0.025).abs() < 0.01,
            "k2_hat={}",
            res.coefficients.k2
        );
        assert!(
            !res.mismatch_suspected,
            "k2_gain={} rms={}",
            res.k2_gain_px, res.rms_px
        );
        assert!(res.rms_px < 0.05, "corrected rms={}", res.rms_px);
    }

    #[test]
    fn selfcal_recovers_symmetric_tangential_term() {
        let cam = cam_3100();
        let d = RadialDistortion {
            k1: 0.0,
            k2: 0.0,
            p1: 0.002,
            p2: 0.002,
        };
        let dets = scene_detections(&cam, &d);
        let res =
            self_calibrate_multitarget(&dets, &cam, &test_opts()).expect("selfcal should succeed");
        assert_eq!(res.model, SelfCalModel::FullBrown, "model={:?}", res.model);
        assert!(
            (res.coefficients.p1 - 0.002).abs() < 1e-3,
            "p_hat={}",
            res.coefficients.p1
        );
        assert_eq!(res.coefficients.p1, res.coefficients.p2);
        assert!(
            !res.mismatch_suspected,
            "p_gain={} rms={}",
            res.tangential_gain_px, res.rms_px
        );
        assert!(res.rms_px < 0.05, "corrected rms={}", res.rms_px);
    }

    #[test]
    fn k1_only_mismatch_is_flagged() {
        // 非对称切向畸变（p1=−p2）：k1-only（且切向 p1=p2 近似）无法建模 → RMS 偏高应告警
        let cam = cam_3100();
        let d = RadialDistortion {
            k1: 0.0,
            k2: 0.0,
            p1: 0.002,
            p2: -0.002,
        };
        let dets = scene_detections(&cam, &d);
        let mut opts = test_opts();
        opts.refine_k2 = false;
        opts.refine_tangential = false;
        opts.mismatch_rms_px = 0.05;
        let res = self_calibrate_multitarget(&dets, &cam, &opts).expect("selfcal should succeed");
        assert_eq!(res.model, SelfCalModel::K1Only);
        assert!(
            res.mismatch_suspected,
            "rms={} raw={:?}",
            res.rms_px, res.rms_raw_px
        );
    }

    #[test]
    fn k1_only_mismatch_gain_is_flagged_with_default_thresholds() {
        // 非对称切向畸变（p1=−p2）：k2 残差方向仍有小增益（0.005 px 级）但不足接受 → 默认阈值告警
        let cam = cam_3100();
        let d = RadialDistortion {
            k1: 0.0,
            k2: 0.0,
            p1: 0.002,
            p2: -0.002,
        };
        let dets = scene_detections(&cam, &d);
        let res =
            self_calibrate_multitarget(&dets, &cam, &test_opts()).expect("selfcal should succeed");
        assert_eq!(res.model, SelfCalModel::K1Only, "model={:?}", res.model);
        assert!(
            res.mismatch_suspected,
            "gain k2={} p={} rms={}",
            res.k2_gain_px, res.tangential_gain_px, res.rms_px
        );
    }

    #[test]
    fn noisy_real_photo_is_noise_limited_not_mismatch() {
        // 实拍角点噪声约 σ=0.8 px（单应 RMS ≈0.6 px）+ 轻度 k1 畸变：
        // 校正后 RMS 仍 >0.25 px，但相对噪声下限已无系统失配，应给 residual_warning 而非阻断 mm 结论
        let cam = cam_3100();
        let d = RadialDistortion {
            k1: -0.01,
            k2: 0.0,
            p1: 0.0,
            p2: 0.0,
        };
        let mut dets = scene_detections(&cam, &d);
        let mut seed = 0x2545F4914F6CDD1Du64;
        for det in &mut dets {
            for c in &mut det.corners_px {
                let mut next = || {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    ((seed as f64 / u64::MAX as f64) * 2.0 - 1.0) * 0.80
                };
                c.0 += next();
                c.1 += next();
            }
        }
        let nf = estimate_noise_floor_px(&dets, PaperFormat::A3).unwrap_or(0.0);
        assert!(nf > 0.45, "noise_floor={}", nf);
        let res = self_calibrate_multitarget(&dets, &cam, &SelfCalOptions::default())
            .expect("selfcal should succeed");
        assert!(
            !res.mismatch_suspected,
            "noise_floor={} rms={} reasons={:?}",
            nf, res.rms_px, res.mismatch_reasons
        );
        assert!(res.noise_floor_px.is_some());
        assert!(
            res.residual_warning || res.rms_px <= 0.25,
            "rms={}",
            res.rms_px
        );
    }

    #[test]
    fn single_sheet_is_rejected_for_selfcal() {
        let cam = cam_3100();
        let dets: Vec<MarkerDetection> = scene_detections(&cam, &RadialDistortion::default())
            .into_iter()
            .filter(|d| d.id < 4)
            .collect();
        let err = self_calibrate_multitarget(&dets, &cam, &test_opts()).unwrap_err();
        assert_eq!(err.code, codes::D08_PERSPECTIVE);
        assert!(err.retry_hint.contains("至少需要 4 张"));
        let opts = SelfCalOptions {
            min_sheets: 2,
            ..test_opts()
        };
        let err = self_calibrate_multitarget(&dets, &cam, &opts).unwrap_err();
        assert!(err.retry_hint.contains("至少需要 2 张"));
    }
}
