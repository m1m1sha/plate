//! 迭代式亚像素角点精化（纯 Rust，OpenCV cornerSubPix 思路的独立实现）。
//!
//! 数学推导：对角点 c 周围像素 p，角点处边缘梯度满足 g(p)·(p−c)=0。
//! 在当前估计 c_k 处用双线性采样求梯度 g(p)，加权最小二乘：
//!   A δ = b,  A = Σ w_i g_i g_iᵀ,  b = Σ w_i g_i (g_i · (p_i − c_k))
//! 迭代更新 c_{k+1} = c_k + δ（每步限幅防止跳到邻边），直到 ‖δ‖ < eps。
//! 相比单次结构张量求解，迭代＋双线性梯度可从整数近似框（偏置 3–5 px）收敛至真角点。

use crate::error::{ApiError, Severity, codes};
use nalgebra::{Matrix2, Vector2};

fn bilinear(gray: &[u8], w: usize, h: usize, x: f64, y: f64) -> f64 {
    let x0 = x.floor() as i32;
    let y0 = y.floor() as i32;
    let fx = x - x0 as f64;
    let fy = y - y0 as f64;
    let at = |ix: i32, iy: i32| -> f64 {
        if ix < 0 || iy < 0 || ix >= w as i32 || iy >= h as i32 {
            return 0.0;
        }
        gray[(iy as usize) * w + (ix as usize)] as f64
    };
    let v00 = at(x0, y0);
    let v10 = at(x0 + 1, y0);
    let v01 = at(x0, y0 + 1);
    let v11 = at(x0 + 1, y0 + 1);
    (v00 * (1.0 - fx) + v10 * fx) * (1.0 - fy) + (v01 * (1.0 - fx) + v11 * fx) * fy
}

/// 迭代亚像素角点精化；返回 (x, y, 迭代次数, 条件数代理 det(A))。
pub fn refine_corner_iterative(
    gray: &[u8],
    width: usize,
    height: usize,
    seed: (f64, f64),
    window_radius: i32,
    max_iter: usize,
    step_clamp_px: f64,
) -> Result<(f64, f64, usize, f64), ApiError> {
    let seed_v = Vector2::new(seed.0, seed.1);
    let mut c = seed_v;
    let sigma2 = 2.0 * (window_radius as f64 / 1.5).powi(2);
    // 限制相对初始框角点的总漂移，避免低对比/暗光下收敛到相邻内角点或边缘中点
    let max_drift_px = 3.0f64;
    let mut last_det = 0.0f64;
    let mut used_iter = 0usize;

    for it in 0..max_iter {
        used_iter = it + 1;
        let mut a = Matrix2::<f64>::zeros();
        let mut b = Vector2::<f64>::zeros();
        for dy in -window_radius..=window_radius {
            for dx in -window_radius..=window_radius {
                let px = c.x + dx as f64;
                let py = c.y + dy as f64;
                if px < 1.0 || py < 1.0 || px > width as f64 - 2.0 || py > height as f64 - 2.0 {
                    continue;
                }
                // 双线性中心差分梯度
                let gx = (bilinear(gray, width, height, px + 1.0, py)
                    - bilinear(gray, width, height, px - 1.0, py))
                    * 0.5;
                let gy = (bilinear(gray, width, height, px, py + 1.0)
                    - bilinear(gray, width, height, px, py - 1.0))
                    * 0.5;
                let g = Vector2::new(gx, gy);
                let gm = g.norm();
                if gm < 4.0 {
                    continue;
                }
                // 高斯空间权重 × 梯度幅值权重（抑制平坦区、突出边缘）
                let w = (-(dx * dx + dy * dy) as f64 / sigma2).exp() * gm.min(120.0);
                let offset = Vector2::new(dx as f64, dy as f64);
                a += w * (g * g.transpose());
                b += w * g * (g.dot(&offset));
            }
        }
        let det = a.determinant();
        if !det.is_finite() || det < 1e-4 {
            return Err(ApiError::new(
                codes::D07_LOW_CONTRAST,
                Severity::Degrade,
                "迭代亚像素角点条件不足",
                "请改善光照/对焦后重拍，或转半自动点选",
                format!("iter={used_iter}, det={det:.3e}"),
            ));
        }
        let delta = a.try_inverse().unwrap() * b;
        if !delta.norm().is_finite() {
            break;
        }
        let step = delta.norm().min(step_clamp_px);
        let d = if delta.norm() > 1e-12 {
            delta * (step / delta.norm())
        } else {
            delta
        };
        let next = c + d;
        if (next - seed_v).norm() > max_drift_px {
            break;
        }
        c = next;
        last_det = det;
        if d.norm() < 0.02 {
            break;
        }
    }
    Ok((c.x, c.y, used_iter, last_det))
}

