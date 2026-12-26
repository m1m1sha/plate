export function fixtures() {
  let seed = 1234567;
  const rnd = () =>
    (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const cases = [];

  for (let i = 0; i < 64; i++) {
    const width = i === 0 ? 2 : 83 + (i % 13),
      height = 61 + (i % 17);
    const data = Buffer.alloc(width * height * 4);
    for (let k = 0; k < data.length; k++) data[k] = Math.floor(rnd() * 256);
    const bounds = {
      minX: i < 5 ? -0.5 : -8 * rnd(),
      minY: i < 5 ? -0.5 : -5 * rnd(),
      maxX: i === 4 ? 1 : width + 3,
      maxY: i === 4 ? 1 : height + 4,
    };
    const H =
      i < 5
        ? [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, [1, 1, 1e-9, -1, 1][i]],
          ]
        : [
            [0.7 + rnd() * 0.4, rnd() * 0.2, -2],
            [rnd() * 0.1, 0.9, 1],
            [(rnd() - 0.5) * 0.006, 0.0004, 1],
          ];
    const cam = {
      fx: width * 0.88,
      fy: height * 0.92,
      cx: width * 0.47,
      cy: height * 0.53,
    };
    const dist = { k1: -0.12, k2: 0.035, p1: 0.004, p2: -0.003 };
    const lens = i >= 5 && i % 2 === 0;
    const mmPerPx = i < 5 ? 1 : [0.2, 0.38, 0.5, 1.1][i % 4],
      maxSide = i < 5 ? 1400 : [37, 100, 256, 500, 1400][i % 5];
    const params = [
      width,
      height,
      ...Object.values(bounds),
      mmPerPx,
      maxSide,
      ...H.flat(),
      Number(lens),
      ...Object.values(cam),
      ...Object.values(dist),
    ];
    cases.push({ params, data: data.toString("base64") });
  }
  return cases;
}
