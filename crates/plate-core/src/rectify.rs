//! 隔离正射采样原型。按生产 TS 的像素中心、混合顺序与整数截断处理，不接入默认引擎。
use crate::{ImageCamera, RadialDistortion};
pub struct Grid {
    pub bounds: [f64; 4],
    pub step: f64,
    pub limit: usize,
    pub matrix: [[f64; 3]; 3],
}
pub struct Raster {
    pub width: usize,
    pub height: usize,
    pub origin: [f64; 2],
    pub step: f64,
    pub gray: Vec<u8>,
    pub valid: Vec<u8>,
    pub tint: Vec<i16>,
}
pub fn rectify(
    data: &[u8],
    width: usize,
    height: usize,
    grid: &Grid,
    lens: Option<(&ImageCamera, &RadialDistortion)>,
) -> Result<Raster, &'static str> {
    if width < 2
        || height < 2
        || width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(data.len())
    {
        return Err("invalid RGBA buffer");
    }
    let [x, y, right, bottom] = grid.bounds;
    let mut step = grid.step;
    let limit = grid.limit;
    if !(16..=4096).contains(&limit)
        || !step.is_finite()
        || step <= 0.
        || !grid
            .bounds
            .iter()
            .chain(grid.matrix.iter().flatten())
            .all(|v| v.is_finite())
        || right <= x
        || bottom <= y
    {
        return Err("invalid raster grid");
    }
    if let Some((c, d)) = lens
        && (c.validate().is_err()
            || c.width as usize != width
            || c.height as usize != height
            || ![d.k1, d.k2, d.p1, d.p2].iter().all(|v| v.is_finite()))
    {
        return Err("invalid camera");
    }
    let dims = |k: f64| [((right - x) / k).ceil(), ((bottom - y) / k).ceil()];
    let [w, h] = dims(step);
    if w.max(h) > limit as f64 {
        step *= (w / limit as f64).max(h / limit as f64)
    }
    if !step.is_finite() {
        return Err("invalid resolution");
    }
    let [w, h] = dims(step).map(|n| (n as usize).clamp(16, limit));
    let len = w * h;
    let mut out = Raster {
        width: w,
        height: h,
        origin: [x, y],
        step,
        gray: vec![255; len],
        valid: vec![0; len],
        tint: vec![0; len],
    };
    let [a, b, c] = grid.matrix;
    let stride = width * 4;
    for j in 0..h {
        let py = y + (j as f64 + 0.5) * step;
        for i in 0..w {
            let px = x + (i as f64 + 0.5) * step;
            let dot = |r: [f64; 3]| r[0] * px + r[1] * py + r[2];
            let z = dot(c);
            if z <= 1e-9 || !z.is_finite() {
                continue;
            }
            let (mut u, mut v) = (dot(a) / z, dot(b) / z);
            if let Some((cam, d)) = lens {
                let nx = (u - cam.cx) / cam.fx;
                let ny = (v - cam.cy) / cam.fy;
                let r = nx * nx + ny * ny;
                let rad = 1. + d.k1 * r + d.k2 * r * r;
                // 先合并切向分量，避免浮点结合次序变化造成边界翻转。
                let dx = 2. * d.p1 * nx * ny + d.p2 * (r + 2. * nx * nx);
                let dy = d.p1 * (r + 2. * ny * ny) + 2. * d.p2 * nx * ny;
                u = cam.fx * (nx * rad + dx) + cam.cx;
                v = cam.fy * (ny * rad + dy) + cam.cy;
            }
            if !(u >= 0. && u < (width - 1) as f64 && v >= 0. && v < (height - 1) as f64) {
                continue;
            }
            let (x0, y0) = (u as usize, v as usize);
            let fx = u - x0 as f64;
            let fy = v - y0 as f64;
            let index = y0 * stride + x0 * 4;
            let channel = |k: usize| {
                let p = index + k;
                data[p] as f64 * (1. - fx) * (1. - fy)
                    + data[p + 4] as f64 * fx * (1. - fy)
                    + data[p + stride] as f64 * (1. - fx) * fy
                    + data[p + stride + 4] as f64 * fx * fy
            };
            let [red, green, blue] = [0, 1, 2].map(channel);
            let n = j * w + i;
            out.valid[n] = 1;
            out.gray[n] = (0.299 * red + 0.587 * green + 0.114 * blue) as u8;
            out.tint[n] = (blue - red) as i16;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn grid() -> Grid {
        Grid {
            bounds: [-0.5, -0.5, 2., 2.],
            step: 1.,
            limit: 16,
            matrix: [[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]],
        }
    }
    #[test]
    fn border_and_signed_tint() {
        let mut data = [0u8; 16];
        data[0] = 255;
        let r = rectify(&data, 2, 2, &grid(), None).unwrap();
        assert_eq!((r.width, r.height), (16, 16));
        assert_eq!((r.gray[0], r.tint[0], r.valid[0]), (76, -255, 1));
        assert!(r.valid[1..].iter().all(|v| *v == 0));
        assert_eq!((r.gray[1], r.tint[1]), (255, 0));
    }
    #[test]
    fn reject_invalid_sizes_and_coefficients() {
        let mut g = grid();
        assert!(rectify(&[], usize::MAX, 2, &g, None).is_err());
        assert!(rectify(&[0; 15], 2, 2, &g, None).is_err());
        let c = ImageCamera::centered(2, 2, 10.);
        let d = RadialDistortion {
            k1: f64::NAN,
            ..Default::default()
        };
        assert!(rectify(&[0; 16], 2, 2, &g, Some((&c, &d))).is_err());
        g.limit = 4097;
        assert!(rectify(&[0; 16], 2, 2, &g, None).is_err());
        g.limit = 16;
        g.step = 0.;
        assert!(rectify(&[0; 16], 2, 2, &g, None).is_err());
    }
}