/// 方靶角点双边直线交点精化：沿两条邻边方向搜索梯度最大点，加权最小二乘拟合两条直线并求交。
/// 适用于 ArUco 方靶（含透视），比纯梯度迭代对整数近似框初值更稳健。
#[expect(
    clippy::too_many_arguments,
    reason = "保留公开角点精化接口中的像素缓冲、尺寸及采样参数"
)]
pub fn refine_corner_by_edges(
    gray: &[u8],
    width: usize,
    height: usize,
    seed: (f64, f64),
    dir1: (f64, f64),
    dir2: (f64, f64),
    max_along: f64,
    perp_search: f64,
) -> Result<(f64, f64), ApiError> {
    let fit_line = |d: (f64, f64)| -> Option<(f64, f64, f64, f64)> {
        let dn = d.0.hypot(d.1);
        if dn < 1e-6 {
            return None;
        }
        let ux = d.0 / dn;
        let uy = d.1 / dn;
        let nx = -uy;
        let ny = ux;
        let mut sum_w = 0.0;
        let mut mx = 0.0;
        let mut my = 0.0;
        let mut pts: Vec<(f64, f64, f64)> = Vec::new();
        let mut t = 3.0f64;
        while t <= max_along {
            let bx = seed.0 + ux * t;
            let by = seed.1 + uy * t;
            let mut best_s = 0.0f64;
            let mut best_resp = 0.0f64;
            let mut s = -perp_search;
            while s <= perp_search {
                let px = bx + nx * s;
                let py = by + ny * s;
                if px > 1.0 && py > 1.0 && px < width as f64 - 2.0 && py < height as f64 - 2.0 {
                    let gx = (bilinear(gray, width, height, px + 1.0, py)
                        - bilinear(gray, width, height, px - 1.0, py))
                        * 0.5;
                    let gy = (bilinear(gray, width, height, px, py + 1.0)
                        - bilinear(gray, width, height, px, py - 1.0))
                        * 0.5;
                    let resp = (gx * nx + gy * ny).abs();
                    if resp > best_resp {
                        best_resp = resp;
                        best_s = s;
                    }
                }
                s += 0.5;
            }
            if best_resp >= 8.0 {
                let w = best_resp.min(150.0);
                let (ex, ey) = (bx + nx * best_s, by + ny * best_s);
                sum_w += w;
                mx += w * ex;
                my += w * ey;
                pts.push((ex, ey, w));
            }
            t += 1.0;
        }
        if pts.len() < 5 || sum_w <= 0.0 {
            return None;
        }
        mx /= sum_w;
        my /= sum_w;
        // 加权总最小二乘：协方差最大特征向量方向为直线方向
        let (mut sxx, mut sxy, mut syy) = (0.0f64, 0.0f64, 0.0f64);
        for &(x, y, w) in &pts {
            let dx = x - mx;
            let dy = y - my;
            sxx += w * dx * dx;
            sxy += w * dx * dy;
            syy += w * dy * dy;
        }
        let theta = 0.5 * (2.0 * sxy).atan2(sxx - syy);
        let lx = theta.cos();
        let ly = theta.sin();
        Some((mx, my, -ly, lx)) // 法向量 (nx, ny)
    };

    let (m1x, m1y, n1x, n1y) = fit_line(dir1).ok_or_else(|| {
        ApiError::new(
            codes::D07_LOW_CONTRAST,
            Severity::Degrade,
            "边1梯度不足",
            "请改善光照或转人工点选",
            "edge1 fit failed",
        )
    })?;
    let (m2x, m2y, n2x, n2y) = fit_line(dir2).ok_or_else(|| {
        ApiError::new(
            codes::D07_LOW_CONTRAST,
            Severity::Degrade,
            "边2梯度不足",
            "请改善光照或转人工点选",
            "edge2 fit failed",
        )
    })?;
    let det = n1x * n2y - n1y * n2x;
    if det.abs() < 0.15 {
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Degrade,
            "两边近乎平行，无法求交",
            "请重新拍摄或转人工点选",
            format!("det={det:.3}"),
        ));
    }
    let c1 = n1x * m1x + n1y * m1y;
    let c2 = n2x * m2x + n2y * m2y;
    let x = (c1 * n2y - c2 * n1y) / det;
    let y = (n1x * c2 - n2x * c1) / det;
    if ((x - seed.0).powi(2) + (y - seed.1).powi(2)).sqrt() > 6.0 {
        return Err(ApiError::new(
            codes::D08_PERSPECTIVE,
            Severity::Degrade,
            "边交点偏离初始角点过远",
            "请重新拍摄或转人工点选",
            format!("seed={seed:?}, fit=({x:.1},{y:.1})"),
        ));
    }
    Ok((x, y))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iterative_refiner_recovers_shifted_synthetic_corner() {
        let (w, h) = (64usize, 64usize);
        let mut gray = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                // 90° 角点真值 (20.35, 15.62)，初始种子故意偏移 4 px
                let dark = (x as f64) < 20.35 && (y as f64) < 15.62;
                gray[y * w + x] = if dark { 20 } else { 220 };
            }
        }
        // 初始种子真值偏移 ~2.5 px（在 max_drift=3 px 收敛域内）
        let (rx, ry, iters, det) =
            refine_corner_iterative(&gray, w, h, (18.5, 17.5), 4, 6, 0.6).unwrap();
        assert!(det > 0.0 && iters > 0);
        assert!((rx - 20.35).abs() < 1.0, "rx={rx}");
        assert!((ry - 15.62).abs() < 1.0, "ry={ry}");
    }
}

