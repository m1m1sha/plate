const { topology } = require("../../web/lib/topology.ts");
const test = require("node:test"),
  assert = require("node:assert/strict");
const polygon = (...pts) =>
  pts.map((p, i) => [p, pts[(i + 1) % pts.length].slice()]);
const square = polygon([0, 0], [10, 0], [10, 10], [0, 10]);
test("自动剩余三边与反向手绘补边排序，保留原输入", () => {
  const lines = [square[0], square[2], square[3], square[1].slice().reverse()],
    copy = structuredClone(lines);
  assert.deepEqual(topology(lines), {
    rings: [[1, -4, 2, 3]],
    loose: [],
    gaps: [],
    issues: [],
    repairs: [],
  });
  assert.deepEqual(lines, copy);
});
test("互不连通的轮廓及开放段互不排斥", () => {
  const r = topology([
    ...square,
    ...polygon([13, 0], [15, 3], [13, 3]),
    [
      [18, 0],
      [19, 0],
    ],
  ]);
  assert.deepEqual(r.rings, [
    [1, 2, 3, 4],
    [5, 6, 7],
  ]);
  assert.equal(r.loose.length, 2);
  assert.equal(r.repairs.length, 0);
});
test("严格闭合独立于容差，候选端点直接引用原点", () => {
  const a = structuredClone(square);
  a[3][1][1] = 0.05;
  const r = topology(a);
  assert.equal(r.rings.length, 0);
  assert.equal(r.gaps.length, 1);
  assert.equal(r.repairs.length, 1);
  assert.equal(r.repairs[0][0], a[0][0]);
  assert.equal(r.repairs[0][1], a[3][1]);
  assert.equal(topology(a, 0.01).repairs.length, 0);
  assert.equal(a[3][1][1], 0.05);
  a[3][1][1] = 1e-8;
  assert.equal(topology(a, 0).rings.length, 1);
});
test("多候选、同段两端、非法坐标不自动修复", () => {
  const a = structuredClone(square);
  a[3][1][1] = 0.05;
  const r = topology([
    ...a,
    [
      [-0.02, 0.01],
      [-5, 0.01],
    ],
  ]);
  assert.equal(r.repairs.length, 0);
  assert.match(r.issues.join(), /多个端点/);
  assert.equal(
    topology([
      [
        [0, 0],
        [0.05, 0],
      ],
    ]).repairs.length,
    0,
  );
  assert.match(
    topology([
      [
        [0, 0],
        [Infinity, 0],
      ],
    ]).issues.join(),
    /无效/,
  );
});
test("拒绝交叉、退化、重复、分支、零长度边和未拆分 T 点", () => {
  for (const lines of [
    polygon([0, 0], [10, 10], [0, 10], [10, 0]),
    polygon([0, 0], [5, 0], [10, 0]),
    [...square, square[0].slice().reverse()],
    [
      ...square,
      [
        [0, 0],
        [-1, 0],
      ],
    ],
    [
      ...square,
      [
        [0, 0],
        [0, 0],
      ],
    ],
    [
      ...square,
      [
        [5, 0],
        [5, -5],
      ],
    ],
  ]) {
    const r = topology(lines);
    assert.equal(r.rings.length, 0);
    assert.ok(r.issues.length > 0);
  }
});
test("合法共线分段、凹轮廓及负坐标", () => {
  const p = polygon([-10, -10], [0, -10], [5, -10], [5, 0], [0, -5], [-10, 0]);
  assert.deepEqual(topology(p).rings, [[1, 2, 3, 4, 5, 6]]);
});
