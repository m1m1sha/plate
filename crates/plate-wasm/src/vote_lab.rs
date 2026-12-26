//! 投票试验：JS 传入同一角度表，避免不同平台三角函数实现差异。
fn js_round(x: f64) -> i32 {
    let lower = x.floor();
    (lower as i32) + i32::from(x - lower >= 0.5)
}
fn vote_rows(
    points: &[f64],
    trig: &[f64],
    diag: usize,
    mut consume: impl FnMut(usize, &[u16]),
) -> Result<(), &'static str> {
    if !(1..=8192).contains(&diag)
        || points.len() > 300000
        || !points.len().is_multiple_of(3)
        || trig.len() != 360
        || trig.iter().any(|v| !(-1.0..=1.0).contains(v))
    {
        return Err("invalid shape");
    }
    let mut bins: Vec<Vec<[f64; 3]>> = vec![Vec::new(); 180];
    for &[x, y, o] in points.as_chunks::<3>().0 {
        if !(-90.0..=90.0).contains(&o)
            || !(0.0..=diag as f64).contains(&x)
            || !(0.0..=diag as f64).contains(&y)
        {
            return Err("invalid point");
        }
        bins[(o.floor() as i32 + 180) as usize % 180].push([x, y, o]);
    }
    let width = 2 * diag + 2;
    let mut row = vec![0u16; width];
    for i in 0..180 {
        row.fill(0);
        let (c, s) = (trig[i * 2], trig[i * 2 + 1]);
        for offset in 149..=211 {
            for &[x, y, o] in &bins[(i + offset) % 180] {
                let a = i as f64 - o + 270.;
                let delta = a - (a / 180.).floor() * 180. - 90.;
                if delta.abs() < 30. {
                    let slot = js_round(c * x + s * y) + diag as i32;
                    let v = row
                        .get_mut(slot as usize)
                        .ok_or("projection outside histogram")?;
                    *v = v.wrapping_add(1);
                }
            }
        }
        consume(i, &row);
    }
    Ok(())
}
#[cfg(any(test, feature = "rectify-lab"))]
fn vote(points: &[f64], trig: &[f64], diag: usize) -> Result<Vec<u16>, &'static str> {
    let mut out = Vec::new();
    vote_rows(points, trig, diag, |i, row| {
        if i == 0 {
            out.reserve_exact(180 * row.len());
        }
        out.extend_from_slice(row);
    })?;
    Ok(out)
}
// 最差项居顶：低票优先淘汰；票数相同则淘汰后出现的方向和投影格。
use std::{cmp::Reverse, collections::BinaryHeap};
type Peak = (Reverse<u16>, u16, u16);
fn keep(row: &[u16], angle: usize, threshold: f64, heap: &mut BinaryHeap<Peak>) {
    for j in 1..row.len() - 1 {
        let n = row[j];
        if (n as f64) < threshold || n < row[j - 1] || n <= row[j + 1] {
            continue;
        }
        let p = (Reverse(n), angle as u16, j as u16);
        if heap.len() < 1600 {
            heap.push(p)
        } else if p < *heap.peek().unwrap() {
            *heap.peek_mut().unwrap() = p
        }
    }
}
fn peaks(points: &[f64], trig: &[f64], diag: usize, min: f64) -> Result<Vec<u16>, &'static str> {
    if !min.is_finite() || min <= 0. {
        return Err("invalid peak threshold");
    }
    let mut heap = BinaryHeap::with_capacity(1600);
    vote_rows(points, trig, diag, |i, row| {
        keep(row, i, min * 0.48, &mut heap)
    })?;
    Ok(heap
        .into_sorted_vec()
        .into_iter()
        .flat_map(|(Reverse(n), i, j)| [i, j, n])
        .collect())
}
#[cfg(all(feature = "peaks-lab", target_arch = "wasm32"))]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn peaks_lab(
    points: &[f64],
    trig: &[f64],
    diag: usize,
    min: f64,
) -> Result<Vec<u16>, wasm_bindgen::JsValue> {
    peaks(points, trig, diag, min).map_err(wasm_bindgen::JsValue::from_str)
}
#[cfg(all(feature = "rectify-lab", target_arch = "wasm32"))]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn vote_lab(
    points: &[f64],
    trig: &[f64],
    diag: usize,
) -> Result<Vec<u16>, wasm_bindgen::JsValue> {
    vote(points, trig, diag).map_err(wasm_bindgen::JsValue::from_str)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn peak_order() {
        let mut h = BinaryHeap::new();
        keep(&[0, 11, 11, 0, 10, 0, 12, 0], 8, 11., &mut h);
        assert_eq!(
            h.into_sorted_vec(),
            vec![(Reverse(12), 8, 6), (Reverse(11), 8, 2)]
        );
        assert!(peaks(&[], &[0.; 360], 10, 0.).is_err());
    }
    #[test]
    fn cutoff() {
        let mut h = BinaryHeap::new();
        let row: Vec<u16> = (0..41).map(|j| j % 2).collect();
        for i in 0..180 {
            keep(&row, i, 1., &mut h)
        }
        keep(&[0, 9, 0], 179, 1., &mut h);
        let v = h.into_sorted_vec();
        assert_eq!(v.len(), 1600);
        assert_eq!(v[0], (Reverse(9), 179, 1));
        assert_eq!(v[1599], (Reverse(1), 79, 37));
    }
    #[test]
    fn ties() {
        for (x, k) in [
            (-1.5, -1),
            (-0.5, 0),
            (0.5, 1),
            (0.49999999999999994, 0),
            (-0.5000000000000001, -1),
        ] {
            assert_eq!(js_round(x), k)
        }
    }
    #[test]
    fn guards() {
        let trig = [0.; 360];
        assert!(vote(&[], &trig, 8193).is_err());
        assert!(vote(&[0.; 2], &trig, 10).is_err());
        assert!(vote(&[1., 2., f64::NAN], &trig, 3).is_err());
        assert!(vote(&[], &trig, 10).unwrap().iter().all(|&v| v == 0))
    }
    #[test]
    fn wraps_and_strict_threshold() {
        let p = [1., 0., 0.].repeat(65537);
        let out = vote(&p, &[0.; 360], 2).unwrap();
        assert_eq!(out[2], 1);
        assert_eq!(out[30 * 6 + 2], 0);
        assert_eq!(out[179 * 6 + 2], 1)
    }
}
