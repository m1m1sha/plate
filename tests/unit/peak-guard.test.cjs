const test = require("node:test"),
  assert = require("node:assert/strict");
const { validatePeaks, peakGuard } = require("../../web/lib/peak-guard.ts");
test("合法空峰值、上限、阈值及稳定次序", () => {
  for (const values of [[], [0, 1, 12, 179, 20, 12], [10, 11, 20, 0, 1, 12]]) {
    const a = Uint16Array.from(values);
    assert.equal(validatePeaks(a, 10, 25, 20), a);
  }
  const a = new Uint16Array(4800);
  for (let i = 0; i < 1600; i++) a.set([0, i + 1, 15], 3 * i);
  assert.equal(validatePeaks(a, 1000, 25, 20), a);
});
test("错误类型、残缺、超量、越界、重复和乱序拒绝整包", () => {
  for (const v of [
    null,
    [],
    new Uint8Array(3),
    new Uint16Array(4803),
    ...[
      [1],
      [180, 1, 12],
      [0, 0, 12],
      [0, 21, 12],
      [0, 1, 11],
      [0, 1, 21],
      [0, 1, 12, 0, 2, 13],
      [1, 5, 12, 1, 4, 12],
      [1, 5, 20, 1, 5, 12],
    ].map((v) => Uint16Array.from(v)),
  ])
    assert.throws(() => validatePeaks(v, 10, 25, 20));
});
test("成功复位；中断不降级；连续失败两次才停用", () => {
  const g = peakGuard(),
    bad = () => {
      throw Error("invalid");
    };
  assert.equal(g.attempt(bad), null);
  assert.equal(
    g.attempt(() => 42),
    42,
  );
  assert.throws(
    () =>
      g.attempt(() => {
        throw new DOMException("stop", "AbortError");
      }),
    { name: "AbortError" },
  );
  assert.equal(g.stats().failures, 0);
  g.attempt(bad);
  g.attempt(bad);
  assert.equal(
    g.attempt(() => 42),
    null,
  );
  assert.equal(g.stats().skipped, 1);
  assert.equal(g.stats().totalFailures, 3);
});
