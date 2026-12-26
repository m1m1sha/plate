const test = require("node:test"),
  assert = require("node:assert/strict"),
  { auditAnchorSources } = require("../../web/lib/anchor-provenance.ts");
const scope = { group: 1, revision: 2 },
  pts = [
    [0, 60],
    [100, 60],
    [43, -45],
  ],
  lines = [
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
function photo(id) {
  return {
    ...scope,
    lines: structuredClone(lines),
    digest: id.repeat(64),
    capture: "capture-" + id,
    endpointError: 0.025,
    observations: pts.map((p, i) => ({
      purpose: "check",
      landmark: "P" + i,
      verified: true,
      point: [...p],
      error: 0.025,
    })),
  };
}
const main = photo("a");
function peer(id) {
  const p = photo(id);
  return {
    photo: p,
    registration: {
      ...scope,
      from: p.digest,
      to: main.digest,
      pose: { cos: 1, sin: 0, tx: 0, ty: 0 },
      pivot: [0, 0],
      translationMm: 0,
      rotationRad: 0,
    },
  };
}
test("第三图用作拟合或标定的点全组排除，与输入顺序无关", () => {
  for (const purpose of ["registration", "calibration"]) {
    const b = peer("b"),
      c = peer("c");
    c.photo.observations[0].purpose = purpose;
    for (const views of [
      [b, c],
      [c, b],
    ]) {
      const r = auditAnchorSources(main, views, 0.5);
      assert.deepEqual(r.fitted, ["P0"]);
      assert(r.sources.every((s) => s.ids.length === 2));
      assert.equal(r.actions[0], "hold");
    }
  }
});
test("同次拍摄另存、同摘要、缺来源、跨版本和别名拒绝", () => {
  for (const change of [
    { capture: main.capture },
    { digest: main.digest },
    { capture: null },
    { revision: 1 },
  ]) {
    const b = peer("b");
    Object.assign(b.photo, change);
    assert.throws(() => auditAnchorSources(main, [b], 0.5));
  }
  const b = peer("b");
  b.photo.observations.push({
    ...b.photo.observations[0],
    landmark: "renamed",
    purpose: "registration",
  });
  assert.throws(() => auditAnchorSources(main, [b], 0.5), /overlapping/);
});
test("两个补拍各自接近主图但彼此冲突，第三张不能以多数覆盖", () => {
  const b = peer("b"),
    c = peer("c");
  b.photo.observations[0].point[1] += 0.04;
  c.photo.observations[0].point[1] -= 0.04;
  for (const p of [b, c])
    assert.equal(auditAnchorSources(main, [p], 0.5).actions[0], "inspect");
  const r = auditAnchorSources(main, [b, c, peer("d")], 0.5);
  assert.deepEqual(r.conflicts, ["P0"]);
  assert.equal(r.actions[0], "hold");
});
test("等距镜像误配由独立位置检查拦截", () => {
  const b = peer("b");
  b.photo.observations[0].point[1] = -60;
  const r = auditAnchorSources(main, [b], 0.5);
  assert.deepEqual(r.conflicts, ["P0"]);
  assert.equal(r.actions[0], "hold");
});
test("不同拍摄标识且一致也不证明绝对准确，不写原图", () => {
  const group = [peer("b"), peer("c")],
    copy = structuredClone(group);
  const r = auditAnchorSources(main, group, 0.5);
  assert.deepEqual(copy, group);
  assert.equal(r.actions[0], "inspect");
  assert.equal(r.manual, false);
  assert.equal(r.absoluteAccuracy, "not-assessed");
  assert.equal(auditAnchorSources(main, [], 0.5).actions[0], "hold");
});
