const test = require("node:test"),
  assert = require("node:assert/strict");
test("公开候选清单：遗漏、未登记、大小写碰撞和原片目录", async () => {
  const { compareFiles } = await import("../../scripts/data/check-source.mjs");
  assert.deepEqual(compareFiles(["web/a.ts"], ["web/b.ts"]), {
    missing: ["web/a.ts"],
    extra: ["web/b.ts"],
  });
  for (const p of [
    "web/A.ts",
    "../x",
    "data/private",
    "images/test.jpg",
    "web/dist/s.html",
    "scripts/eval/local.ts",
  ])
    assert.throws(() => compareFiles(["web/a.ts", p], []));
});
test("ZIP 额外文件、空文件和缺少入口均拒绝", async () => {
  const { verifyPayload } = await import("../../scripts/data/check-source.mjs");
  const good = { "plate.html": Buffer.from("ok") };
  verifyPayload(good, ["plate.html"]);
  for (const bad of [
    {},
    { ...good, "extra.txt": Buffer.from("bad") },
    { "plate.html": Buffer.alloc(0) },
  ])
    assert.throws(() => verifyPayload(bad, ["plate.html"]));
});
test("公开源码 ZIP 往返：无 Git、无依赖、精确报告缺件及额外内容", async (t) => {
  const fs = require("node:fs"),
    path = require("node:path"),
    { spawnSync } = require("node:child_process"),
    root = path.resolve(__dirname, "../.."),
    { zipSync, unzipSync } = require("node:module").createRequire(
      path.join(root, "web/package.json"),
    )("fflate");
  const { compareFiles } = await import("../../scripts/data/check-source.mjs");
  const list = Object.values(
    require("../../scripts/data/source-files.json"),
  ).flat();
  compareFiles(list, []);
  const tmp = path.join(root, "data/tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmp, "sources-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const content = Object.fromEntries(
    list.map((p) => [p, fs.readFileSync(path.join(root, p))]),
  );
  const zip = zipSync(content, { level: 1 });
  const decoded = unzipSync(zip);
  assert.equal(Object.keys(decoded).length, list.length);
  for (const p of list) {
    const out = path.join(dir, p);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, decoded[p], { flag: "wx" });
    assert.deepEqual(fs.readFileSync(out), content[p]);
  }
  const check = (status) => {
    const r = spawnSync(
      process.execPath,
      ["scripts/data/check-source.mjs", "--standalone"],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: "", NODE_PATH: "" },
      },
    );
    assert.equal(r.status, status, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  assert.equal(check(0).count, list.length);
  const removed = [
    "web/lib/template.worker.ts",
    "web/lib/peak-session.ts",
    "crates/plate-wasm/src/vote_lab.rs",
    "tests/e2e/project-interrupt.mjs",
  ];
  for (const p of removed) fs.unlinkSync(path.join(dir, p));
  fs.mkdirSync(path.join(dir, "images"));
  fs.writeFileSync(path.join(dir, "unlisted.txt"), "extra");
  fs.truncateSync(path.join(dir, "README.md"));
  const bad = check(1);
  assert.deepEqual(bad.missing.sort(), removed.sort());
  assert.deepEqual(bad.extra, ["images/", "unlisted.txt"]);
  assert.deepEqual(bad.invalid, ["README.md"]);
});