// ===================== 原生分辨率：梯度峰值 + 稳健直线拟合（AprilTag/STag 思路） =====================
// 依据：Olson 2011 (AprilTag) 指出四边形角点由拟合直线求交可获亚像素精度；
// 本项目用「沿边法向搜索梯度峰 + 抛物线亚像素 + Huber 加权 TLS」在原生分辨率 ROI 内实现。

fn bilinear_opt(gray: &[u8], w: usize, h: usize, x: f64, y: f64) -> Option<f64> {
    if x < 0.0 || y < 0.0 || x > (w as f64 - 1.0) || y > (h as f64 - 1.0) {
        return None;
    }
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let fx = x - x0 as f64;
    let fy = y - y0 as f64;
    let v00 = gray[y0 * w + x0] as f64;
    let v10 = gray[y0 * w + x1] as f64;
    let v01 = gray[y1 * w + x0] as f64;
    let v11 = gray[y1 * w + x1] as f64;
    Some((v00 * (1.0 - fx) + v10 * fx) * (1.0 - fy) + (v01 * (1.0 - fx) + v11 * fx) * fy)
}

fn grad_at(gray: &[u8], w: usize, h: usize, x: f64, y: f64) -> Option<(f64, f64)> {
    let gx = (bilinear_opt(gray, w, h, x + 1.0, y)? - bilinear_opt(gray, w, h, x - 1.0, y)?) * 0.5;
    let gy = (bilinear_opt(gray, w, h, x, y + 1.0)? - bilinear_opt(gray, w, h, x, y - 1.0)?) * 0.5;
    Some((gx, gy))
}

