const {
  checkPlanReferences: verify,
} = require("../../web/lib/plan-references.ts");
const test = require("node:test"),
  assert = require("node:assert/strict");
const drawing = {
  auto: { outer: [1, 2] },
  segments: { outer: [{ points: [0, 1, 2], closed: true }] },
};
const rows = [
  { index: 0, group: 1, primary: true, snapshot: drawing },
  { index: 1, group: 1, primary: false, snapshot: drawing },
  { index: 2, group: 2, primary: false, snapshot: drawing },
  { index: 3, group: 1, excluded: true, snapshot: drawing },
];
const p = {
  key: JSON.stringify([
    [0, true, "a"],
    [1, false, "b"],
  ]),
  anchors: { 1: [] },
  replacements: [{ edge: 0, source: 1, sourceEdge: 4 }],
};
test("兼容无方案和有效混合闭边，索引含手绘收尾边", () => {
  verify(rows, undefined);
  verify(rows, []);
  verify(rows, [[1, p]], 1);
  assert.throws(() => verify(rows, [], 9), /序号/);
});
test("拒绝跨组、主图、排除或不存在的控制点和替边引用", () => {
  for (const i of [0, 2, 3, 4]) {
    assert.throws(
      () => verify(rows, [[1, { ...p, anchors: { [i]: [] } }]]),
      /补拍/,
    );
    assert.throws(
      () =>
        verify(rows, [
          [1, { ...p, replacements: [{ edge: 1, source: i, sourceEdge: 0 }] }],
        ]),
      /补拍/,
    );
  }
});
test("拒绝越界、重复及主图错位", () => {
  const r = p.replacements[0];
  for (const replacements of [
    [{ ...r, sourceEdge: 5 }],
    [{ ...r, edge: 2 }],
    [r, r],
  ])
    assert.throws(() => verify(rows, [[1, { ...p, replacements }]]), /替边/);
  assert.throws(
    () =>
      verify(rows, [
        [1, p],
        [1, p],
      ]),
    /重复/,
  );
  assert.throws(() => verify(rows, [[1, { ...p, key: "[]" }]]), /主图/);
});
