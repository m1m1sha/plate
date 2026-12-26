import assert from "node:assert/strict";
import { PlateProject } from "../../web/lib/project-io.ts";
import { createRequire } from "node:module";
import { syntheticImage, download } from "./fixture-images.mjs";
const root = new URL("../../", import.meta.url);
const { chromium } = createRequire(new URL("web/package.json", root))(
  "playwright",
);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.EDGE_PATH || undefined,
  args: ["--enable-unsafe-swiftshader"],
});
const errors = [];
async function open(trial, mode = "normal") {
  const page = await browser.newPage({
    offline: true,
    viewport: { width: 1600, height: 1100 },
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(
    new URL((trial ? "target/peaks-ui/" : "web/") + "dist/plate.html", root)
      .href,
  );
  await page.waitForFunction(
    () =>
      window.PlateWorkbench &&
      document.querySelector("#wasmPill").textContent.includes("就绪"),
  );
  assert.equal(
    await page.evaluate(
      () => typeof window.wasm_bindgen.peaks_lab === "function",
    ),
    trial,
  );
  await page.selectOption("#printMode", "measured", { force: true });
  await page.evaluate((mode) => {
    const x = document.querySelector("#printedSpan");
    x.value = "150";
    x.dispatchEvent(new Event("input", { bubbles: true }));
    const send = Worker.prototype.postMessage;
    let compiled;
    window.moduleCount = 0;
    window.shared = true;
    Worker.prototype.postMessage = function (msg, ...rest) {
      if (msg?.pixels && msg.module) compiled = msg.module;
      if (msg?.input?.rgba) {
        if (msg.module) {
          moduleCount++;
          shared &&= msg.module === compiled;
          if (mode === "missing")
            msg = {
              ...msg,
              module: new WebAssembly.Module(
                Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0),
              ),
            };
          if (mode === "reject")
            return send.call(this, { ...msg, invalid: () => {} }, ...rest);
        }
        if (window.hold) {
          window.hold = false;
          const fn = this.onmessage;
          this.onmessage = (event) => {
            window.releaseLate = () => fn.call(this, event);
          };
        }
      }
      return send.call(this, msg, ...rest);
    };
  }, mode);
  return page;
}
async function fixtures(page) {
  const base = await syntheticImage(page);
  const images = await page.evaluate(async (raw) => {
    const img = new Image();
    img.src = "data:image/png;base64," + raw;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext("2d");
    return [4, 7, 10].map((width, i) => {
      ctx.drawImage(img, 0, 0);
      ctx.fillStyle = "#c6d7e1";
      ctx.fillRect(1150, 150, 905, 1250);
      ctx.strokeStyle = "#101515";
      ctx.lineWidth = width;
      function line(x, y, X, Y) {
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(X, Y);
        ctx.stroke();
      }
      line(1180, 300, 1770, 300);
      line(1950, 250, 1950, 1310);
      line(1180, 470, 1770, 920);
      for (let j = 0; j <= i * 2; j++)
        line(1180, 1040 + j * 70, 1770, 1040 + j * 70);
      return c.toDataURL().split(",")[1];
    });
  }, base.buffer.toString("base64"));
  return images.map((s, i) => ({
    ...base,
    name: `stroke-${i}.png`,
    buffer: Buffer.from(s, "base64"),
  }));
}
async function load(page, file, route) {
  const before = await page.evaluate(
    () => PlateWorkbench.templateStats().completed,
  );
  await page.setInputFiles("#photoInput", file);
  await page.waitForFunction(
    ({ name, before }) => {
      const s = PlateWorkbench.templateStats();
      return (
        PlateWorkbench.state.fileName === name &&
        s.completed > before &&
        !s.pending &&
        PlateWorkbench.state.auto.outer.length >= 3
      );
    },
    { name: file.name, before },
  );
  const result = await snapshot(page);
  assert.equal(result.stats.peakRoute, route);
  assert.equal(result.stats.fallbacks, 0);
  assert(result.shared);
  return result;
}
const snapshot = (page) =>
  page.evaluate(() => {
    const w = PlateWorkbench.state,
      a = w.auto;
    return {
      geometry: [a.outer, a.inner, a.sizeMm],
      stats: PlateWorkbench.templateStats(),
      shared,
      moduleCount,
      cancelled: PlateWorkbench.templateStats().cancelled,
    };
  });
async function closePhoto(page) {
  await page.click("#wbCloseBtn");
  await page.waitForFunction(
    () => !PlateWorkbench.state.H && !PlateWorkbench.state.sourceFile,
  );
}
try {
  const a = await open(false),
    b = await open(true),
    files = await fixtures(a);
  const refs = [];
  for (const f of files) {
    const baseline = await load(a, f, "ts"),
      dual = await load(b, f, "peaks");
    assert.equal(baseline.moduleCount, 0);
    assert.equal(dual.moduleCount, 1);
    assert.deepEqual(dual.geometry, baseline.geometry);
    const lines = baseline.geometry[1];
    const detected = lines.map(([[x, y], [X, Y]]) => ({
      angle: ((Math.atan2(Y - y, X - x) * 180) / Math.PI + 180) % 180,
      length: Math.hypot(Y - y, X - x),
    }));
    const index = refs.length;
    const expected = [
      [90, 265],
      [37.33, 185.5],
      ...Array(2 + index * 2).fill([0, 147.5]),
    ];
    const remaining = [...detected];
    let hits = 0;
    for (const [angle, length] of expected) {
      const k = remaining.findIndex((s) => {
        const diff = Math.abs(s.angle - angle);
        return (
          Math.min(diff, 180 - diff) < 3 && Math.abs(s.length - length) < 8
        );
      });
      if (k >= 0) {
        hits++;
        remaining.splice(k, 1);
      }
    }
    assert(
      hits >= [4, 2, 1][index],
      `coverage regression: ${hits}/${expected.length}`,
    );
    console.log(
      f.name,
      `direction/length matches ${hits}/${expected.length}, unmatched outputs ${remaining.length}`,
    );
    console.log(
      f.name,
      lines.map(([[x, y], [X, Y]]) => [
        Math.round((Math.atan2(Y - y, X - x) * 180) / Math.PI),
        Math.round(Math.hypot(Y - y, X - x)),
      ]),
    );
    const dxf = await download(a, "#wbDxfBtn", ".dxf");
    assert(dxf.equals(await download(b, "#wbDxfBtn", ".dxf")));
    refs.push({ geometry: baseline.geometry, dxf });
    await closePhoto(a);
    await closePhoto(b);
  }
  for (const [source, dest] of [
    [a, b],
    [b, a],
  ]) {
    await load(source, files[0], source === a ? "ts" : "peaks");
    const project = await download(source, "#projectSave", ".plate");
    await source.waitForFunction(() => !PlateStudio.busy());
    await closePhoto(source);
    const unpack = async (bytes) => PlateProject.unpack(new Blob([bytes]));
    const doc = await unpack(project);
    assert.equal(
      doc.meta.anchorHistory,
      undefined,
      "new batch inherited history",
    );
    const history = {
      version: 1,
      project: "project-01",
      labels: [["anchor-1", "原片关闭后保留"]],
      uses: [
        {
          id: "anchor-1",
          digest: "a".repeat(64),
          purpose: "registration",
          revision: 2,
          group: 7,
        },
      ],
    };
    const pack = async (h) =>
      Buffer.from(
        await (
          await PlateProject.pack(doc.rows, { ...doc.meta, anchorHistory: h })
        ).arrayBuffer(),
      );
    const annotated = await pack(history);
    const resave = async () => {
      const data = await download(dest, "#projectSave", ".plate");
      await dest.waitForFunction(() => !PlateStudio.busy());
      assert.deepEqual((await unpack(data)).meta.anchorHistory, history);
    };
    await dest.setInputFiles("#projectInput", {
      name: "cross.plate",
      mimeType: "application/octet-stream",
      buffer: annotated,
    });
    await dest.waitForFunction(
      () =>
        !PlateStudio.busy() &&
        !!PlateWorkbench.state.H &&
        document
          .querySelector("#projectStatus")
          .textContent.includes("项目已打开"),
    );
    assert.deepEqual((await snapshot(dest)).geometry, refs[0].geometry);
    assert(refs[0].dxf.equals(await download(dest, "#wbDxfBtn", ".dxf")));
    await resave();
    let asked = false;
    const deny = async (d) => {
      asked = true;
      await d.dismiss();
    };
    dest.on("dialog", deny);
    const broken = await pack({ ...history, labels: [] });
    await dest.setInputFiles("#projectInput", {
      name: "broken.plate",
      mimeType: "application/octet-stream",
      buffer: broken,
    });
    await dest.waitForFunction(
      () =>
        !PlateStudio.busy() &&
        document
          .querySelector("#projectStatus")
          .textContent.includes("锚点历史"),
    );
    dest.off("dialog", deny);
    assert(!asked);
    assert.deepEqual((await snapshot(dest)).geometry, refs[0].geometry);
    await resave();
    await closePhoto(dest);
  }
  for (const page of [a, b]) {
    const route = page === a ? "ts" : "peaks",
      start = await load(page, files[0], route);
    await page.evaluate(() => (window.hold = true));
    await page.click("#wbAutoExtractBtn");
    await page.waitForFunction(() => !!window.releaseLate);
    const switched = await load(page, files[1], route);
    await page.evaluate(() => {
      window.releaseLate();
      delete window.releaseLate;
    });
    assert.equal(switched.cancelled, start.cancelled + 1);
    assert.equal(switched.moduleCount, start.moduleCount + Number(page === b));
    assert.deepEqual((await snapshot(page)).geometry, refs[1].geometry);
    await closePhoto(page);
    await page.close();
  }
  for (const mode of ["missing", "reject"]) {
    const page = await open(true, mode);
    try {
      for (const i of [0, 2]) {
        const row = await load(page, files[i], "ts");
        assert(row.shared);
        assert.equal(row.moduleCount, 1);
        assert.deepEqual(row.geometry, refs[i].geometry);
        assert(refs[i].dxf.equals(await download(page, "#wbDxfBtn", ".dxf")));
        await closePhoto(page);
      }
    } finally {
      await page.close();
    }
  }
  console.log(
    "peak parity: cross-project, cancellation, restart, missing export and clone recovery OK",
  );
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