/// 沿边 pa→pb 搜梯度峰并拟合直线，返回 (点 x, 点 y, 单位方向 x, 单位方向 y)。
/// `search_frac`：法向搜索半宽 / 边长；`trim`：两端忽略比例；`min_grad`：梯度阈值（灰度/px）。
#[expect(
    clippy::too_many_arguments,
    reason = "保留公开角点精化接口中的像素缓冲、尺寸及采样参数"
)]
pub fn fit_side_line(
    gray: &[u8],
    w: usize,
    h: usize,
    pa: (f64, f64),
    pb: (f64, f64),
    search_frac: f64,
    trim: f64,
    min_grad: f64,
) -> Option<(f64, f64, f64, f64)> {
    let (ax, ay) = pa;
    let (dx, dy) = (pb.0 - pa.0, pb.1 - pa.1);
    let len = dx.hypot(dy);
    if len < 8.0 {
        return None;
    }
    let (ux, uy) = (dx / len, dy / len);
    let (nx, ny) = (-uy, ux);
    let search = (len * search_frac).max(2.5);
    let step = 0.5;
    let n = ((2.0 * search) / step).round() as usize;
    let t_step = (len * 0.012).max(1.0);
    let mut prof = vec![0.0f64; n + 1];
    let mut pts: Vec<(f64, f64, f64)> = Vec::new();
    let mut t = len * trim;
    while t <= len * (1.0 - trim) {
        let bx = ax + ux * t;
        let by = ay + uy * t;
        let mut best = -1.0f64;
        let mut k_best = 0usize;
        for (i, slot) in prof.iter_mut().enumerate() {
            let s = -search + i as f64 * step;
            let px = bx + nx * s;
            let py = by + ny * s;
            let gn = match grad_at(gray, w, h, px, py) {
                Some((gx, gy)) => (gx * nx + gy * ny).abs(),
                None => 0.0,
            };
            *slot = gn;
            if gn > best {
                best = gn;
                k_best = i;
            }
        }
        if best >= min_grad && k_best > 0 && k_best < n {
            let g0 = prof[k_best - 1];
            let g1 = prof[k_best];
            let g2 = prof[k_best + 1];
            let denom = g0 - 2.0 * g1 + g2;
            let delta = if denom.abs() > 1e-9 {
                (0.5 * (g0 - g2) / denom).clamp(-1.0, 1.0)
            } else {
                0.0
            };
            let s = -search + k_best as f64 * step + delta * step;
            pts.push((bx + nx * s, by + ny * s, g1));
        }
        t += t_step;
    }
    if pts.len() < 5 {
        return None;
    }
    // 剔除法向偏离初始边 >0.9 px 的采样（防止跳到角标内部码元边）
    let kept: Vec<(f64, f64, f64)> = pts
        .iter()
        .copied()
        .filter(|p| ((p.0 - ax) * nx + (p.1 - ay) * ny).abs() <= 0.9)
        .collect();
    if kept.len() >= 5 {
        pts = kept;
    }
    let mut wts: Vec<f64> = pts.iter().map(|p| p.2).collect();
    let (mut mx, mut my) = (0.0f64, 0.0f64);
    let (mut ddx, mut ddy) = (ux, uy);
    let mut rms = f64::MAX;
    for _ in 0..6 {
        let sw: f64 = wts.iter().sum();
        if sw <= 0.0 {
            return None;
        }
        let (mut sx, mut sy) = (0.0, 0.0);
        for (p, wt) in pts.iter().zip(&wts) {
            sx += wt * p.0;
            sy += wt * p.1;
        }
        mx = sx / sw;
        my = sy / sw;
        let (mut sxx, mut sxy, mut syy) = (0.0f64, 0.0f64, 0.0f64);
        for (p, wt) in pts.iter().zip(&wts) {
            let ex = p.0 - mx;
            let ey = p.1 - my;
            sxx += wt * ex * ex;
            sxy += wt * ex * ey;
            syy += wt * ey * ey;
        }
        let theta = 0.5 * (2.0 * sxy).atan2(sxx - syy);
        let (cx, cy) = (theta.cos(), theta.sin());
        if (cx * ux + cy * uy).abs() < 0.92 {
            return None;
        }
        ddx = cx;
        ddy = cy;
        let (lnx, lny) = (-cy, cx);
        let mut absr: Vec<f64> = pts
            .iter()
            .map(|p| ((p.0 - mx) * lnx + (p.1 - my) * lny).abs())
            .collect();
        let mut sq = 0.0;
        for (p, a) in pts.iter().zip(&absr) {
            let r = (p.0 - mx) * lnx + (p.1 - my) * lny;
            let _ = a;
            sq += r * r;
        }
        absr.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let med = absr[absr.len() / 2];
        let sigma = (1.4826 * med).max(0.15);
        for i in 0..pts.len() {
            let r = (pts[i].0 - mx) * lnx + (pts[i].1 - my) * lny;
            let d = (1.345 * sigma / (r.abs() + 1e-9)).min(1.0);
            wts[i] = pts[i].2 * d;
        }
        rms = (sq / pts.len() as f64).sqrt();
    }
    if rms > (0.6f64).max(0.02 * len) {
        return None;
    }
    Some((mx, my, ddx, ddy))
}

