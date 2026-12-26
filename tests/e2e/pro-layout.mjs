import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(
  new URL("../../web/package.json", import.meta.url),
);
const { chromium } = require("playwright");
await import("../../web/lib/target-generator.ts");
const { layout } = await import("./pro-layout.cjs");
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
  for (const fmt of ["A4", "A3"])
    for (const kind of ["plain", "sparse", "grid"]) {
      const design = layout(fmt, kind);
      assert.deepEqual(design, layout(fmt, kind));
      assert.equal(
        design.svg.split("<g fill=")[0].replace("</svg>", ""),
        globalThis.PlateTargets.svg(fmt).replace("</svg>", ""),
      );
      assert.equal(design.points.length, kind === "plain" ? 0 : 25);
      const scores = await page.evaluate(
        async ({ w, h, points, svg, r, fmt }) => {
          const img = new Image();
          img.src = "data:image/svg+xml;base64," + btoa(svg);
          await img.decode();
          const canvas = document.createElement("canvas"),
            ctx = canvas.getContext("2d", { willReadFrequently: true });
          const results = [];
          for (const scale of [1, 2, 4])
            for (const angle of [0, 13, 90])
              for (const blur of [0, 0.8])
                for (const tilt of [false, true]) {
                  const d = Math.ceil(Math.hypot(w, h) * scale) + 20;
                  canvas.width = canvas.height = d;
                  ctx.fillStyle = "white";
                  ctx.fillRect(0, 0, d, d);
                  ctx.translate(d / 2, d / 2);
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
                  function sample(x, y) {
                    const p = ctx.getTransform().transformPoint({ x, y });
                    return data[4 * (Math.floor(p.y) * d + Math.floor(p.x))];
                  }
                  let visible = 0;
                  for (const [x, y] of points) {
                    const t = r / 2;
                    const contrast =
                      Math.min(sample(x - t, y + t), sample(x + t, y - t)) -
                      Math.max(sample(x - t, y - t), sample(x + t, y + t));
                    if (contrast >= 100) visible++;
                  }
                  results.push({
                    scale,
                    angle,
                    blur,
                    tilt,
                    visible,
                    ids,
                    ok:
                      ids.join() === "0,1,2,3" &&
                      result.paper?.format === fmt &&
                      !result.paper.ambiguous &&
                      !!result.multitarget?.plane_to_image,
                  });
                }
          return results;
        },
        { ...design, fmt },
      );
      const failures = scores.filter((x) => !x.ok);
      console.log(
        fmt,
        kind,
        scores.length - failures.length,
        "/",
        scores.length,
        "contrast",
        scores.reduce((n, s) => n + s.visible, 0),
        "/",
        scores.length * design.points.length,
        JSON.stringify(failures.slice(0, 3)),
      );
      if (
        failures.length ||
        scores.some((x) => x.visible !== design.points.length)
      )
        process.exitCode = 1;
    }
} finally {
  await browser.close();
}
