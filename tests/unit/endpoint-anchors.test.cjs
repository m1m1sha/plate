const test = require("node:test"),
  assert = require("node:assert/strict"),
  { reviewAnchors } = require("../../web/lib/endpoint-anchors.ts");
const scope = { group: 1, revision: 1 },
  a = "a".repeat(64),
  b = "b".repeat(64),
  reg = {
    ...scope,
    from: b,
    to: a,
    pose: { cos: 1, sin: 0, tx: 0, ty: 0 },
    pivot: [0, 0],
    rotationRad: 0,
    translationMm: 0,
  };
const lines = [
  [
    [0, 0],
    [100, 0],
  ],
  [
    [20, 0],
    [20, 10],
  ],
  [
    [70, -10],
    [70, 10],
  ],
];
const main = { ...scope, digest: a, lines };
const anchors = [
  [0, 50],
  [100, 50],
  [40, -40],
].map((p, i) => ({
  main: p,
  other: p,
  id: String(i),
  verified: true,
  heldOut: true,
  mainError: 0.025,
  otherError: 0.025,
}));
function run(shift = 0, change = {}, reverse = false) {
  const other = {
    ...scope,
    digest: b,
    lines: lines.map((e) =>
      e
        .map(([x, y]) => [x, y + shift])
        .sort((a, b) => (reverse ? b[0] - a[0] : 0)),
    ),
  };
  return reviewAnchors(
    {
      ...reg,
      anchors,
      mainEndpointError: 0.025,
      otherEndpointError: 0.025,
      ...change,
    },
    main,
    other,
    reg,
    0.5,
  )[0];
}
test("0.3 mm 近邻复制：独立参照冲突，反向顺序处理一致", () => {
  for (const reverse of [true, false]) {
    assert.equal(run(0, {}, reverse).action, "inspect");
    const r = run(0.3, {}, reverse);
    assert.equal(r.anchors.start, "conflict");
    assert.equal(r.anchors.end, "conflict");
    assert.equal(r.action, "hold");
    assert.equal(r.manual, false);
  }
});
test("控制点复用、未核对、退化分布、误差过大不放行", () => {
  for (const change of [{ heldOut: false }, { verified: false }]) {
    const r = run(0, {
      anchors: anchors.map((a, i) => (i ? a : { ...a, ...change })),
    });
    assert.equal(r.anchors.count, 2);
    assert.equal(r.action, "hold");
  }
  assert.equal(
    run(0, {
      anchors: anchors.map((a, i) => ({
        ...a,
        main: [i + 1, 0],
        other: [i + 1, 0],
      })),
    }).action,
    "hold",
  );
  assert.equal(run(0, { mainEndpointError: 0.6 }).anchors.start, "uncertain");
});
test("共同偏移不能判为已确认；重复及过期锚点拒绝", () => {
  const r = run(0.3, {
    anchors: anchors.map((a) => ({
      ...a,
      other: [a.main[0], a.main[1] + 0.3],
    })),
  });
  assert.equal(r.action, "inspect");
  assert.equal(r.absoluteAccuracy, "not-assessed");
  assert(!r.manual);
  for (const change of [
    { anchors: [...anchors, anchors[0]] },
    { from: a },
    { revision: 2 },
    { mainEndpointError: NaN },
  ])
    assert.throws(() => run(0, change));
});
test("不同名称重复坐标和偏置共线参照不能提供第三个地标", () => {
  for (const coords of [
    [
      [0, 30],
      [100, 30],
      [0, 30],
    ],
    [
      [0, 30],
      [100, 30],
      [50, 30],
    ],
  ]) {
    const r = run(0, {
      anchors: anchors.map((p, i) => ({
        ...p,
        main: coords[i],
        other: coords[i],
      })),
    });
    assert.equal(r.action, "hold");
  }
});
test("重排锚点不改变两端结论", () => {
  const coords = [
      [-30, 30],
      [130, 30],
      [50, 37],
    ],
    points = anchors.map((a, i) => ({
      ...a,
      main: coords[i],
      other: coords[i],
    }));
  for (let i = 0; i < 3; i++) {
    points.push(points.shift());
    assert.equal(run(0, { anchors: points }).anchors.start, "insufficient");
    assert.deepEqual(run(0, { anchors: [...anchors].reverse() }), run(0));
  }
});
