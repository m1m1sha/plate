import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PlateTemplateExtract } from "../../web/lib/template-extract.ts";
import { fixtures } from "./rectify-fixtures.mjs";
const parts = [Buffer.alloc(8)],
  cases = [];
for (const { params, data: encoded } of fixtures()) {
  const data = Buffer.from(encoded, "base64"),
    [width, height, minX, minY, maxX, maxY, mmPerPx, maxSide] = params;
  const bounds = { minX, minY, maxX, maxY },
    H = [8, 11, 14].map((i) => params.slice(i, i + 3)),
    lens = params[17];
  const [fx, fy, cx, cy, k1, k2, p1, p2] = params.slice(18),
    cam = { fx, fy, cx, cy },
    dist = { k1, k2, p1, p2 };
  assert.equal(params.length, 26);
  const header = Buffer.alloc(208);
  params.forEach((v, k) => header.writeDoubleLE(v, k * 8));
  parts.push(header, data);
  const expected = PlateTemplateExtract.rectify({
    sourceCanvas: { width, height },
    data,
    H,
    bounds,
    mmPerPx,
    maxSide,
    ...(lens ? { cam, dist } : {}),
  });
  cases.push(expected);
}
parts[0].writeBigUInt64LE(BigInt(cases.length));
const args = [
  "run",
  "--quiet",
  "--locked",
  "-p",
  "plate-core",
  "--example",
  "rectify_probe",
];
if (process.argv.includes("--release")) args.push("--release");
const bytes = execFileSync("cargo", args, {
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  input: Buffer.concat(parts),
  maxBuffer: 64 * 1024 * 1024,
});
let pos = 0,
  pixels = 0,
  valid = 0,
  negative = 0;
for (const [index, r] of cases.entries()) {
  for (const value of [r.w, r.h, ...r.origin, r.mmPerPx]) {
    assert.equal(bytes.readDoubleLE(pos), value, `grid ${index}`);
    pos += 8;
  }
  for (const key of ["gray", "valid", "tint"]) {
    for (const [i, value] of r[key].entries()) {
      const actual = key === "tint" ? bytes.readInt16LE(pos) : bytes[pos];
      pos += key === "tint" ? 2 : 1;
      if (value !== actual)
        assert.fail(`case ${index}, ${key}[${i}]: ${actual} != ${value}`);
      if (key === "valid") valid += value;
      if (key === "tint" && value < 0) negative++;
    }
  }
  pixels += r.w * r.h;
}
assert.equal(pos, bytes.length);
assert(valid > 0 && valid < pixels && negative > 0);
console.log({ cases: cases.length, pixels, valid, negative, bytes: pos });
