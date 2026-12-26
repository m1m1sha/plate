// 仅角点级仿真。标定帧、测量观测、留出真值分别构建。
import assert from "node:assert/strict";
import { applyCamera } from "../../web/lib/camera.ts";
import { fit, inverse } from "./pro-geometry.mjs";
import "../../web/lib/target-generator.ts";
const { layout } = await import("./pro-layout.cjs");
import {
  camera,
  correct,
  frame,
  train,
  worst,
  summary,
  F,
  perturb,
} from "./perspective-model.mjs";
const modes = ["raw", "profile", "corrected16", "joint41", "oracle16"];
for (const [k1, k2] of [
  [0, 0],
  [-0.12, 0.035],
]) {
  const profile = train(k1, k2),
    oracle = { ...profile, fx: F, fy: F, k1, k2 };
  assert(profile.validationRms < 0.1);
  console.log(
    "camera",
    k1,
    profile.fx,
    profile.k1,
    profile.k2,
    profile.validationRms,
  );
  for (const fmt of ["A4", "A3"]) {
    const { points, w, h } = layout(fmt, "sparse");
    for (const width of [500, 1000, 2000, 2500, 4000]) {
      const x = width / 2,
        y = width === 500 ? 225 : width / 4;
      assert(2 * y > h && 2 * x > w);
      const board = [
        [-x, -y],
        [x, -y],
        [x, y],
        [-x, y],
        [-0.7 * x, 0.97 * y],
        [0.55 * x, 0.95 * y],
      ];
      const results = [];
      for (const pitch of [0, 10, 20, 30])
        for (const yaw of [-12, 12])
          for (let j = 0; j < 8; j++) {
            const z = Math.max(width * 1.18, 3.4 * y),
              a = (pitch * Math.PI) / 180,
              b = (yaw * Math.PI) / 180;
            const project = camera(k1, k2, a, b, z, 0, 0);
            for (let t = -1; t <= 1; t += 0.125) {
              project([t * x, y]);
              project([t * x, -y]);
              project([x, t * y]);
              project([-x, t * y]);
            }
            const seed = 1000 + 67 * j + pitch * 107 + yaw;
            const { obs, rows } = frame(fmt, project, 0.05, seed);
            const aux = points.map(([px, py], i) => {
              const p = [px - w / 2, py - h / 2];
              return [...p, ...perturb(project(p), seed + i + 16, 0.05)];
            });
            const rectify = (rows, c) =>
              rows.map(([u, v, x, y]) => [u, v, ...correct([x, y], c)]);
            const raw = fit(rows),
              prod = inverse(applyCamera(obs, profile).H),
              base = fit(rectify(rows, profile)),
              joint = fit(rectify([...rows, ...aux], profile)),
              ideal = fit(rectify(rows, oracle));
            const pixels = board.map(project);
            const metrics = [
              worst(
                board,
                pixels.map((p) => raw(...p)),
              ),
              ...[prod, base, joint, ideal].map((fn) =>
                worst(
                  board,
                  pixels.map((p) =>
                    fn(...correct(p, fn === ideal ? oracle : profile)),
                  ),
                ),
              ),
            ];
            if (!k1) assert(Math.abs(metrics[0] - metrics[4]) < 1e-6);
            if (!j) {
              const exact = frame(fmt, project, 0, seed);
              const fn = fit(rectify(exact.rows, oracle));
              assert(
                worst(
                  board,
                  pixels.map((p) => fn(...correct(p, oracle))),
                ) < 1e-5,
              );
            }
            results.push({ pitch, metrics });
          }
      assert.equal(results.length, 64);
      const stats = Object.fromEntries(
        modes.map((name, i) => [
          name,
          summary(results.map((r) => r.metrics[i])),
        ]),
      );
      const angles = [0, 10, 20, 30].map(
        (p) =>
          summary(
            results.filter((r) => r.pitch === p).map((r) => r.metrics[3]),
          )[1],
      );
      console.log(JSON.stringify({ fmt, width, k1, stats, angles }));
    }
  }
}
