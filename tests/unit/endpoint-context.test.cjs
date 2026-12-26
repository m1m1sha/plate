const test = require("node:test"),
  assert = require("node:assert/strict");
const { reviewContext } = require("../../web/lib/endpoint-context.ts");
const a = "a".repeat(64),
  b = "b".repeat(64),
  s = { group: 1, revision: 3 },
  reg = {
    ...s,
    from: b,
    to: a,
    pose: { cos: 1, sin: 0, tx: 0, ty: 0 },
    pivot: [0, 0],
    translationMm: 0,
    rotationRad: 0,
  };
const seg = [
    [0, 0],
    [100, 0],
  ],
  L = [
    [0, 0],
    [0, 25],
  ],
  T = [
    [45, 0],
    [45, -10],
  ],
  X = [
    [70, 7],
    [70, -8],
  ],
  P = [
    [1, 6],
    [98, 6],
  ];
const run = (left, right) =>
  reviewContext(
    { ...s, lines: [seg, ...left], digest: a },
    { ...s, lines: [seg, ...right], digest: b },
    reg,
    0.5,
  )[0];
test("L T X 与邻线乱序、反向不改变结果", () => {
  const lines = [L, T, X, P];
  const r = run(
    lines,
    lines
      .slice()
      .reverse()
      .map((x) => x.slice().reverse()),
  );
  assert.equal(r.context, "compatible");
  assert.equal(r.manual, false);
  assert.equal(r.action, "inspect");
});
test("分支换侧、交点移位、贯穿与端接、邻线换侧均标冲突", () => {
  for (const other of [
    [
      [45, 0],
      [45, 10],
    ],
    [
      [50, 0],
      [50, -10],
    ],
    [
      [45, 10],
      [45, -10],
    ],
  ])
    assert.equal(run([L, T], [L, other]).context, "conflict");
  assert.equal(
    run(
      [L, T, P],
      [
        L,
        T,
        [
          [1, -6],
          [98, -6],
        ],
      ],
    ).context,
    "conflict",
  );
});
test("缺失、仅平行、重复地标和几何竞争均不自动选择", () => {
  for (const r of [
    run([], []),
    run([P], [P]),
    run([L, T], [T]),
    run([L, T, T], [L, T, T]),
  ])
    assert.equal(r.action, "hold");
  assert.equal(run([L, T], [L, T, seg]).status, "ambiguous");
  assert.equal(run([L, T, T], [L, T, T]).context, "ambiguous");
});
test("补拍交点不够分离不能单凭主图的间隔放行", () => {
  const branch = (x) => [
    [x, 0],
    [x, 20],
  ];
  const a = [branch(10), branch(11.2)],
    b = [branch(10.2), branch(11.1)];
  for (const r of [run(a, b), run(b, a)]) assert.equal(r.action, "hold");
});
