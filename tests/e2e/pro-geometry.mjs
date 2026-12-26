import assert from "node:assert/strict";
// 拟合与评分隔离：中心化后直接求解从观测像素到纸面毫米的八参数单应。
export function fit(rows) {
  assert(rows.length >= 4);
  const mean = [0, 1, 2, 3].map(
    (i) => rows.reduce((s, p) => s + p[i], 0) / rows.length,
  );
  const scale = [0, 2].map((i) =>
    Math.sqrt(
      rows.reduce(
        (s, p) => s + (p[i] - mean[i]) ** 2 + (p[i + 1] - mean[i + 1]) ** 2,
        0,
      ) / rows.length,
    ),
  );
  const mat = Array.from({ length: 8 }, () => Array(9).fill(0));
  for (const p of rows) {
    const [x, y, u, v] = p.map((n, i) => (n - mean[i]) / scale[i >> 1]);
    for (const row of [
      [u, v, 1, 0, 0, 0, -x * u, -x * v, x],
      [0, 0, 0, u, v, 1, -y * u, -y * v, y],
    ])
      for (let i = 0; i < 8; i++)
        for (let j = 0; j < 9; j++) mat[i][j] += row[i] * row[j];
  }
  for (let i = 0; i < 8; i++) {
    let k = i;
    for (let j = i + 1; j < 8; j++)
      if (Math.abs(mat[j][i]) > Math.abs(mat[k][i])) k = j;
    [mat[i], mat[k]] = [mat[k], mat[i]];
    const d = mat[i][i];
    assert(Math.abs(d) > 1e-10, "退化观测");
    for (let j = i; j < 9; j++) mat[i][j] /= d;
    for (let r = 0; r < 8; r++) {
      if (r === i) continue;
      const f = mat[r][i];
      for (let j = i; j < 9; j++) mat[r][j] -= f * mat[i][j];
    }
  }
  const a = mat.map((r) => r[8]);
  return (px, py) => {
    const x = (px - mean[2]) / scale[1],
      y = (py - mean[3]) / scale[1],
      d = 1 + a[6] * x + a[7] * y;
    assert(d > 0.01);
    return [0, 3].map(
      (i, k) => mean[k] + (scale[0] * (a[i] * x + a[i + 1] * y + a[i + 2])) / d,
    );
  };
}
export function inverse(H) {
  return (u, v) => {
    const [[a, b, c], [d, e, f], [g, h, i]] = H;
    const A = a - u * g,
      B = b - u * h,
      C = u * i - c,
      D = d - v * g,
      E = e - v * h,
      F = v * i - f;
    return [
      (C * E - B * F) / (A * E - B * D),
      (A * F - C * D) / (A * E - B * D),
    ];
  };
}
function score(fromPixel, truth, w, h, width) {
  const [a, b, c, d, e, f] = truth;
  const x = width / 2,
    y = width / 4;
  const p = [
    [-x, -y],
    [x, -y],
    [x, y],
    [-x, y],
    [-0.7 * x, 0.4 * y],
    [0.55 * x, -0.2 * y],
  ];
  const q = p.map(([x, y]) =>
    fromPixel(
      a * (x + w / 2) + c * (y + h / 2) + e - 0.5,
      b * (x + w / 2) + d * (y + h / 2) + f - 0.5,
    ),
  );
  function dist(t, i, j) {
    return Math.hypot(t[i][0] - t[j][0], t[i][1] - t[j][1]);
  }
  const error = Math.max(
    ...[
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 0],
      [0, 2],
      [1, 3],
      [4, 5],
    ].map(([i, j]) => Math.abs(dist(p, i, j) - dist(q, i, j))),
  );
  assert(Number.isFinite(error));
  return error;
}
export function evaluateGeometry(fmt, kind, frames, design) {
  const { w, h, points } = design;
  const {
    margin_mm: [mx, my],
    marker_side_mm: s,
  } = globalThis.PlateTargets.formats[fmt];
  assert.equal(frames.length, 144);
  const widths = [500, 1000, 2000, 2500, 4000];
  const table = widths.map(() => []);
  for (const frame of frames) {
    const { markers, shift, aux, H, truth } = frame;
    assert(Number.isInteger(shift));
    const corners = markers.flatMap(({ id, corners_px }) => {
      const x = [0, 3].includes(id) ? w - mx - s : mx,
        y = id < 2 ? h - my - s : my;
      return [
        [x, y],
        [x + s, y],
        [x + s, y + s],
        [x, y + s],
      ].map((p, i) => [...p, ...corners_px[(i + shift) % 4]]);
    });
    const extra = points.map((p, i) => [...p, ...aux[i]]);
    assert.equal(corners.length, 16);
    assert.equal(extra.length, 25);
    const methods = [
      inverse(H),
      fit(corners),
      fit(extra),
      fit([...corners, ...extra]),
    ];
    widths.forEach((width, i) =>
      table[i].push(methods.map((fn) => score(fn, truth, w, h, width))),
    );
  }
  for (const [i, rows] of table.entries()) {
    const stats = rows[0].map((_, j) => {
      const sorted = rows.map((row) => row[j]).sort((x, y) => x - y);
      return [sorted[Math.ceil(0.95 * rows.length) - 1], sorted.at(-1)].map(
        (n) => +n.toFixed(4),
      );
    });
    const better = rows.filter((row) => row[3] < row[1]).length;
    console.log(JSON.stringify({ fmt, kind, width: widths[i], stats, better }));
  }
}
// 已知无噪透视映射；远端点不在拟合集合中。
const exact = (x, y) => [
  x,
  y,
  (2 * x + 0.1 * y + 500) / (1 + 0.0001 * x),
  (-0.1 * x + 2 * y + 300) / (1 + 0.0001 * x),
];
const check = fit(
  [
    [0, 0],
    [200, 0],
    [0, 300],
    [200, 300],
    [76, 63],
  ].map((p) => exact(...p)),
);
const [x, y] = check(...exact(1700, -800).slice(2));
assert(Math.hypot(x - 1700, y + 800) < 1e-6);
