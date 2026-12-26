const test = require("node:test"),
  assert = require("node:assert/strict");
const { anchorHistory } = require("../../web/lib/anchor-history.ts"),
  { PlateProject } = require("../../web/lib/project-io.ts"),
  { digestPhoto } = require("../../web/lib/observation-review.ts");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
function setup() {
  const history = anchorHistory("sample"),
    marks = [
      [0, 60],
      [100, 60],
      [43, -45],
    ].map((point, i) => ({
      point,
      landmark: history.register("点" + i),
      verified: true,
      purpose: "check",
      error: 0.025,
    }));
  const frame = (c) => ({
    group: 1,
    revision: 1,
    digest: c.repeat(64),
    capture: c,
    observations: structuredClone(marks),
    endpointError: 0.025,
    lines: [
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
    ],
  });
  const a = frame("a"),
    b = frame("b");
  function audit(h = history) {
    return h.audit(
      a,
      [
        {
          photo: b,
          registration: {
            group: a.group,
            revision: a.revision,
            from: b.digest,
            to: a.digest,
            pose: { cos: 1, sin: 0, tx: 0, ty: 0 },
            pivot: [0, 0],
            translationMm: 0,
            rotationRad: 0,
          },
        },
      ],
      0.5,
    );
  }
  function note(f) {
    for (const o of f.observations)
      history.record({
        id: o.landmark,
        digest: f.digest,
        purpose: o.purpose,
        revision: f.revision,
        group: f.group,
      });
  }
  return { history, a, b, frame, note, audit, id: marks[0].landmark };
}
test("同名不合并、改名不换号、校准后不可逆切回独立点", () => {
  const { history, a, b, audit, id, note } = setup();
  note(a);
  note(b);
  assert.equal(audit().actions[0], "inspect");
  history.rename(id, "新名称");
  assert.notEqual(history.register("新名称"), id);
  assert.equal(history.snapshot().labels[0][0], id);
  a.observations[0].purpose = "calibration";
  note(a);
  a.observations[0].purpose = "check";
  note(a);
  assert.equal(audit().actions[0], "hold");
  assert.deepEqual(audit().fitted, [id]);
  assert.equal(history.snapshot().uses.length, 7);
});
test("关闭曾用于配准的第三图，移组后保存并实际解包仍排除", async () => {
  const { history, a, b, frame, note, audit, id } = setup();
  const files = await Promise.all(
    [a, b, frame("c")].map(async (f, i) => {
      const file = new File([png, Uint8Array.of(i)], `view-${i}.png`, {
        type: "image/png",
      });
      f.digest = await digestPhoto(file);
      if (i === 2) f.observations[0].purpose = "registration";
      note(f);
      return file;
    }),
  );
  assert.equal(audit().actions[0], "hold");
  for (const f of [a, b]) {
    f.group = 9;
    f.revision = 2;
  }
  assert.equal(audit().unknown.length, 3);
  note(a);
  note(b);
  history.rename(id, "重新标注");
  const rows = files
    .slice(0, 2)
    .map((file, index) => ({ file, index, group: 9, primary: index === 0 }));
  const blob = await PlateProject.pack(rows, {
    anchorHistory: history.snapshot(),
  });
  const data = await PlateProject.unpack(blob);
  assert.equal(data.rows.length, 2);
  assert.equal(await digestPhoto(data.rows[1].file), b.digest);
  const restored = anchorHistory("sample", data.meta.anchorHistory);
  assert.deepEqual(restored.snapshot(), history.snapshot());
  assert.deepEqual(audit(restored).fitted, [id]);
  assert.equal(audit(restored).sources[0].ids.length, 2);
  assert.equal(audit(restored).actions[0], "hold");
  assert.equal(audit(restored).unknown.length, 0);
});
test("无历史时不默认独立，错项目、重复编号及悬空用途拒绝", () => {
  const { history, a, b, note, audit } = setup();
  note(a);
  note(b);
  assert.equal(audit(anchorHistory("sample")).actions[0], "hold");
  const s = history.snapshot();
  for (const change of [
    { version: 2 },
    { project: "other" },
    { labels: s.labels.concat([s.labels[0]]) },
    { uses: [{ ...s.uses[0], id: "gone" }] },
  ])
    assert.throws(() => anchorHistory("sample", { ...s, ...change }));
  s.uses.length = 0;
  assert.equal(history.snapshot().uses.length, 6);
});
test("未登记的拟合记录不能被当作有效审阅", () => {
  const { a, b, note, audit, history } = setup();
  note(a);
  note(b);
  a.observations[0].purpose = "registration";
  assert.throws(() => audit(), /unrecorded/);
  assert.throws(() => history.snapshot(), /unrecorded/);
  a.observations[0].purpose = "check";
  assert.throws(() => audit(), /unrecorded/);
  a.observations[0].purpose = "registration";
  note(a);
  assert.equal(history.snapshot().uses.length, 7);
  assert.equal(audit().actions[0], "hold");
});
