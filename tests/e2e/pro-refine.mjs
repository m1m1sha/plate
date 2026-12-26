import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(
  new URL("../../web/package.json", import.meta.url),
);
const { chromium } = require("playwright");
await import("../../web/lib/target-generator.ts");
const { layout } = await import("./pro-layout.cjs");
const geometry = process.argv.includes("--geometry");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.EDGE_PATH ? { executablePath: process.env.EDGE_PATH } : {}),
});
try {
  const page = await browser.newPage({ offline: true });
  await page.goto(new URL("../../web/dist/plate.html", import.meta.url).href);
  await page.waitForFunction(() =>
    document.querySelector("#wasmPill")?.textContent.includes("就绪"),
  );

  await page.addScriptTag({
    path: fileURLToPath(new URL("./pro-refine.js", import.meta.url)),
  });
  const distinct = await page.evaluate(async () => {
    const image = new Image();
    image.src = "data:image/svg+xml;base64," + btoa(PlateTargets.svg("A4"));
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 1050;
    canvas.height = 700;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 1050, 700);
    for (const x of [30, 580]) ctx.drawImage(image, x, 40, 420, 594);
    const result = JSON.parse(
      window.wasm_bindgen.analyze_rgba(
        ctx.getImageData(0, 0, 1050, 700).data,
        1050,
        700,
        null,
      ),
    );
    return {
      ids: result.markers.map((m) => m.id).sort(),
      error: result.layout_error,
      hasSolution: !!result.multitarget,
    };
  });
  assert.deepEqual(distinct.ids, [0, 0, 1, 1, 2, 2, 3, 3]);
  assert.match(distinct.error, /E006/);
  assert.equal(distinct.hasSolution, false);
  console.log("two sheets: 8 detections, blocked ambiguous layout");
  const baseline = new Map();
  const stats = (a) => {
    const b = a.slice().sort((x, y) => x - y);
    return [
      Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length),
      b[Math.ceil(0.95 * a.length) - 1],
      b.at(-1),
    ].map((x) => +x.toFixed(4));
  };
  for (const fmt of ["A4", "A3"])
    for (const kind of ["plain", "sparse", "grid"]) {
      const design = layout(fmt, kind);
      design.points = layout(fmt, "sparse").points;
      const { results: scores, frames } = await page.evaluate(
        async ({ w, h, points, svg, r, fmt, collect }) => {
          const img = new Image();
          img.src = "data:image/svg+xml;base64," + btoa(svg);
          await img.decode();
          const canvas = document.createElement("canvas"),
            ctx = canvas.getContext("2d", { willReadFrequently: true });
          const results = [],
            frames = [];
          for (const scale of [1, 2, 4])
            for (const angle of [0, 13, 90])
              for (const blur of [0, 0.8])
                for (const tilt of [false, true])
                  for (const [dx, dy] of [
                    [0.31, -0.17],
                    [-0.43, 0.26],
                    [0.08, 0.48],
                    [0, 0],
                  ]) {
                    const d = Math.ceil(Math.hypot(w, h) * scale) + 20;
                    canvas.width = canvas.height = d;
                    ctx.fillStyle = "white";
                    ctx.fillRect(0, 0, d, d);
                    ctx.translate(d / 2 + dx, d / 2 + dy);
                    ctx.rotate((angle * Math.PI) / 180);
                    ctx.scale(scale, scale);
                    if (tilt) ctx.transform(0.91, 0.05, 0.08, 0.79, 0, 0);
                    ctx.translate(-w / 2, -h / 2);
                    ctx.filter = blur ? `blur(${blur}px)` : "none";
                    ctx.drawImage(img, 0, 0, w, h);
                    const data = ctx.getImageData(0, 0, d, d).data;
                    const result = JSON.parse(
                      window.wasm_bindgen.analyze_rgba(data, d, d, null),
                    );
                    const ids = result.markers
                      .map((m) => m.id)
                      .sort((a, b) => a - b);

                    const H = result.multitarget?.plane_to_image;
                    if (
                      !H ||
                      ids.join() !== "0,1,2,3" ||
                      result.paper?.format !== fmt ||
                      result.paper.ambiguous
                    ) {
                      results.push({
                        failed: true,
                        scale,
                        angle,
                        blur,
                        tilt,
                        dx,
                        dy,
                        ids,
                        duplicates: result.markers
                          .filter((m, i, a) =>
                            a.some((n, j) => j !== i && n.id === m.id),
                          )
                          .map((m) => [
                            m.id,
                            m.hamming_distance,
                            ...m.corners_px.flat().map((v) => +v.toFixed(3)),
                          ]),
                      });
                      continue;
                    }
                    const predicted = globalThis.refineCrosses(
                      data,
                      d,
                      d,
                      H,
                      points,
                      r,
                    );
                    const truth = ctx.getTransform();
                    if (collect)
                      frames.push({
                        markers: result.markers,
                        shift: result.multitarget.sheets[0].cyclic_shift,
                        aux: predicted.map((o) => o.integrated),
                        H,
                        truth: [
                          truth.a,
                          truth.b,
                          truth.c,
                          truth.d,
                          truth.e,
                          truth.f,
                        ],
                      });
                    for (const [
                      i,
                      { pred, refined, integrated },
                    ] of predicted.entries()) {
                      const p = truth.transformPoint({
                        x: points[i][0],
                        y: points[i][1],
                      });
                      const error = ([x, y]) =>
                        Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y);
                      results.push({
                        scale,
                        initial: error(pred),
                        area: integrated ? error(integrated) : null,
                        final: refined ? error(refined) : null,
                      });
                    }
                  }
          return { results, frames };
        },
        { ...design, fmt, collect: geometry && kind !== "plain" },
      );
      const valid = scores.filter((s) => s.final != null && s.area != null);
      const failures = scores.filter((s) => s.failed).length;
      console.log(
        JSON.stringify({
          fmt,
          kind,
          failures,
          missed: scores.filter((s) => s.failed),
          accepted: valid.length,
          midCount: scores.filter((s) => s.final != null).length,
          areaCount: scores.filter((s) => s.area != null).length,
          area: valid.length ? stats(valid.map((s) => s.area)) : null,
          before: valid.length ? stats(valid.map((s) => s.initial)) : null,
          after: valid.length ? stats(valid.map((s) => s.final)) : null,
          byScale: [1, 2, 4].map(
            (k) => valid.filter((s) => s.scale === k).length,
          ),
        }),
      );
      const misses = scores.filter((s) => s.failed);
      if (kind === "plain") baseline.set(fmt, misses);
      else
        assert.deepEqual(
          misses,
          baseline.get(fmt),
          "Pro 版与普通版前端检出差异",
        );
      assert.equal(scores.length + 24 * failures, 3600);
      assert.equal(failures, 0, "出现非唯一标记、纸型或单应求解错误");
      if (kind === "plain")
        assert(!scores.some((s) => s.final != null || s.area != null));
      else assert(valid.length >= 3420);
      if (geometry && kind !== "plain") {
        const { evaluateGeometry } = await import("./pro-geometry.mjs");
        evaluateGeometry(fmt, kind, frames, design);
      }
    }
} finally {
  await browser.close();
}
