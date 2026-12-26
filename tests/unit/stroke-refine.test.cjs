const test = require("node:test"),
  assert = require("node:assert/strict"),
  { refineStroke } = require("../../web/lib/stroke-refine.ts");
function image(round = false) {
  const w = 200,
    h = 60,
    gray = new Uint8Array(w * h).fill(220);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (
        round
          ? Math.hypot(Math.max(25 - x, x - 174, 0), y - 29.5) < 5
          : x >= 20 && x < 180 && y >= 25 && y < 35
      )
        gray[y * w + x] = 20;
  return {
    w,
    h,
    gray,
    valid: new Uint8Array(w * h).fill(1),
    skip: new Uint8Array(w * h),
    mmPerPx: 0.25,
    origin: [0, 0],
  };
}
const e = [
  [4.5, 7.75],
  [45.5, 7.75],
];
test("平头横线与反向均保持毫米原点和端点方向", () => {
  for (const reverse of [false, true]) {
    const points = reverse ? e.slice().reverse() : e;
    const v = refineStroke(points, image());
    assert.equal(v.reason, null);
    assert.deepEqual(v.original, points);
    assert.deepEqual(
      v.edge,
      reverse
        ? [
            [45, 7.5],
            [5, 7.5],
          ]
        : [
            [5, 7.5],
            [45, 7.5],
          ],
    );
  }
});
test("遮挡、无反差、圆头和短线保留原坐标", () => {
  for (const mode of ["mask", "weak", "round", "short"]) {
    const r = image(mode === "round");
    if (mode === "mask") r.skip.fill(1);
    if (mode === "weak") r.gray.fill(210);
    const input =
      mode === "short"
        ? [
            [1, 1],
            [2, 1],
          ]
        : e;
    const result = refineStroke(input, r);
    assert(result.reason, mode);
    assert.deepEqual(result.edge, input);
    assert.notEqual(result.edge, input);
  }
});
test("渐变端、局部遮罩和断续端部不应自动精化", () => {
  for (const mode of ["gradual", "masked", "split"]) {
    const r = image();
    for (let y = 25; y < 35; y++) {
      for (let x = 12; x < 29; x++) {
        const k = y * r.w + x;
        if (mode === "gradual") r.gray[k] = Math.round(220 - (x - 12) * 12.5);
        if (mode === "masked" && x === 20) r.skip[k] = 1;
        if (mode === "split" && x >= 22 && x <= 23) r.gray[k] = 220;
      }
    }
    const out = refineStroke(e, r);
    assert.equal(out.reason, "end", mode);
    assert.deepEqual(out.edge, e);
  }
});
