const { calibrateCamera, applyCamera } = require("../../web/lib/camera.ts");
const test = require("node:test"),
  assert = require("node:assert/strict");
function frame(
  i,
  {
    flat = false,
    small = false,
    k1 = -0.12,
    k2 = 0.035,
    noise = 0,
    format = "A4",
  } = {},
) {
  const f = 2600,
    width = 3200,
    height = 2400,
    shift = i % 4;
  const a = flat ? 0 : 0.42 * Math.cos(i * 2.32),
    b = flat ? 0 : 0.4 * Math.sin(i * 1.49),
    z = (small ? 2400 : 540 + 23 * (i % 5)) * (format === "A3" ? 1.42 : 1);
  const dx = small ? 0 : (format === "A3" ? 207 : 147) * Math.sin(i * 1.9),
    dy = small ? 0 : (format === "A3" ? 96 : 68) * Math.sin(i * 0.85);
  const centers =
    format === "A4"
      ? [
          [180, 266],
          [30, 266],
          [30, 31],
          [180, 31],
        ]
      : [
          [247, 360],
          [50, 360],
          [50, 60],
          [247, 60],
        ];
  const markers = centers.map(([px, py], j) => {
    const corners_px = [];
    for (let n = 0; n < 4; n++) {
      const x = px + [-19, 19, 19, -19][n] - (format === "A4" ? 105 : 148.5),
        y = py + [-19, -19, 19, 19][n] - (format === "A4" ? 148.5 : 210);
      const Z = z - x * Math.sin(b) + y * Math.cos(b) * Math.sin(a);
      const X = (x * Math.cos(b) + y * Math.sin(b) * Math.sin(a) + dx) / Z,
        Y = (y * Math.cos(a) + dy) / Z;
      const r = X * X + Y * Y,
        g = f * (1 + k1 * r + k2 * r * r),
        seed = i * 16 + j * 4 + n;
      corners_px[(n + shift) % 4] = [
        width / 2 + X * g + noise * Math.sin(seed * 2.18),
        height / 2 + Y * g + noise * Math.cos(seed * 1.93),
      ];
    }
    return { id: j + 4, corners_px };
  });
  return { width, height, format, markers, shift };
}
const samples = (o) => Array.from({ length: 16 }, (_, i) => frame(i, o));
for (const format of ["A3", "A4"])
  test(format + " 斜视多姿态、四种循环角序、保留四帧验证、单靶重拟合", () => {
    const p = calibrateCamera(samples({ format, noise: 0.04 }));
    assert.equal(p.trainCount, 12);
    assert.equal(p.validationCount, 4);
    assert(p.validationRms < 0.1);
    assert(Math.abs(p.fx - 2600) < 4);
    assert(Math.abs(p.k1 + 0.12) < 0.004);
    assert(Math.abs(p.k2 - 0.035) < 0.015);
    const { rms, H } = applyCamera(frame(21, { format }), p);
    assert(rms < 0.1);
    assert.equal(H[2][2], 1);
  });
test("拒绝重复、纯平移、覆盖不足、镜头不一致、留出片段损坏", () => {
  assert.throws(() => calibrateCamera(samples().slice(0, 3)));
  assert.throws(() => calibrateCamera(Array(12).fill(frame(0))));
  assert.throws(() => calibrateCamera(samples({ flat: true })));
  assert.throws(() => calibrateCamera(samples({ small: true })));
  const clips = samples();
  clips[7].markers[1].corners_px[2][0] += 30;
  assert.throws(() => calibrateCamera(clips), /留出/);
  const frames = samples();
  frames[2].width++;
  assert.throws(() => calibrateCamera(frames), /分辨率/);
});
test("无畸变恢复，拒绝不兼容配置、混纸、四角缺失和非有限观测", () => {
  const p = calibrateCamera(samples({ k1: 0, k2: 0 }));
  assert(Math.abs(p.k1) < 1e-6);
  assert(Math.abs(p.fx - 2600) < 0.01);
  for (const changed of [
    { width: 100 },
    { fx: 0 },
    { k2: NaN },
    { k1: -0.6, k2: -0.5 },
  ])
    assert.throws(() => applyCamera(frame(2), { ...p, ...changed }));
  const v = frame(2);
  v.markers[2].id = 2;
  assert.throws(() => applyCamera(v, p));
  v.markers[2].id = 6;
  v.markers[1].corners_px[1][0] = NaN;
  assert.throws(() => applyCamera(v, p));
  v.markers.pop();
  assert.throws(() => applyCamera(v, p));
});