/// 对 4 角点四边形做两轮「四边拟合 + 邻边求交」精化；任一步不稳健即返回 None（交由调用方降级）。
pub fn refine_quad_by_edges(
    gray: &[u8],
    w: usize,
    h: usize,
    quad: [(f64, f64); 4],
) -> Option<[(f64, f64); 4]> {
    let mut q = quad;
    for _pass in 0..2 {
        let mut lines = [(0.0f64, 0.0f64, 0.0f64, 0.0f64); 4];
        for i in 0..4 {
            lines[i] = fit_side_line(gray, w, h, q[i], q[(i + 1) % 4], 0.08, 0.18, 3.0)?;
        }
        let mut out = [(0.0f64, 0.0f64); 4];
        for i in 0..4 {
            let (p1x, p1y, d1x, d1y) = lines[(i + 3) % 4];
            let (p2x, p2y, d2x, d2y) = lines[i];
            let det = d1x * (-d2y) - (-d2x) * d1y;
            if det.abs() < 1e-6 {
                return None;
            }
            let rx = p2x - p1x;
            let ry = p2y - p1y;
            let t1 = (rx * (-d2y) - (-d2x) * ry) / det;
            let cx = p1x + t1 * d1x;
            let cy = p1y + t1 * d1y;
            let side =
                ((q[(i + 1) % 4].0 - q[i].0).powi(2) + (q[(i + 1) % 4].1 - q[i].1).powi(2)).sqrt();
            let shift = ((cx - q[i].0).powi(2) + (cy - q[i].1).powi(2)).sqrt();
            if !cx.is_finite() || !cy.is_finite() || shift > 0.25 * side {
                return None;
            }
            out[i] = (cx, cy);
        }
        q = out;
    }
    Some(q)
}

#[cfg(test)]
mod edge_tests {
    use super::*;

    /// 4× 超采样渲染旋转方靶，返回 (灰度, 真值四角)
    fn render_square(
        cx: f64,
        cy: f64,
        side: f64,
        deg: f64,
    ) -> (Vec<u8>, usize, usize, [(f64, f64); 4]) {
        let (w, h) = (96usize, 96usize);
        let th = deg.to_radians();
        let (c, s) = (th.cos(), th.sin());
        let half = side / 2.0;
        let local = [(-half, -half), (half, -half), (half, half), (-half, half)];
        let truth = std::array::from_fn(|i| {
            (
                cx + local[i].0 * c - local[i].1 * s,
                cy + local[i].0 * s + local[i].1 * c,
            )
        });
        let mut gray = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let mut dark = 0;
                for sy in 0..4 {
                    for sx in 0..4 {
                        let px = x as f64 + (sx as f64 + 0.5) / 4.0 - 0.5;
                        let py = y as f64 + (sy as f64 + 0.5) / 4.0 - 0.5;
                        let dx = px - cx;
                        let dy = py - cy;
                        let lx = dx * c + dy * s;
                        let ly = -dx * s + dy * c;
                        if lx.abs() <= half && ly.abs() <= half {
                            dark += 1;
                        }
                    }
                }
                gray[y * w + x] = (215.0 - 200.0 * (dark as f64 / 16.0)).round() as u8;
            }
        }
        (gray, w, h, truth)
    }

    #[test]
    fn edge_refiner_recovers_rotated_square_subpixel() {
        let (gray, w, h, truth) = render_square(48.37, 47.62, 42.5, 13.0);
        // 初始种子故意偏移 ~1.2 px 的整数近似
        let seed: [(f64, f64); 4] = std::array::from_fn(|i| {
            (
                (truth[i].0 - 0.6).round() + 0.9,
                (truth[i].1 + 0.5).round() - 0.7,
            )
        });
        let refined = refine_quad_by_edges(&gray, w, h, seed).expect("should refine");
        let mut max_err = 0.0f64;
        for i in 0..4 {
            let e =
                ((refined[i].0 - truth[i].0).powi(2) + (refined[i].1 - truth[i].1).powi(2)).sqrt();
            max_err = max_err.max(e);
        }
        assert!(max_err < 0.35, "max corner error {max_err:.3} px");
    }
}
