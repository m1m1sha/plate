const test = require("node:test"),
  assert = require("node:assert/strict");
const { fitScale } = require("../../web/lib/outline.ts");
const quad = [
  [0, 0],
  [1000, 0],
  [1000, 500],
  [0, 500],
];
const fit = (a, b, mm) => ({ a, b, mm, use: "fit" });
test("独立核对不进入拟合；统一比例最小化毫米长度残差", () => {
  const checks = [
    fit(0, 1, 1001),
    fit(1, 2, 500),
    { a: 0, b: 2, mm: 1200, use: "check" },
  ];
  const out = fitScale(quad, checks, "uniform", 0.5);
  assert(Math.abs(out.sx - 1.0008) < 1e-10);
  assert.equal(out.sx, out.sy);
  assert.deepEqual(out, fitScale(quad, checks.slice(0, 2), "uniform", 0.5));
  assert.deepEqual(
    fitScale(quad, [fit(0, 2, Math.hypot(1000, 500) * 1.02)], "uniform", 0.5),
    { sx: 1.02, sy: 1.02 },
  );
});
test("斜边与独立方向距离可解双轴缩放", () => {
  const checks = [
    fit(0, 2, Math.hypot(1003, 498)),
    fit(2, 3, 1003),
    fit(3, 0, 498),
  ];
  const out = fitScale(quad, checks, "axes", 0.5);
  assert(Math.abs(out.sx - 1.003) < 1e-9 && Math.abs(out.sy - 0.996) < 1e-9);
});
test("双轴拒绝平行、相同绝对斜率、不足与病态观测", () => {
  for (const c of [
    [fit(0, 1, 1000)],
    [fit(0, 1, 1000), fit(2, 3, 1000)],
    [fit(0, 2, 1118), fit(1, 3, 1118)],
  ])
    assert.throws(() => fitScale(quad, c, "axes", 0.5), /双轴/);
  assert.throws(() =>
    fitScale(
      [
        [0, 0],
        [1000, 0],
        [1000, 1],
      ],
      [fit(0, 1, 1000), fit(0, 2, 1000)],
      "axes",
      2,
    ),
  );
});
test("拒绝矛盾尺度、重复距离、无效点、过量缩放及无拟合项", () => {
  for (const c of [
    [fit(0, 1, 1000), fit(2, 3, 1010)],
    [fit(0, 1, 1000), fit(1, 0, 1000)],
    [fit(0, 5, 800)],
    [fit(0, 1, Infinity)],
    [fit(0, 1, -1)],
    [fit(0, 1, 1200)],
    [{ ...fit(0, 1, 1000), use: "check" }],
    [],
  ])
    assert.throws(() => fitScale(quad, c, "uniform", 0.5));
});
const { compareIndependent } = require("../../web/lib/outline.ts");
const check = (a, b, mm) => ({ a, b, mm, use: "check" });
test("最大偏差下降仍识别局部变差与新增超限", () => {
  const r = compareIndependent(
    quad,
    [fit(0, 1, 1002), check(2, 3, 1004), check(1, 2, 500)],
    { sx: 1.002, sy: 1.002 },
    0.5,
  );
  assert.equal(r.rows.length, 2);
  assert.equal(r.improved, 1);
  assert.equal(r.worse.length, 1);
  assert.equal(r.crossed, 1);
  assert(r.peakBefore > r.peakAfter);
  assert.equal(r.worse[0].a, 1);
});
test("仅校准无独立结果；偏差过零按绝对值比较，等于目标不算超限", () => {
  assert.equal(
    compareIndependent(quad, [fit(0, 1, 999)], { sx: 1, sy: 1 }, 1).rows.length,
    0,
  );
  const r = compareIndependent(
    quad,
    [check(2, 3, 999)],
    { sx: 0.998, sy: 1 },
    1,
  );
  assert.equal(r.worse.length, 0);
  assert.equal(r.crossed, 0);
  assert.equal(r.improved, 0);
});
