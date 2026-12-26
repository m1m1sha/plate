const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  directionBins,
  voteDirection,
} = require("../../web/lib/stroke-votes.ts");
function check(points) {
  const bins = directionBins(points),
    diag = 400;
  const hist = new Uint16Array(diag * 2 + 2),
    ref = hist.slice();
  for (let i = 0; i < 180; i++) {
    const c = Math.cos((i * Math.PI) / 180),
      s = Math.sin((i * Math.PI) / 180);
    hist.fill(0);
    ref.fill(0);
    for (const [x, y, o] of points)
      if (Math.abs(((i - o + 270) % 180) - 90) < 30)
        ref[Math.round(c * x + s * y) + diag]++;
    voteDirection(bins, i, c, s, diag, hist);
    assert.deepEqual(hist, ref, `direction ${i}`);
  }
}
test("空集、单点、跨周期与正负零", () => {
  check([]);
  for (const angle of [-90, -30, -0, 0, 30, 90, 180]) check([[17, 11, angle]]);
});
test("逐度阈值两侧与浮点取整边界", () => {
  const pts = [];
  for (let i = -90; i <= 90; i++)
    for (const d of [-1e-9, -Number.EPSILON, 0, Number.EPSILON, 1e-9])
      pts.push([i + 90, 17, i + d]);
  check(pts);
});
test("十万混合密度像素：固定种子逐格对照", () => {
  let seed = 1107;
  const rand = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  check(
    Array.from({ length: 100000 }, () => [
      Math.floor(rand() * 200),
      Math.floor(rand() * 200),
      rand() * 180 - 90,
    ]),
  );
});
test("重复投票维持原 Uint16 回绕语义", () => {
  check(Array(65537).fill([10, 12, 0]));
});
