const assert = require("node:assert/strict"),
  test = require("node:test");
const {
  digestPhoto,
  observations,
  reviewEvidence,
} = require("../../web/lib/observation-review.ts");
const row = (file, index) => ({
  file,
  index,
  excluded: false,
  H: [[1]],
  state: "none",
  res: { ok: true },
  snapshot: {
    auto: {
      outer: [
        [
          [0, 0],
          [10, 0],
        ],
        [
          [10, 0],
          [10, 20],
        ],
        [
          [10, 20],
          [0, 0],
        ],
      ],
      inner: [],
      audit: {
        key: "[[0,0],[10,0],[10,20]]",
        checks: [
          { a: 0, b: 1, mm: 10, use: "fit" },
          { a: 1, b: 2, mm: 21, use: "check" },
        ],
      },
    },
  },
});
test("同字节异名识别、同名异内容保留，已排除与失败不计入", async () => {
  const files = [
    new File(["a"], "a"),
    new File(["a"], "renamed"),
    new File(["b"], "a"),
  ];
  const rows = files.map(row);
  assert.equal(observations(rows).unknown, 3);
  await Promise.all(files.map(digestPhoto));
  const x = observations(rows);
  assert.equal(x.unique, 2);
  assert.equal(x.duplicates.get(1), 0);
  assert.equal(x.total, 3);
  const report = reviewEvidence(rows, 0.5).join(" ");
  assert.match(report, /独立核对 2 项/);
  assert.match(report, /超过 0.5 mm 的有 2 项/);
  assert(!report.includes(await digestPhoto(files[0])));
  rows[0].excluded = true;
  rows[2].state = "failed";
  assert.equal(observations(rows).total, 1);
  assert.equal(observations(rows).duplicates.size, 0);
});
test("失效外框与已校准距离不能当作独立证据", async () => {
  const r = row(new File(["z"], "new"), 0);
  await digestPhoto(r.file);
  r.snapshot.auto.audit.locked = ["1:2"];
  assert.match(reviewEvidence([r], 1).join(""), /无独立核对/);
  r.snapshot.auto.audit.key = "old";
  assert.match(reviewEvidence([r], 1).join(""), /失效/);
});
test("不可读原片不凭名称推断重复或不同", async () => {
  const file = {
    size: 3,
    arrayBuffer: async () => {
      throw Error("IO");
    },
  };
  assert.equal(await digestPhoto(file), null);
  const s = observations([row(file, 1)]);
  assert.equal(s.unknown, 1);
  assert.equal(s.unique, 0);
});
