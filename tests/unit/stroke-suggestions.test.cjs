const {
  overlapsStroke,
  suggestStrokes,
} = require("../../web/lib/stroke-suggestions.ts");
const test = require("node:test"),
  assert = require("node:assert/strict");
const e = [
  [20, 20],
  [180, 20],
];
function raster() {
  const w = 200,
    h = 50;
  return {
    w,
    h,
    gray: new Uint8Array(w * h).fill(210),
    valid: new Uint8Array(w * h).fill(1),
    skip: new Uint8Array(w * h),
    origin: [-0.5, -0.5],
    mmPerPx: 1,
  };
}
test("反向、部分相交、短片段与密集平行线", () => {
  assert(overlapsStroke(e, e.slice().reverse()));
  assert(
    !overlapsStroke(e, [
      [20, 20],
      [40, 20],
    ]),
  );
  assert(
    overlapsStroke(
      [
        [20, 20],
        [40, 20],
      ],
      e,
    ),
  );
  assert(
    !overlapsStroke(e, [
      [20, 23],
      [180, 23],
    ]),
  );
  assert(
    !overlapsStroke(e, [
      [100, 0],
      [100, 40],
    ]),
  );
});
test("候选克隆隔离且重复不进入建议", () => {
  const r = raster();
  r.gray.fill(5, 4020, 4181);
  const before = structuredClone(e);
  const { hints, duplicates } = suggestStrokes([], [[e], [e]], r);
  assert.equal(duplicates, 1);
  assert.equal(hints[0].status, "review");
  hints[0].edge[0][0] = 0;
  assert.deepEqual(e, before);
  assert.equal(suggestStrokes([e], [[e]], r).hints.length, 0);
});
test("低反差、周期断口与遮罩分开标识", () => {
  const r = raster(),
    status = () => suggestStrokes([], [[e]], r).hints[0].status;
  r.gray.fill(175, 4020, 4181);
  assert.equal(status(), "weak");
  for (let i = 20; i < 180; i += 20) r.gray.fill(3, 4000 + i, 4014 + i);
  assert.equal(status(), "broken");
  r.skip.fill(1);
  assert.equal(status(), "masked");
});
