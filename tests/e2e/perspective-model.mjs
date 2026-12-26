import assert from "node:assert/strict";
import { calibrateCamera } from "../../web/lib/camera.ts";
import "../../web/lib/target-generator.ts";
const W = 3200,
  H = 2400,
  F = 2600;
function camera(k1, k2, a, b, z, tx, ty) {
  const ca = Math.cos(a),
    sa = Math.sin(a),
    cb = Math.cos(b),
    sb = Math.sin(b);
  return ([x, y]) => {
    const depth = z - x * sb + y * cb * sa;
    assert(depth > 0);
    const u = (x * cb + y * sb * sa + tx) / depth,
      v = (y * ca + ty) / depth,
      r = u * u + v * v,
      g = F * (1 + r * (k1 + k2 * r));
    const px = W / 2 + g * u,
      py = H / 2 + g * v;
    assert(px >= 1 && px < W - 1 && py >= 1 && py < H - 1, `出界 ${px},${py}`);
    return [px, py];
  };
}
function correct([u, v], p) {
  const dx = (u - p.cx) / p.fx,
    dy = (v - p.cy) / p.fy;
  let k = 1;
  for (let i = 0; i < 18; i++) {
    const r = (dx * dx + dy * dy) / (k * k);
    k = 1 + r * (p.k1 + r * p.k2);
  }
  return [p.cx + (u - p.cx) / k, p.cy + (v - p.cy) / k];
}
function frame(fmt, project, noise, seed) {
  const {
    page_w_mm: w,
    page_h_mm: h,
    margin_mm: [mx, my],
    marker_side_mm: s,
  } = PlateTargets.formats[fmt];
  const rows = [];
  const markers = Array.from({ length: 4 }, (_, id) => {
    const x = [0, 3].includes(id) ? w - mx - s : mx,
      y = id < 2 ? h - my - s : my;
    const corners_px = [
      [x, y],
      [x + s, y],
      [x + s, y + s],
      [x, y + s],
    ].map(([x, y], j) => {
      const p = perturb(
        project([x - w / 2, y - h / 2]),
        seed + 4 * id + j,
        noise,
      );
      rows.push([x - w / 2, y - h / 2, ...p]);
      return p;
    });
    return { id, corners_px };
  });
  return { obs: { width: W, height: H, format: fmt, markers, shift: 0 }, rows };
}
function perturb([u, v], i, k) {
  return [u + k * Math.sin(i * 2.18), v + k * Math.cos(i * 1.93)];
}
function train(k1, k2) {
  const views = Array.from(
    { length: 16 },
    (_, i) =>
      frame(
        "A4",
        camera(
          k1,
          k2,
          0.42 * Math.cos(i * 2.32),
          0.4 * Math.sin(i * 1.49),
          540 + 23 * (i % 5),
          147 * Math.sin(i * 1.9),
          68 * Math.sin(i * 0.85),
        ),
        0.04,
        16 * i,
      ).obs,
  );
  return calibrateCamera(views);
}
function worst(board, est) {
  const dist = (p, i, j) => Math.hypot(p[i][0] - p[j][0], p[i][1] - p[j][1]);
  const errors = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 0],
    [0, 2],
    [1, 3],
    [4, 5],
  ].map(([i, j]) => Math.abs(dist(est, i, j) - dist(board, i, j)));
  assert(errors.every(Number.isFinite));
  return Math.max(...errors);
}
function summary(a) {
  const sorted = a.slice().sort((x, y) => x - y);
  return [
    +sorted[Math.ceil(0.95 * a.length) - 1].toFixed(4),
    +sorted.at(-1).toFixed(4),
    a.filter((x) => x <= 0.5).length,
  ];
}

export { camera, correct, frame, train, worst, summary, F, perturb };
