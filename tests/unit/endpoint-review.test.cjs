const test = require("node:test"),
  assert = require("node:assert/strict");
const { reviewEndpoints } = require("../../web/lib/endpoint-review.ts"),
  { digestPhoto } = require("../../web/lib/observation-review.ts");
const scope = { group: 1, line: "L7", revision: 6 },
  p = [
    [0, 0],
    [100, 0],
  ],
  row = (key, opts = {}) => ({
    ...scope,
    digest: key.repeat(64),
    points: p,
    visibility: ["visible", "visible"],
    registered: true,
    reversed: false,
    manual: true,
    ...opts,
  });
const run = (a, b) => reviewEndpoints(scope, p, a, b, 0.5);
test("未知或遮挡端点单独阻止采用，不借用另一端的可见性", () => {
  for (const status of ["unknown", "occluded"]) {
    const r = run(row("a", { visibility: [status, "visible"] }), [
      row("b"),
      row("c"),
    ]);
    assert.equal(r.start.status, status);
    assert.equal(r.end.status, "consistent");
    assert.equal(r.action, "hold");
  }
  assert.equal(run(row("a", { manual: false }), [row("b")]).action, "hold");
});
test("同字节改名不增加证据；无摘要、失效和跨组数据不计", async () => {
  const [a, b] = await Promise.all(
    ["a", "b"].map((name) => digestPhoto(new File(["same"], name))),
  );
  assert(a && a === b);
  const others = [
    { digest: b },
    { digest: null },
    { registered: false },
    { excluded: true },
    { revision: 5 },
    { line: "L8" },
    { group: 2 },
    { manual: false },
  ].map((x) => row("b", x));
  const r = run(row("a", { digest: a }), others);
  assert.equal(r.start.distinct, 1);
  assert.equal(r.end.duplicates, 1);
  assert.equal(r.start.ignored, 7);
  assert.equal(r.action, "hold");
  assert.equal(
    run(row("a", { revision: 4 }), [row("b")]).start.status,
    "unverified",
  );
});
test("反向补拍同步翻转可见性，容差边界可核对但不是精度证明", () => {
  const other = row("b", {
    reversed: true,
    points: [
      [100.5, 0],
      [0, 0],
    ],
    visibility: ["occluded", "visible"],
  });
  const r = run(row("a"), [other]);
  assert.equal(r.start.status, "consistent");
  assert.equal(r.end.status, "single");
  const all = run(row("a"), [{ ...other, visibility: ["visible", "visible"] }]);
  assert.equal(all.end.maxMm, 0.5);
  assert.equal(all.action, "manual-review");
  assert.equal(all.absoluteAccuracy, "not-assessed");
});
test("多数一致不掩盖异常；两侧各偏0.4导致组内冲突", () => {
  const shifted = (x) => ({
    points: [
      [x, 0],
      [100, 0],
    ],
  });
  const a = row("a", shifted(0.4)),
    b = row("b", shifted(-0.4));
  for (const others of [
    [b, row("c"), row("d")],
    [row("c"), b],
    [row("a", shifted(-0.4))],
  ]) {
    const r = run(a, others);
    assert.equal(r.start.status, "conflict");
    assert.equal(r.start.maxMm, 0.8);
    assert.equal(r.action, "hold");
  }
});
test("共同偏差不产生合格结论，不改输入及 DXF", () => {
  globalThis.window = {};
  require("../../web/lib/dxf.ts");
  const draw = {
      auto: { inner: [p], outer: [] },
      segments: { outer: [], inner: [] },
    },
    before = window.PlateDxf.build(draw).content;
  const shifted = [
      [2, 0],
      [102, 0],
    ],
    data = [row("a", { points: shifted }), row("b", { points: shifted })];
  const saved = structuredClone(data);
  const r = reviewEndpoints(scope, shifted, data[0], [data[1]], 0.5);
  assert.equal(r.start.maxMm, 0);
  assert.equal(r.absoluteAccuracy, "not-assessed");
  assert(!("edge" in r));
  assert.deepEqual(data, saved);
  assert.equal(window.PlateDxf.build(draw).content, before);
  assert.equal(
    run(row("a"), [
      row("b", {
        points: [
          [NaN, 0],
          [100, 0],
        ],
      }),
    ]).start.status,
    "single",
  );
  assert.throws(() => reviewEndpoints(scope, p, data[0], [], NaN));
});
test("双端可由不同补拍复核，但各自需独立来源与有效坐标", () => {
  const start = row("b", { visibility: ["visible", "unknown"] }),
    end = row("c", { visibility: ["occluded", "visible"] });
  const result = run(row("a"), [start, end]);
  assert.equal(result.action, "manual-review");
  assert.equal(result.start.distinct, 2);
  assert.equal(result.end.distinct, 2);
  assert.equal(run(row("a", { digest: null }), [start, end]).action, "hold");
  assert.equal(
    run(row("a"), [
      start,
      {
        ...end,
        points: [
          [0, 0],
          [100.51, 0],
        ],
      },
    ]).end.status,
    "conflict",
  );
});
