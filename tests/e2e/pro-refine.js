// 实验模块：整数坐标是像素中心，检测时只使用观测图像、纸型、角标 H 和版式尺寸。
globalThis.refineCrosses = function (rgba, w, h, H, points, r) {
  function project(x, y) {
    const z = H[2][0] * x + H[2][1] * y + H[2][2];
    return H.slice(0, 2).map((row) => (row[0] * x + row[1] * y + row[2]) / z);
  }
  function gray(x, y) {
    if (!(x >= 0 && y >= 0 && x < w - 1 && y < h - 1)) return NaN;
    const i = Math.floor(x),
      j = Math.floor(y),
      fx = x - i,
      fy = y - j,
      k = 4 * (i + j * w);
    const sample = (t) => rgba[t] * (1 - fx) + rgba[t + 4] * fx;
    return sample(k) * (1 - fy) + sample(k + 4 * w) * fy;
  }
  return points.map(([x, y]) => {
    const pred = project(x, y);
    function at(u, v) {
      return gray(...project(x + u * r, y + v * r));
    }
    function crossing(swap, t) {
      const read = (q) => (swap ? at(t, q) : at(q, t));
      const left = read(-0.65),
        right = read(0.65);
      const sign = t < 0 ? 1 : -1;
      if (!((right - left) * sign >= 100)) return null;
      const mid = (left + right) / 2;
      let lo = -0.45,
        hi = 0.45;
      if (!((read(lo) - mid) * sign < 0 && (read(hi) - mid) * sign > 0))
        return null;
      for (let i = 0; i < 15; i++) {
        const q = (lo + hi) / 2;
        if ((read(q) - mid) * sign < 0) lo = q;
        else hi = q;
      }
      const center = (lo + hi) / 2;
      let area = 0;
      const n = 80;
      for (let i = 0; i < n; i++) {
        const q = -0.65 + ((i + 0.5) * 1.3) / n;
        area += (read(q) - left) / (right - left);
      }
      return [center, 0.65 - (1.3 * area) / n];
    }
    function axis(swap, method) {
      const a = [];
      for (const t of [0.32, 0.42, 0.52, 0.62]) {
        const p = crossing(swap, t),
          q = crossing(swap, -t);
        if (p !== null && q !== null) a.push((p[method] + q[method]) / 2);
      }
      if (a.length < 3 || Math.max(...a) - Math.min(...a) > 0.1) return null;
      return a.reduce((s, v) => s + v, 0) / a.length;
    }
    function locate(method) {
      const u = axis(false, method),
        v = axis(true, method);
      return u === null || v === null ? null : project(x + u * r, y + v * r);
    }
    return { pred, refined: locate(0), integrated: locate(1) };
  });
};
