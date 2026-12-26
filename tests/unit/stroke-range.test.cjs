const { peakRange } = require("../../web/lib/stroke-votes.ts");
const assert = require("node:assert/strict"),
  test = require("node:test");
function check(w, h, angle, d) {
  const diag = Math.ceil(Math.hypot(w, h)),
    c = Math.cos(angle),
    s = Math.sin(angle),
    [lo, hi] = peakRange(w, h, diag, c, s, d);
  assert(lo >= -diag && hi <= diag);
  for (let t = -diag; t <= diag; t++) {
    const x = Math.round(d * c - s * t),
      y = Math.round(d * s + c * t);
    if (x >= 3 && y >= 3 && x < w - 3 && y < h - 3 && (t < lo || t > hi))
      assert.fail(JSON.stringify({ w, h, angle, d, t, x, y, lo, hi }));
  }
}
test("水平、垂直、近轴、半像素和窄长图不漏有效步号", () => {
  for (const a of [0, Math.PI / 2, Math.PI, -Math.PI / 2])
    for (const eps of [0, 1e-12, -1e-12, 1e-8, -1e-8])
      for (const d of [-20.5, -2.5, 0, 2.5, 3, 3.5, 12.5, 100.5])
        for (const size of [
          [7, 7],
          [16, 2500],
          [4096, 8],
          [100, 71],
        ])
          check(...size, a + eps, d);
});
test("180 个方向覆盖所有整数峰值与图外直线", () => {
  for (let i = 0; i < 180; i++)
    for (let d = -90; d <= 90; d++) check(53, 69, (i * Math.PI) / 180, d);
});
test("随机尺寸、正负方向与分数距离", () => {
  let seed = 297;
  const rand = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 1800; i++)
    check(
      16 + Math.floor(rand() * 2484),
      16 + Math.floor(rand() * 2484),
      rand() * Math.PI * 2,
      (rand() - 0.5) * 6000,
    );
});
