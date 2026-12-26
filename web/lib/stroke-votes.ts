// 候选角由 atan2 产生，范围 [-90,90]。直线方向以 180° 为周期。
export type RidgePoint = [number, number, number]
export function directionBins(points: RidgePoint[]) {
  const bins = Array.from({ length: 180 }, (): RidgePoint[] => [])
  for (const point of points) bins[(Math.floor(point[2]) + 180) % 180].push(point)
  return bins
}
// 向下取整最多偏移 1°，两端各留余量。仍由原始浮点角度严格判断，不量化投票。
export function voteDirection(
  bins: RidgePoint[][],
  i: number,
  c: number,
  s: number,
  diag: number,
  hist: Uint16Array,
) {
  for (let offset = -31; offset <= 31; offset++) {
    const bucket = bins[(i + offset + 180) % 180]
    for (let p = 0; p < bucket.length; p++) {
      const point = bucket[p],
        o = point[2]
      if (Math.abs(((i - o + 270) % 180) - 90) < 30) hist[Math.round(c * point[0] + s * point[1]) + diag]++
    }
  }
}

// 圆整后有效坐标为 [3, size-4]，用更宽的 [2, size-3] 保守包围。
// 近似平行的轴不裁剪，仍由原始像素判断兜底；不改变步号 t。
export function peakRange(
  w: number,
  h: number,
  diag: number,
  c: number,
  s: number,
  d: number,
): [number, number] {
  let lo = -diag,
    hi = diag
  if (Math.abs(s) > 1e-9) {
    const a = (d * c - 2) / s,
      b = (d * c - (w - 3)) / s
    lo = Math.max(lo, Math.min(a, b))
    hi = Math.min(hi, Math.max(a, b))
  }
  if (Math.abs(c) > 1e-9) {
    const a = (2 - d * s) / c,
      b = (h - 3 - d * s) / c
    lo = Math.max(lo, Math.min(a, b))
    hi = Math.min(hi, Math.max(a, b))
  }
  return [Math.floor(lo), Math.ceil(hi)]
}
