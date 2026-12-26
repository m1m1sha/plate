// 从仓库根运行 node tests/e2e/heldout-scale.cjs。无照片或外部依赖。
const assert = require("node:assert/strict"),
  { execFileSync } = require("node:child_process");
const { fitScale } = require("../../web/lib/outline.ts");
const { PlatePrintScale } = require("../../web/lib/print-scale.ts");
const output = execFileSync(
  "cargo",
  [
    "test",
    "--locked",
    "-p",
    "plate-core",
    "--test",
    "heldout_scale",
    "--",
    "--nocapture",
  ],
  {
    cwd: require("node:path").resolve(__dirname, "../.."),
    encoding: "utf8",
    env: { ...process.env, PLATE_HELDOUT: "1" },
  },
);
const hold = [
  [2, 3],
  [3, 0],
  [0, 2],
  [1, 3],
  [4, 5],
]; // 两条对边、两条对角线、内部斜线。排除两条拟合边。
const dist = (p, a, b, sx = 1, sy = 1) =>
  Math.hypot((p[a][0] - p[b][0]) * sx, (p[a][1] - p[b][1]) * sy);
const groups = new Map(),
  seen = new Set();
for (const line of output
  .split("\n")
  .filter((s) => s.startsWith("PLATE_SAMPLE,"))) {
  const [, scenario, ...raw] = line.split(","),
    [phase, width, sx, sy, ...xy] = raw.map(Number);
  assert.equal(xy.length, 24);
  assert(xy.every(Number.isFinite));
  const k = [scenario, width, phase].join(":");
  assert(!seen.has(k));
  seen.add(k);
  const pts = (start) =>
    Array.from({ length: 6 }, (_, i) =>
      xy.slice(start + 2 * i, start + 2 * i + 2),
    );
  const truth = pts(0),
    p = pts(12);
  const fits = [
    [0, 1],
    [1, 2],
  ].map(([a, b]) => ({ a, b, use: "fit", mm: dist(truth, a, b) }));
  const paper = PlatePrintScale.calibrate(
    { paper: { format: "A4" }, multitarget: { sheets: [{}] } },
    `measured:${150 * sx}:${235 * sy}`,
  );
  const methods = {
    raw: { sx: 1, sy: 1 },
    paper: { sx: paper.factor, sy: paper.factorY },
    uniform: fitScale(p, fits.slice(0, 1), "uniform", 0.5),
    axes: fitScale(p, fits, "axes", 0.5),
  };
  for (const [name, f] of Object.entries(methods)) {
    assert(Number.isFinite(f.sx) && Number.isFinite(f.sy));
    const error = Math.max(
      ...hold.map(([a, b]) =>
        Math.abs(dist(truth, a, b) - dist(p, a, b, f.sx, f.sy)),
      ),
    );
    if (
      scenario !== "mixed" &&
      (name === "paper" ||
        name === "axes" ||
        (scenario === "print" && name === "uniform"))
    )
      assert(error < 1e-5, `${k} ${name} ${error}`);
    const group = [scenario, width, name].join(",");
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(error);
  }
}
assert.equal(seen.size, 170);
assert.equal(groups.size, 60);
console.log("case,width_mm,method,n,p95_mm,max_mm,within_0.5");
for (const scenario of ["print", "axes", "mixed"])
  for (const width of [500, 1000, 2000, 2500, 4000])
    for (const method of ["raw", "paper", "uniform", "axes"]) {
      const key = [scenario, width, method].join(",");
      const a = groups.get(key).sort((x, y) => x - y);
      assert.equal(a.length, scenario === "mixed" ? 32 : 1);
      console.log(
        [
          key,
          a.length,
          a[Math.ceil(a.length * 0.95) - 1].toFixed(4),
          a.at(-1).toFixed(4),
          a.filter((v) => v <= 0.5).length,
        ].join(","),
      );
    }
