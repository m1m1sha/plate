import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { fixtures } from "./rectify-fixtures.mjs";
const { chromium } = createRequire(
  new URL("../../web/package.json", import.meta.url),
)("playwright");
const lab = new URL("../../target/rectify-lab/web/", import.meta.url);
const browser = await chromium.launch({
  headless: true,
  ...(process.env.EDGE_PATH ? { executablePath: process.env.EDGE_PATH } : {}),
  args: ["--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage({ offline: true });
  await page.goto(new URL("../../web/dist/plate.html", import.meta.url).href);
  await page.waitForFunction(
    () =>
      window.PlateWorkbench &&
      document.querySelector("#wasmPill").textContent.includes("就绪"),
  );
  await page.addScriptTag({
    path: fileURLToPath(new URL("plate_wasm.js", lab)),
  });
  const buf = await readFile(new URL("plate_wasm_bg.wasm", lab));
  const totals = await page.evaluate(
    async ({ encoded, cases }) => {
      const bytes = (s) => Uint8Array.from(atob(s), (v) => v.charCodeAt(0));
      const api = await rectifyLab({ module_or_path: bytes(encoded) });
      if (window.wasm_bindgen.RectifyLab) throw Error("实验绑定污染默认构建");
      const now = () => performance.now();
      window.compareRasters = (data, grids, reps) => {
        const [w, h] = grids[0];
        let start = now();
        const session = new rectifyLab.RectifyLab(w, h, data);
        const upload = now() - start;
        const records = [];
        try {
          for (let j = 0; j < reps; j++)
            for (const params of grids) {
              const [width, height, minX, minY, maxX, maxY, mmPerPx, maxSide] =
                  params,
                [fx, fy, cx, cy, k1, k2, p1, p2] = params.slice(18);
              const opts = {
                sourceCanvas: { width, height },
                data,
                bounds: { minX, minY, maxX, maxY },
                mmPerPx,
                maxSide,
                H: [8, 11, 14].map((i) => params.slice(i, i + 3)),
                ...(params[17]
                  ? { cam: { fx, fy, cx, cy }, dist: { k1, k2, p1, p2 } }
                  : {}),
              };
              let ts, compute, copy, out, r, meta;
              const js = () => {
                start = now();
                r = PlateTemplateExtract.rectify(opts);
                ts = now() - start;
              };
              const wasm = () => {
                start = now();
                meta = session.sample(new Float64Array(params));
                compute = now() - start;
                start = now();
                out = [session.gray(), session.valid(), session.tint()];
                copy = now() - start;
              };
              if (j % 2) {
                wasm();
                js();
              } else {
                js();
                wasm();
              }
              const expected = [r.w, r.h, ...r.origin, r.mmPerPx];
              if (meta.length !== 5 || expected.some((v, i) => v !== meta[i]))
                throw Error("grid");
              const diffs = out.map((a, k) => {
                let count = 0;
                const b = [r.gray, r.valid, r.tint][k];
                if (a.length !== b.length) throw Error("length");
                for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++;
                return count;
              });
              records.push({
                j,
                maxSide,
                ts,
                compute,
                copy,
                pixels: r.w * r.h,
                diffs,
              });
            }
          return { upload, records, memory: api.memory.buffer.byteLength };
        } finally {
          session.free();
        }
      };
      const results = cases.map(
        (c) => window.compareRasters(bytes(c.data), [c.params], 1).records[0],
      );
      return {
        cases: results.length,
        pixels: results.reduce((s, r) => s + r.pixels, 0),
        diffs: results.filter((r) => r.diffs.some(Boolean)),
      };
    },
    { encoded: buf.toString("base64"), cases: fixtures() },
  );
  console.log(JSON.stringify(totals));
  assert.equal(totals.cases, 64);
  assert.equal(totals.pixels, 2009919);
  assert.deepEqual(totals.diffs, []);
  if (process.argv.includes("--local"))
    for (const name of [
      "20261223_133807",
      "20261223_134416",
      "20261223_142044",
      "20261223_144932",
      "20261224_085546",
    ]) {
      await page.setInputFiles(
        "#photoInput",
        fileURLToPath(new URL(`../../images/IMG_${name}.jpg`, import.meta.url)),
      );
      await page.waitForFunction(
        () => PlateWorkbench.state.auto.outer.length >= 3,
      );
      const record = await page.evaluate(() => {
        const w = PlateWorkbench.state,
          v = w.nominalView ?? w,
          c = w.sourceCanvas,
          { width, height } = c,
          cam = v.cam,
          d = v.dist;
        const data = c.getContext("2d").getImageData(0, 0, width, height).data,
          b = v.imagePlaneBounds;
        const args = (bounds, step, limit) => [
          width,
          height,
          ...bounds,
          step,
          limit,
          ...v.H.flat(),
          Number(!!cam && !!d),
          cam?.fx ?? 0,
          cam?.fy ?? 0,
          cam?.cx ?? 0,
          cam?.cy ?? 0,
          d?.k1 ?? 0,
          d?.k2 ?? 0,
          d?.p1 ?? 0,
          d?.p2 ?? 0,
        ];
        const k = w.res.printScale?.factor ?? 1,
          ky = w.res.printScale?.factorY ?? k,
          px = w.auto.outer.map((e) => e[0][0] / k),
          py = w.auto.outer.map((e) => e[0][1] / ky);
        const coarse = args([b.minX, b.minY, b.maxX, b.maxY], 0.5, 1250);
        const coarseStep =
          0.5 *
          Math.max(
            1,
            Math.ceil((b.maxX - b.minX) / 0.5) / 1250,
            Math.ceil((b.maxY - b.minY) / 0.5) / 1250,
          );
        const pad = 16 * coarseStep;
        const detail = args(
          [
            Math.min(...px) - pad,
            Math.min(...py) - pad,
            Math.max(...px) + pad,
            Math.max(...py) + pad,
          ],
          coarseStep / 2,
          2500,
        );
        return window.compareRasters(
          new Uint8Array(data.buffer),
          [coarse, detail],
          4,
        );
      });
      console.log(JSON.stringify(record));
      assert(record.records.every((r) => r.diffs.every((n) => n === 0)));
      await page.click("#wbCloseBtn");
      await page.waitForFunction(() => !PlateWorkbench.state.H);
    }
} finally {
  await browser.close();
}
