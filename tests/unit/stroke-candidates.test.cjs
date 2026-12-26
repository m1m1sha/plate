const test = require("node:test"),
  assert = require("node:assert/strict");
const { reference } = require("../e2e/stroke-reference.mjs"),
  { strokeCandidates } = require("../../web/lib/stroke-candidates.ts");
let seed = 3041;
const rand = () =>
  (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
function check(poly, margin = 5, w = 83, h = 71) {
  const gray = Uint8Array.from({ length: w * h }, () => rand() * 256),
    skip = Uint8Array.from(gray, () => Number(rand() < 0.18)),
    input = { w, h, gray, skip };
  const a = reference(input, poly, margin),
    b = strokeCandidates(input, poly, margin);
  assert.deepEqual(b.map, a.map);
  assert.deepEqual(b.pts, a.pts);
  return a.pts.length;
}
test("水平边、凹口、重复点、反向及越界多边形", () => {
  for (const p of [
    [
      [0, 0],
      [84, 0],
      [84, 72],
      [0, 72],
    ],
    [
      [9, 3],
      [54, 3],
      [54, 40],
      [34, 40],
      [34, 18],
      [22, 18],
      [22, 60],
      [9, 60],
    ],
    [
      [1, 1],
      [1, 1],
      [72, 1],
      [11, 64],
    ],
    [
      [-120, 15.1],
      [100, 1],
      [90, 49],
      [22, 77],
    ],
    [
      [8, 8],
      [60, 60],
      [8, 60],
      [60, 8],
    ],
  ]) {
    for (const m of [0, 5, 5.0000000001]) {
      check(p, m);
      check([...p].reverse(), m);
    }
  }
});
test("随机多边形逐像素及候选顺序、方向完全一致", () => {
  for (let n = 0; n < 120; n++) {
    const p = Array.from({ length: 3 + (n % 13) }, () => [
      rand() * 120 - 20,
      rand() * 100 - 20,
    ]);
    check(p, n % 7);
  }
});
test("极小图及超十万密集候选不改变响应", () => {
  const poly = [
    [0, 0],
    [520, 0],
    [520, 520],
    [0, 520],
  ];
  assert.equal(check(poly, 5, 8, 8), 0);
  assert(check(poly, 5, 510, 510) > 100000);
});
