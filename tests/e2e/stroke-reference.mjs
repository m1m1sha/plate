// 原生产全像素算法，保留为独立差分参照。
export function reference(r, poly, margin) {
  const { gray: g, skip, w, h } = r,
    pts = [],
    border = poly.map((p, i) => [p, poly[(i + 1) % poly.length]]);
  const xs = poly.map((p) => p[0]),
    ys = poly.map((p) => p[1]),
    x0 = Math.min(...xs),
    x1 = Math.max(...xs),
    y0 = Math.min(...ys),
    y1 = Math.max(...ys);
  const len = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function inside([x, y], poly) {
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [a, b] = poly[i],
        [c, d] = poly[j];
      if (b > y !== d > y && x < ((c - a) * (y - b)) / (d - b) + a) hit = !hit;
    }
    return hit;
  }
  function frame([a, b]) {
    const L = len(a, b),
      u = (b[0] - a[0]) / L,
      v = (b[1] - a[1]) / L;
    return {
      L,
      u,
      v,
      at: (t, d = 0) => [a[0] + u * t - v * d, a[1] + v * t + u * d],
    };
  }
  function distance(p, e) {
    const { L, u, v, at } = frame(e);
    return len(
      p,
      at(Math.max(0, Math.min(L, (p[0] - e[0][0]) * u + (p[1] - e[0][1]) * v))),
    );
  }
  const map = new Uint8Array(w * h);
  for (let y = Math.max(7, Math.floor(y0)); y < Math.min(h - 7, y1); y++) {
    for (let x = Math.max(7, Math.floor(x0)); x < Math.min(w - 7, x1); x++) {
      const k = y * w + x;
      if (skip[k] || !inside([x, y], poly)) continue;
      let score = 0;
      for (const d of [1, w, w + 1, w - 1])
        for (const a of [2, 4, 6]) {
          score = Math.max(score, Math.min(g[k - a * d], g[k + a * d]) - g[k]);
        }
      if (score < 10 || border.some((e) => distance([x, y], e) < margin))
        continue;
      const a = g[k + 2] + g[k - 2] - 2 * g[k],
        b = g[k + 2 * w] + g[k - 2 * w] - 2 * g[k],
        z =
          (g[k + 2 * w + 2] +
            g[k - 2 * w - 2] -
            g[k - 2 * w + 2] -
            g[k + 2 * w - 2]) /
          2;
      pts.push([x, y, (Math.atan2(z, a - b) * 90) / Math.PI]);
      map[k] = score;
    }
  }

  return { pts, map };
}
