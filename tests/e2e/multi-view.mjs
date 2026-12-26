import assert from "node:assert/strict";
import { worst, summary } from "./perspective-model.mjs";
import { scenes, average, rng, profile, ideal } from "./view-scenes.mjs";
const counts = [1, 3, 5, 8];
scenes(({ fmt, width, board, views, recover }) => {
  const bias = 0.9995;
  const expected =
    Math.hypot(2 * board[2][0], 2 * board[2][1]) * (1 / bias - 1);
  for (const n of [16, 41]) {
    const systematic = views.map((v) => recover(v, bias, n, () => 0, ideal));
    for (const count of counts)
      assert(
        Math.abs(worst(board, average(systematic.slice(0, count))) - expected) <
          1e-5,
      );
    for (const mode of ["independent", "print", "repeat", "fixed"]) {
      const all = counts.map(() => []);
      for (let rep = 0; rep < 64; rep++) {
        const frames = views.map((_, i) => {
          const j = mode === "repeat" ? 0 : i;
          return recover(
            views[(rep + (mode === "fixed" ? 0 : j)) % 8],
            mode === "print" ? bias : 1,
            n,
            rng(
              98621 +
                Math.imul(rep + 1, 2654435761) +
                Math.imul(j + 1, 2246822519),
            ),
            profile,
          );
        });
        counts.forEach((count, i) => {
          const error = worst(board, average(frames.slice(0, count)));
          if (mode === "repeat" && i > 0)
            assert(Math.abs(error - all[0][rep]) < 1e-7);
          all[i].push(error);
        });
      }
      const stats = all.map(summary);
      assert(all.every((a) => a.length === 64));
      console.log(
        JSON.stringify({
          fmt,
          width,
          n,
          mode,
          stats,
          worse8: all[3].filter((v, i) => v > all[0][i] + 1e-7).length,
          bias: +expected.toFixed(4),
        }),
      );
    }
  }
});
