import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const lab = new URL("../../target/rectify-lab/web/", import.meta.url);
const { chromium } = createRequire(
  new URL("../../web/package.json", import.meta.url),
)("playwright");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.EDGE_PATH ? { executablePath: process.env.EDGE_PATH } : {}),
});
try {
  const page = await browser.newPage({ offline: true });
  await page.goto(new URL("../../web/dist/plate.html", import.meta.url).href);
  page.on("pageerror", (e) => console.error(e.message));
  await page.addScriptTag({
    path: fileURLToPath(new URL("plate_wasm.js", lab)),
  });
  const bytes = await readFile(new URL("plate_wasm_bg.wasm", lab));
  const result = await page.evaluate(async (data) => {
    await rectifyLab({
      module_or_path: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)),
    });
    const diag = 400,
      size = 2 * diag + 2,
      table = new Float64Array(360);
    for (let i = 0; i < 180; i++) {
      table[i * 2] = Math.cos((i * Math.PI) / 180);
      table[i * 2 + 1] = Math.sin((i * Math.PI) / 180);
    }
    let checked = 0,
      groups = 0;
    function check(flat) {
      const out = rectifyLab.vote_lab(flat, table, diag);
      if (out.length !== size * 180) throw Error("length");
      const ref = new Uint16Array(size);
      for (let i = 0; i < 180; i++) {
        ref.fill(0);
        const c = table[2 * i],
          s = table[2 * i + 1];
        for (let p = 0; p < flat.length; p += 3) {
          const x = flat[p],
            y = flat[p + 1],
            o = flat[p + 2];
          if (Math.abs(((i - o + 270) % 180) - 90) < 30)
            ref[Math.round(c * x + s * y) + diag]++;
        }
        for (let j = 0; j < size; j++) {
          if (out[i * size + j] !== ref[j])
            throw Error(`case ${groups}, angle ${i}, bin ${j}`);
          checked++;
        }
      }
      for (const min of [1, 25, 26, 117.5]) {
        const a = rectifyLab.peaks_lab(flat, table, diag, min),
          expected = [];
        for (let i = 0; i < 180; i++)
          for (let j = 1; j < size - 1; j++) {
            const k = i * size + j,
              n = out[k];
            if (n >= min * 0.48 && n >= out[k - 1] && n > out[k + 1])
              expected.push([i, j, n]);
          }
        const sorted = expected
          .sort((x, y) => y[2] - x[2])
          .slice(0, 1600)
          .flat();
        if (a.length !== sorted.length || sorted.some((v, j) => v !== a[j]))
          throw Error(`peak mismatch ${groups}:${min}`);
      }
      groups++;
    }
    check(new Float64Array());
    const edges = [];
    for (let o = -90; o <= 90; o++)
      for (const delta of [-1e-10, 0, 1e-10])
        if (Math.abs(o + delta) <= 90) edges.push(10, 57, o + delta);
    check(Float64Array.from(edges));
    const dense = new Float64Array(300000);
    let seed = 7321;
    const rand = () =>
      (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < dense.length; i += 3) {
      dense[i] = Math.floor(rand() * 220);
      dense[i + 1] = Math.floor(rand() * 220);
      dense[i + 2] = rand() * 180 - 90;
    }
    check(dense);
    check(new Float64Array(65537 * 3));
    table.fill(0);
    table[0] = -0.5;
    table[2] = 0.5;
    check(new Float64Array([1, 0, 0, 3, 0, 0]));
    return { checked, groups };
  }, bytes.toString("base64"));
  assert.equal(result.checked, 5 * 180 * 802);
  console.log(result);
} finally {
  await browser.close();
}
