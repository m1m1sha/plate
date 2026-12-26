const test = require("node:test"),
  assert = require("node:assert/strict");
const { listLines, changeLength } = require("../../web/lib/dimension-edit.ts");
const fixture = () => ({
  auto: {
    outer: [
      [
        [0, 0],
        [10, 0],
      ],
    ],
    inner: [
      [
        [10, 0],
        [7, 4],
      ],
    ],
    audit: { checks: [1] },
  },
  segments: {
    outer: [
      {
        points: [
          [10, 0],
          [10, 10],
          [0, 10],
        ],
      },
      {
        points: [
          [0, 10],
          [0, 0],
        ],
      },
    ],
    inner: [
      {
        closed: true,
        points: [
          [0, 0],
          [2, 0],
          [2, 3],
        ],
      },
    ],
  },
});
const edges = (s) => listLines(s).map((x) => x.edge);
test("四类线段有序展平，保持顶点引用并包含闭环尾边", () => {
  const s = fixture(),
    rows = listLines(s);
  assert.deepEqual(
    rows.map((x) => x.kind + (x.manual ? "M" : "A")),
    [
      "outerA",
      "outerM",
      "outerM",
      "outerM",
      "innerA",
      "innerM",
      "innerM",
      "innerM",
    ],
  );
  assert.equal(rows[0].edge, s.auto.outer[0]);
  assert.equal(rows[7].edge[1], s.segments.inner[0].points[0]);
});
test("三种锚点定长、原始输入和附加字段独立", () => {
  const s = fixture(),
    initial = structuredClone(s);
  for (const [anchor, expected] of [
    [
      "start",
      [
        [0, 0],
        [6, 0],
      ],
    ],
    [
      "center",
      [
        [2, 0],
        [8, 0],
      ],
    ],
    [
      "end",
      [
        [4, 0],
        [10, 0],
      ],
    ],
  ]) {
    const out = changeLength(s, 0, 6, anchor, false, "length", -1);
    assert.deepEqual(edges(out)[0], expected);
    assert.deepEqual(edges(out).slice(1), edges(s).slice(1));
    out.auto.audit.checks.push(2);
  }
  assert.deepEqual(s, initial);
});
test("同层不同来源共点联动，不牵连内线或接近但不相等的点", () => {
  const s = fixture();
  s.auto.inner[0][0] = s.auto.outer[0][1];
  s.segments.outer.push({
    points: [
      [10.005, 0],
      [20, 0],
    ],
  });
  const t = changeLength(s, 0, 14, "center", true, "length", -1);
  assert.deepEqual(t.segments.outer[0].points[0], [12, 0]);
  assert.deepEqual(t.segments.outer[1].points[1], [-2, 0]);
  assert.deepEqual(t.segments.outer[2], s.segments.outer[2]);
  assert.deepEqual(t.auto.inner, s.auto.inner);
});
test("关闭联动后拆开开放路径和闭环，各未选边坐标与序号不变", () => {
  for (const i of [1, 2, 3, 5, 6, 7]) {
    const s = fixture(),
      t = changeLength(s, i, 11, "center", false, "length", -1);
    const before = edges(s),
      after = edges(t);
    assert.equal(after.length, before.length);
    after.forEach((edge, k) => {
      if (k !== i) assert.deepEqual(edge, before[k]);
      else
        assert(
          Math.abs(
            Math.hypot(edge[1][0] - edge[0][0], edge[1][1] - edge[0][1]) - 11,
          ) < 1e-8,
        );
    });
  }
});
test("平行和垂直保留原长度，等长只改变长度", () => {
  const s = fixture();
  assert.deepEqual(
    edges(changeLength(s, 0, NaN, "start", false, "parallel", 4))[0],
    [
      [0, 0],
      [6, -8],
    ],
  );
  assert.deepEqual(
    edges(changeLength(s, 0, NaN, "start", false, "perpendicular", 4))[0],
    [
      [0, 0],
      [8, 6],
    ],
  );
  assert.deepEqual(
    edges(changeLength(s, 0, NaN, "start", false, "equal", 4))[0],
    [
      [0, 0],
      [5, 0],
    ],
  );
});
test("拒绝无效目标、非法索引、自参照、移动参照以及联动产生零长", () => {
  const s = fixture();
  for (const n of [0, -1, NaN, Infinity, 1e9])
    assert.throws(
      () => changeLength(s, 0, n, "start", false, "length", -1),
      /长度/,
    );
  assert.throws(
    () => changeLength(s, -2, 1, "start", false, "length", -1),
    /线段/,
  );
  assert.throws(
    () => changeLength(s, 0, 1, "start", false, "parallel", 0),
    /自身/,
  );
  assert.throws(
    () => changeLength(s, 0, 1, "start", true, "parallel", 1),
    /参照/,
  );
  s.segments.outer[0].points[1] = [12, 0];
  assert.throws(
    () => changeLength(s, 0, 12, "start", true, "length", -1),
    /过短/,
  );
});
