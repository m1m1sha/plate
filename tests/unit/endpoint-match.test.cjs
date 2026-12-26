const test = require("node:test"),
  assert = require("node:assert/strict");
const { matchEndpoints } = require("../../web/lib/endpoint-match.ts"),
  { reviewEndpoints } = require("../../web/lib/endpoint-review.ts"),
  { fit } = require("../../web/lib/registration-core.ts");
const line = (y = 0) => [
    [0, y],
    [100, y],
  ],
  main = { group: 1, revision: 3, digest: "a".repeat(64), lines: [line()] },
  other = { ...main, digest: "b".repeat(64) },
  reg = {
    group: 1,
    revision: 3,
    from: other.digest,
    to: main.digest,
    pose: { cos: 1, sin: 0, tx: 0, ty: 0 },
    pivot: [0, 0],
    translationMm: 0,
    rotationRad: 0,
  };
test("刚体映射与反向可见性只翻转一次", () => {
  const src = [
      [10, 30],
      [10, -70],
      [50, 30],
    ],
    dst = [
      [0, 0],
      [100, 0],
      [0, 40],
    ];
  const pose = fit(src, dst).transform;
  const [m] = matchEndpoints(
    main,
    { ...other, lines: [[src[1], src[0]]] },
    { ...reg, pose },
    0.5,
  );
  assert.equal(m.status, "candidate");
  assert(m.reversed);
  const primary = {
    ...main,
    line: "n",
    points: line(),
    registered: true,
    manual: true,
    reversed: false,
    visibility: ["visible", "visible"],
  };
  const r = reviewEndpoints(
    primary,
    line(),
    primary,
    [
      {
        ...primary,
        ...m,
        manual: true,
        digest: other.digest,
        visibility: ["occluded", "visible"],
      },
    ],
    0.5,
  );
  assert.equal(r.start.status, "consistent");
  assert.equal(r.end.status, "single");
});
test("正反两个方向都可能，或多个主线争用，不猜最近邻", () => {
  for (const [a, b] of [
    [[line()], [line(), line(0.3)]],
    [[line(), line(0.3)], [line()]],
    [
      [
        [
          [0, 0],
          [0.2, 0],
        ],
      ],
      [
        [
          [0, 0],
          [0.2, 0],
        ],
      ],
    ],
  ]) {
    const d = matchEndpoints(
      { ...main, lines: a },
      { ...other, lines: b },
      reg,
      0.5,
    );
    assert(d.every((x) => x.status === "ambiguous"));
  }
});
test("误差带内邻线不能忽略；远端旋转外推与平移预算", () => {
  const r = { ...reg, translationMm: 0.2 };
  assert.equal(
    matchEndpoints(main, { ...other, lines: [line(), line(0.65)] }, r, 0.5)[0]
      .status,
    "ambiguous",
  );
  assert.equal(
    matchEndpoints(main, { ...other, lines: [line(0.4)] }, r, 0.5)[0].status,
    "uncertain",
  );
  assert.equal(
    matchEndpoints(main, other, { ...reg, rotationRad: 0.006 }, 0.5)[0].status,
    "uncertain",
  );
  assert.equal(
    matchEndpoints(main, { ...other, lines: [line(0.5)] }, reg, 0.5)[0].status,
    "candidate",
  );
  assert.equal(
    matchEndpoints(main, { ...other, lines: [line(1)] }, reg, 0.5)[0].status,
    "missing",
  );
});
test("拒绝跨组、过期、错误变换方向、重复和非刚体", () => {
  for (const change of [
    { group: 2 },
    { revision: 4 },
    { from: main.digest },
    { to: other.digest },
    { translationMm: NaN },
    { rotationRad: -1 },
    { pose: { ...reg.pose, scale: 2 } },
    { pose: { ...reg.pose, cos: 0.9 } },
  ])
    assert.throws(() =>
      matchEndpoints(main, other, { ...reg, ...change }, 0.5),
    );
  assert.throws(() => matchEndpoints(main, main, reg, 0.5));
});
