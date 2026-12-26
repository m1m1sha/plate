import assert from "node:assert/strict";
import { scenes, average, rng, profile } from "./view-scenes.mjs";
import { worst, summary } from "./perspective-model.mjs";
const median = (a) => {
  const b = [...a].sort((x, y) => x - y);
  return (b[Math.floor((b.length - 1) / 2)] + b[Math.floor(b.length / 2)]) / 2;
};
const center = (fs) =>
  fs[0].map((p, i) => p.map((_, k) => median(fs.map((f) => f[i][k]))));
const distance = (a, b) =>
  Math.max(...a.map(([x, y], i) => Math.hypot(x - b[i][0], y - b[i][1])));
// 仅使用观测。完全相同的坐标不重复加权，不以此推断近似重复照片。
function robust(frames) {
  const fs = [...new Map(frames.map((f) => [JSON.stringify(f), f])).values()];
  const mid = center(fs);
  const residual = fs.map((f) => distance(f, mid));
  const scale = Math.max(0.01, median(residual));
  const weights = residual.map((r) =>
    r >= 3 * scale ? 0 : (1 - (r / (3 * scale)) ** 2) ** 2,
  );
  const sum = weights.reduce((a, b) => a + b, 0);
  const points = mid.map((p, i) =>
    p.map((_, k) => fs.reduce((a, f, j) => a + f[i][k] * weights[j], 0) / sum),
  );
  const kept = weights.filter((w) => w > 0).length;
  return {
    points,
    kept,
    consistent:
      kept >= 3 &&
      kept > fs.length / 2 &&
      fs.every((f, i) => !weights[i] || worst(points, f) <= 0.5),
  };
}
const groups = new Map();
scenes(({ fmt, width, views, board, recover }) => {
  for (const n of [16, 41])
    for (let rep = 0; rep < 64; rep++) {
      function generate(scale, noisy) {
        return views.map((_, i) => {
          const next = rng(
            1173 +
              Math.imul(rep + 1, 2654435761) +
              Math.imul(i + 1, 2246822519),
          );
          return recover(
            views[(rep + i) % 8],
            scale,
            n,
            () => next() * (noisy && i === 1 ? 15 : 1),
            profile,
          );
        });
      }
      const clean = generate(1, false),
        print = generate(0.9995, false),
        bad = generate(1, true),
        swap = structuredClone(clean);
      [swap[1][4], swap[1][5]] = [swap[1][5], swap[1][4]];
      const copies = [...clean.slice(0, 5), bad[1], bad[1], bad[1]];
      for (const [mode, frames] of Object.entries({
        clean,
        print,
        bad,
        swap,
        copies,
        repeat: Array(8).fill(clean[0]),
      })) {
        for (const k of [3, 5, 8]) {
          if (mode === "copies" && k !== 8) continue;
          const sub = frames.slice(0, k),
            r = robust(sub);
          if (mode === "repeat") assert(!r.consistent && r.kept === 1);
          if (mode === "copies")
            assert.deepEqual(r, robust(frames.slice(0, 6)));
          const errors = [average(sub), center(sub), r.points].map((p) =>
            worst(board, p),
          );
          const id = [fmt, width, n, mode, k].join(",");
          if (!groups.has(id)) groups.set(id, []);
          groups.get(id).push({ errors, ok: r.consistent });
        }
      }
    }
});
assert.equal(groups.size, 320);
for (const [id, values] of groups) {
  assert.equal(values.length, 64);
  const stats = [0, 1, 2].map(
    (i) => summary(values.map((v) => v.errors[i]))[0],
  );
  const accepted = values.filter((v) => v.ok);
  console.log(
    [
      id,
      ...stats,
      accepted.length,
      accepted.filter((v) => v.errors[2] > 0.5).length,
      values.filter((v) => !v.ok && v.errors[2] <= 0.5).length,
    ].join(","),
  );
}
