// 固定同一纸面坐标系，对应点已知。逐帧反投影后取均值，不是联合平差。

import { camera, correct, frame, train, F } from "./perspective-model.mjs";
import { fit } from "./pro-geometry.mjs";
const { layout } = await import("./pro-layout.cjs");
const angles = [
  [0, -12],
  [20, 12],
  [10, -12],
  [30, 12],
  [0, 12],
  [20, -12],
  [10, 12],
  [30, -12],
];
const k1 = -0.12,
  k2 = 0.035,
  profile = train(k1, k2),
  ideal = { ...profile, fx: F, fy: F, k1, k2 };
function rng(seed) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return (value / 4294967296 - 0.5) * 0.1;
  };
}
function average(frames) {
  return frames[0].map((p, i) =>
    p.map((_, k) => frames.reduce((s, f) => s + f[i][k], 0) / frames.length),
  );
}
export function scenes(callback) {
  for (const fmt of ["A4", "A3"]) {
    const { points, w, h } = layout(fmt, "sparse");
    const corners = frame(fmt, (p) => p, 0, 0).rows.map(([x, y]) => [x, y]);
    const controls = [
      ...corners,
      ...points.map(([x, y]) => [x - w / 2, y - h / 2]),
    ];
    for (const width of [500, 1000, 2000, 2500, 4000]) {
      const x = width / 2,
        y = width === 500 ? 225 : width / 4,
        z = Math.max(width * 1.18, 3.4 * y);
      const board = [
        [-x, -y],
        [x, -y],
        [x, y],
        [-x, y],
        [-0.7 * x, 0.97 * y],
        [0.55 * x, 0.95 * y],
      ];
      const views = angles.map(([a, b]) =>
        camera(k1, k2, (a * Math.PI) / 180, (b * Math.PI) / 180, z, 0, 0),
      );
      function recover(project, scale, n, noise, c) {
        const convert = (p) => {
          const [u, v] = project(p);
          return correct([u + noise(), v + noise()], c);
        };
        const rows = controls.map(([x, y]) => [
          x,
          y,
          ...convert([x * scale, y * scale]),
        ]);
        const recoverPoint = fit(rows.slice(0, n));
        return board.map((p) => recoverPoint(...convert(p)));
      }

      callback({ fmt, width, board, views, recover });
    }
  }
}
export { average, rng, profile, ideal };
