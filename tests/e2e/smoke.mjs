// Run with `node ../tests/e2e/smoke.mjs` from web/. No photographs or fixture downloads.
import { projectInterrupt } from "./project-interrupt.mjs";
import { fusionLifecycle } from "./fusion-lifecycle.mjs";
import assert from "node:assert/strict";
import { textureCompat } from "./texture-compat.mjs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const web = fileURLToPath(new URL("../../web/", import.meta.url));
const { chromium } = createRequire(join(web, "package.json"))("playwright");
const dist =
  process.env.PLATE_PEAKS_LAB === "1"
    ? join(web, "../target/peaks-ui/dist")
    : join(web, "dist");
const site = join(dist, "site");
const prefix = "/plate/release/";
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
};
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  const name = pathname.slice(prefix.length);
  if (
    pathname.startsWith(prefix) &&
    /^[a-zA-Z0-9_-]+(?:[./-][a-zA-Z0-9_-]+)*$/.test(name) &&
    mime[extname(name)]
  ) {
    try {
      const bytes = await readFile(join(site, name));
      res.writeHead(200, { "Content-Type": mime[extname(name)] });
      return res.end(bytes);
    } catch (error) {
      console.error(error.message);
    }
  }
  res.writeHead(404).end();
});

import { syntheticImage, download } from "./fixture-images.mjs";
async function clickMM(page, x, y) {
  const [left, top] = await page.evaluate(
    ([x, y]) => {
      const rect = PlateWorkbench.state.glCanvas.getBoundingClientRect();
      const pt = PlateWorkbench.planeToScreen([x, y]);
      return [rect.left + pt[0], rect.top + pt[1]];
    },
    [x, y],
  );
  await page.mouse.click(left, top);
}

async function exercise(browser, mode, url) {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1100 },
    acceptDownloads: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    if (!r.ok() && r.status() !== 304) errors.push(`${r.status()} ${r.url()}`);
  });
  const localOrigin = new URL(url).origin;
  await context.route(/^https?:/, (route) => {
    const u = new URL(route.request().url());
    if (u.origin === localOrigin && u.pathname.startsWith(prefix))
      return route.continue();
    errors.push(`Unexpected request: ${u.href}`);
    return route.abort();
  });
  try {
    await page.goto(url);
    await page.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    if (mode === "offline")
      assert.equal(
        await page.locator("script[src],link[rel=stylesheet]").count(),
        0,
      );
    const pdf = await download(page, "#quickDownload", ".pdf");
    assert(pdf.subarray(0, 5).equals(Buffer.from("%PDF-")));
    await page.setInputFiles("#photoInput", await syntheticImage(page));
    await page.waitForFunction(
      () => PlateWorkbench.state.ready && !!PlateWorkbench.state.H,
    );
    const details = await page.evaluate(() => {
      const { res, auto } = PlateWorkbench.state;
      return {
        ids: res.markers.map((m) => m.id).sort(),
        format: res.paper.format,
        worker: PlateWorkbench.scanStats(),
        outer: auto.outer.length,
        size: auto.sizeMm,
      };
    });
    console.log(mode, details);
    assert.deepEqual(details.ids, [0, 1, 2, 3]);
    assert.equal(details.format, "A4");
    const version = JSON.parse(
      await readFile(join(web, "package.json"), "utf8"),
    ).version;
    assert.equal(
      await page.locator("#plateVersion").textContent(),
      `PLATE v${version}`,
    );
    assert(
      (await page.locator("#wasmPill").textContent()).includes(`v${version}`),
    );
    assert(
      details.worker.completed >= 1 && details.worker.fallbacks === 0,
      JSON.stringify(details.worker),
    );
    assert.equal(
      await page.evaluate(() => PlateWorkbench.templateStats().completed),
      1,
    );
    assert(details.outer >= 4, "No sheet boundary detected");
    assert(
      Math.abs(Math.max(...details.size) - 500) < 4 &&
        Math.abs(Math.min(...details.size) - 350) < 4,
      "Unexpected synthetic dimensions",
    );
    const first = page.locator("tr[data-edge='0'] input");
    assert.equal(
      await page.evaluate(() => PlateWorkbench.state.res.selfcal_status),
      "insufficient_sheets",
    );
    assert.equal(
      await page.evaluate(() => PlateWorkbench.state.res.selfcal_error),
      null,
    );
    assert(
      !(await page.locator("#resultGrid").textContent()).includes("E004_ANGLE"),
    );
    await page.locator("#dimensionCheck summary").click();
    const probe = () =>
      page.evaluate(() => {
        const w = PlateWorkbench.state;
        return { edges: w.auto.outer, H: w.H, checks: w.auto.audit?.checks };
      });
    const initial = await probe();
    const distance = ([a, b]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    assert.equal(
      await page.locator("tr[data-edge]").count(),
      initial.edges.length,
    );
    await page.evaluate(() =>
      document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
    );
    if (mode === "offline") {
      const originalLength = distance(initial.edges[0]);
      await page.uncheck("#dimensionLinked");
      await page.fill("#dimensionTarget", String(originalLength - 0.05));
      await page.click("#dimensionPreview");
      assert.deepEqual((await probe()).edges, initial.edges);
      await page.click("#dimensionApply");
      const opened = await probe();
      assert(
        Math.abs(distance(opened.edges[0]) - originalLength + 0.05) < 1e-6,
      );
      assert.match(await page.textContent("#outlineReport"), /未连接端点/);
      assert.equal(
        await page.locator("tr[data-edge]").count(),
        initial.edges.length,
      );
      await first.fill(String(distance(opened.edges[0]) * 1.001));
      await page.locator("tr[data-edge='0'] select").selectOption("fit");
      await page.click("#outlinePreview");
      assert.match(
        await page.textContent("#outlineComparison"),
        /无独立核对项/,
      );
      assert(await page.isHidden("#outlineAcceptRisk"));
      await page.click("#outlineApply");
      assert(
        Math.abs(
          distance((await probe()).edges[0]) / distance(opened.edges[0]) -
            1.001,
        ) < 1e-7,
      );
      await page.click("#wbUndoBtn");
      await page.click("#outlineClear");
      await page.click("#outlineRepair");
      await page.click("#outlineRepairCancel");
      assert.deepEqual((await probe()).edges, opened.edges);
      await page.click("#outlineRepair");
      await page.click("#outlineRepairApply");
      assert.match(await page.textContent("#outlineReport"), /已闭合/);
      await page.click("#wbUndoBtn");
      assert.deepEqual((await probe()).edges, opened.edges);
      await page.click("#wbUndoBtn");
      assert.deepEqual((await probe()).edges, initial.edges);
    }
    await page.evaluate(() =>
      document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
    );
    const [a, b] = initial.edges[0];
    await clickMM(page, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    assert(await first.evaluate((n) => document.activeElement === n));
    await first.fill(String(distance(initial.edges[0]) * 1.01));
    await page.locator("tr[data-edge='0'] select").selectOption("fit");
    await page.click("#outlineAdd");
    await page.locator("tr[data-diagonal] input").fill("610");
    assert(
      (await page.locator("#verifiedDelta").textContent()).includes(
        "独立核对 1 项",
      ),
    );
    await page.click("#outlinePreview");
    assert.deepEqual((await probe()).edges, initial.edges);
    assert.match(
      await page.textContent("#outlineComparison"),
      /变差 1 项.*新增超限 1 项/,
    );
    assert(await page.isDisabled("#outlineApply"));
    await page.check("#outlineAcceptRisk");
    assert(await page.isEnabled("#outlineApply"));
    await page.click("#outlineCancel");
    assert(await page.isDisabled("#outlineApply"));
    assert(await page.isHidden("#outlineComparison"));
    await page.click("#outlinePreview");
    assert(await page.isDisabled("#outlineApply"));
    assert(!(await page.isChecked("#outlineAcceptRisk")));
    await page.check("#outlineAcceptRisk");
    await page.click("#outlineApply");
    assert(await page.locator("tr[data-edge='0'] select").isDisabled());
    const adjusted = await probe();
    assert(
      Math.abs(
        distance(adjusted.edges[0]) / distance(initial.edges[0]) - 1.01,
      ) < 1e-7,
    );
    assert(Math.abs(adjusted.H[0][0] * 1.01 - initial.H[0][0]) < 1e-7);
    await page.click("#wbUndoBtn");
    assert.deepEqual((await probe()).edges, initial.edges);
    await page.click("#wbRedoBtn");
    assert.deepEqual(await probe(), adjusted);
    await page.locator("#dimensionCheck summary").click();
    await page.locator("[data-tool=inner]").click();
    await page.evaluate(() =>
      document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
    );
    await clickMM(page, 260, 120);
    await clickMM(page, 360, 120);
    await page.keyboard.press("Escape");
    const line = () =>
      page.evaluate(() => PlateWorkbench.state.segments.inner.at(-1)?.points);
    const original = await line();
    assert.equal(original?.length, 2);
    await page.fill("#wbExtendMm", "20");
    await page.locator("[data-tool=extend]").click();
    await page.evaluate(() =>
      document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
    );
    await clickMM(page, 350, 120);
    const edited = await line();
    assert(Math.abs(edited[1][0] - original[1][0] - 20) < 0.1);
    await page.click("#wbUndoBtn");
    assert.deepEqual(await line(), original);
    await page.click("#wbRedoBtn");
    assert.deepEqual(await line(), edited);
    // Draw a boundary, trim the excess, then undo the trim.
    await page.locator("[data-tool=inner]").click();
    await page.evaluate(() =>
      document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
    );
    await clickMM(page, 370, 80);
    await clickMM(page, 370, 180);
    await page.keyboard.press("Escape");
    const boundary = await line();
    const tool = async (kind) => {
      await page.locator(`[data-tool="${kind}"]`).click();
      await page.evaluate(() =>
        document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
      );
    };
    const stroke = () =>
      page.evaluate(() => PlateWorkbench.state.segments.inner.at(-2)?.points);
    await tool("trim");
    await clickMM(page, 370, 90);
    await clickMM(page, 377, 120);
    const cut = await stroke();
    assert(Math.abs(cut[1][0] - boundary[0][0]) < 0.5);
    await page.click("#wbUndoBtn");
    assert.deepEqual(await stroke(), edited);
    const dxf = await download(page, "#wbDxfBtn", ".dxf");
    assert.match(dxf.toString(), /\nINNER\n/);
    assert(dxf.toString().includes(edited[1][0].toFixed(4)));
    const png = await download(page, "#wbPngBtn", ".png");
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const project = await download(page, "#projectSave", ".plate");
    assert.equal(project.subarray(0, 8).toString(), "PLATE01\n");
    await page.waitForFunction(() => !PlateStudio.busy());
    await page.click("#wbCloseBtn");
    await page.locator("#wbCloseDialog").waitFor({ state: "visible" });
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "wbCloseCancel",
    );
    await page.keyboard.press("Escape");
    await page.locator("#wbCloseDialog").waitFor({ state: "hidden" });
    assert.deepEqual(await stroke(), edited);
    await page.click("#wbCloseBtn");
    await page.click("#wbCloseDiscard");
    await page.waitForFunction(
      () =>
        !PlateWorkbench.state.H &&
        !PlateWorkbench.state.sourceFile &&
        document.querySelector("#workbenchSection").hidden,
    );
    await page.setInputFiles("#projectInput", {
      name: "round-trip.plate",
      mimeType: "application/octet-stream",
      buffer: project,
    });
    await page.waitForFunction(
      () =>
        !PlateStudio.busy() &&
        !!PlateWorkbench.state.H &&
        document
          .querySelector("#projectStatus")
          .textContent.includes("项目已打开"),
    );
    assert.deepEqual(await stroke(), edited);
    assert.deepEqual(await line(), boundary);
    assert.deepEqual(await probe(), adjusted);
    if (mode === "http") {
      // 重新载入的工程中操作后，保存失败不得误关闭当前图。
      await page.click("#wbRotateBtn");
      await page.click("#wbCloseBtn");
      await page.locator("#wbCloseDialog").waitFor({ state: "visible" });
      await page.evaluate(() => {
        window.previousOpen = IDBFactory.prototype.open;
        IDBFactory.prototype.open = () => {
          throw Error("unavailable");
        };
      });
      await page.click("#wbCloseSave");
      await page.waitForFunction(
        () => !document.querySelector("#wbCloseSave").disabled,
      );
      assert(await page.locator("#wbCloseDialog").isVisible());
      assert(await page.evaluate(() => !!PlateWorkbench.state.H));
      await page.evaluate(() => {
        IDBFactory.prototype.open = window.previousOpen;
      });
      await page.click("#wbCloseSave");
      await page.waitForFunction(
        () =>
          !PlateWorkbench.state.H &&
          !document.querySelector("#wbCloseDialog").open,
      );
    }
    if (mode === "http") {
      await page.setInputFiles("#photoInput", await syntheticImage(page));
      await page.waitForFunction(
        () =>
          document.querySelector("#wbSaveState").dataset.status === "restored",
      );
      await page.click("#wbCloseBtn");
      await page.waitForFunction(
        () =>
          !PlateWorkbench.state.H &&
          !document.querySelector("#wbCloseDialog").open,
      );
    }
    if (mode === "offline") {
      await page.locator("#dimensionCheck summary").click();
      await page.getByText("重置外框尺度校正", { exact: true }).click();
      const restored = await probe();
      assert(
        Math.abs(distance(restored.edges[0]) - distance(initial.edges[0])) <
          1e-6,
      );
      await page.click("#wbUndoBtn");
      assert.deepEqual(await probe(), adjusted);
      await page.click("#wbCloseBtn");
      if (await page.locator("#wbCloseDialog").isVisible())
        await page.click("#wbCloseDiscard");
      await page.click("#cameraOpen");
      const profile = {
        name: "Synthetic",
        width: 2200,
        height: 1600,
        fx: 1800,
        fy: 1800,
        cx: 1100,
        cy: 800,
        k1: 0,
        k2: 0,
        p1: 0,
        p2: 0,
      };
      await page.setInputFiles("#cameraImportFile", {
        name: "test.platecam",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify({ version: 1, profile })),
      });
      await page.waitForFunction(
        () => document.querySelector("#cameraSelect").selectedIndex > 0,
      );
      await page.click("#cameraApply");
      if (await page.locator("#cameraPanel").isVisible())
        await page.click("#cameraClose");
      await page.setInputFiles("#photoInput", await syntheticImage(page));
      await page.waitForFunction(
        () =>
          PlateWorkbench.state.res?.cameraFit ||
          document.querySelector("#photoFeedback").classList.contains("error"),
      );
      assert(
        await page.evaluate(
          () => PlateWorkbench.state.res?.cameraFit?.rms < 1.5,
        ),
        await page.locator("#photoFeedback").textContent(),
      );
      await page.click("#wbCalibration summary");
      await page.selectOption("#printMode", "measured");
      await page.fill("#printedSpan", "150");
      await page.fill("#printedSpanY", "232.65");
      await page.evaluate(() => PlateWorkbench.redetect());
      assert.equal(
        await page.evaluate(() => PlateWorkbench.state.res.printScale.factorY),
        0.99,
      );
    }
    if (mode === "http") {
      const image = await syntheticImage(page);
      await page.setInputFiles("#photoInput", [
        image,
        { ...image, name: "same-content.png" },
      ]);
      await page.waitForFunction(() =>
        document
          .querySelector("#batchReview .br-head .br-status")
          ?.textContent.includes("重复 1 张"),
      );
      assert.equal(
        await page.locator("#batchReview article[data-duplicate-of]").count(),
        1,
      );
      const zip = await download(page, "#batchExport", ".zip");
      const { unzipSync } = createRequire(join(web, "package.json"))("fflate");
      const report = new TextDecoder().decode(unzipSync(zip)["复核清单.txt"]);
      assert.match(report, /已确认不同原片 1 张 · 重复 1 张/);
      assert.match(report, /源图记录不代表成图验收/);
      assert(!/[a-f0-9]{64}/.test(report));
      await page.waitForFunction(() => !PlateStudio.busy());
      for (const input of await page.locator("#batchReview .br-select").all())
        await input.check();
      await page.click("#batchGroup-merge");
      await page.click("#fusionOpen");
      await page.locator("#fusionEvidence").waitFor();
      assert.match(
        await page.textContent("#fusionEvidence"),
        /重复原片.*共同打印比例偏差/,
      );
      await page.click("#fusionClose");
    }
    assert.deepEqual(errors, []);
    console.log(
      `${mode}: Worker, recognition, CAD, DXF, PNG, close and project restore OK`,
    );
  } catch (error) {
    console.error(
      mode,
      errors,
      await page
        .locator("#wasmPill,#photoFeedback,#wbFeedback,#projectStatus")
        .allTextContents()
        .catch(() => []),
    );
    throw error;
  } finally {
    await context.close();
  }
}

async function templateLifecycle(browser) {
  const page = await browser.newPage({ offline: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto(pathToFileURL(join(dist, "plate.html")).href);
    await page.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    await page.evaluate(() => {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.pixels && window.testMode === "hold-scan") {
          const listener = this.onmessage;
          this.onmessage = (event) => {
            window.releaseScan = () => listener.call(this, event);
          };
        }
        if (message?.input?.rgba) {
          if (
            window.testMode === "hold" ||
            (window.testMode === "second" && ++window.posts === 2)
          ) {
            const listener = this.onmessage;
            this.onmessage = (event) => {
              window.releaseResult = () => listener.call(this, event);
            };
          }
          if (window.testMode === "fail") {
            structuredClone(message, { transfer: rest[0] });
            throw Error("forced template failure");
          }
        }
        return send.call(this, message, ...rest);
      };
    });
    const file = await syntheticImage(page);
    await page.setInputFiles("#photoInput", file);
    await page.waitForFunction(
      () => PlateWorkbench.state.auto.outer.length > 2,
    );
    const original = await page.evaluate(() => PlateWorkbench.state.auto);
    assert.equal(
      await page.evaluate(() => PlateWorkbench.templateStats().completed),
      1,
    );
    await page.evaluate(() => {
      window.testMode = "hold";
      window.redone = PlateWorkbench.redetect();
    });
    await page.waitForFunction(() => window.releaseResult !== undefined);
    await page.click("#wbCloseBtn");
    await page.waitForFunction(() => !PlateWorkbench.state.H);
    await page.evaluate(async () => {
      window.releaseResult();
      await window.redone;
      window.testMode = "fail";
    });
    assert.equal(
      await page.evaluate(() => PlateWorkbench.templateStats().cancelled),
      1,
    );
    assert.equal(
      await page.evaluate(() => PlateWorkbench.state.sourceFile),
      null,
    );
    await page.setInputFiles("#photoInput", file);
    await page.waitForFunction(
      () => PlateWorkbench.state.auto.outer.length > 2,
    );
    const stats = await page.evaluate(() => PlateWorkbench.templateStats());
    assert.equal(stats.fallbacks, 1);
    assert.equal(stats.pending, false);
    assert.match(stats.reason, /forced template failure/);
    assert.deepEqual(
      await page.evaluate(() => PlateWorkbench.state.auto),
      original,
    );
    await page.evaluate(() => {
      window.testMode = "normal";
      delete window.releaseResult;
    });
    await page.click("#wbAutoExtractBtn");
    await page.waitForFunction(
      () => PlateWorkbench.templateStats().completed === 2,
    );
    assert.deepEqual(
      await page.evaluate(() => PlateWorkbench.state.auto),
      original,
    );
    await page.evaluate(() => (window.testMode = "hold"));
    await page.click("#wbAutoExtractBtn");
    await page.waitForFunction(() => !!window.releaseResult);
    await page.click("#wbRotateBtn");
    const edited = await page.evaluate(() => [
      PlateWorkbench.state.theta,
      PlateWorkbench.state.history.length,
    ]);
    await page.evaluate(() => {
      window.releaseResult();
      delete window.releaseResult;
    });
    await page.waitForFunction(() => !PlateWorkbench.templateStats().pending);
    assert.deepEqual(
      await page.evaluate(() => [
        PlateWorkbench.state.theta,
        PlateWorkbench.state.history.length,
      ]),
      edited,
    );
    assert.match(await page.textContent("#wbFeedback"), /未覆盖/);
    await page.click("#wbAutoExtractBtn");
    await page.waitForFunction(() => !!window.releaseResult);
    await page.evaluate(() => (window.testMode = "normal"));
    await page.setInputFiles("#photoInput", { ...file, name: "switched.png" });
    await page.waitForFunction(
      () => PlateWorkbench.state.fileName === "switched.png",
    );
    await page.evaluate(() => {
      window.releaseResult();
      delete window.releaseResult;
      window.testMode = "hold";
    });
    assert.equal(
      await page.evaluate(() => PlateWorkbench.templateStats().cancelled),
      2,
    );
    await page.setInputFiles("#photoInput", [
      file,
      { ...file, name: "second.png" },
    ]);
    await page.waitForFunction(() => !!window.releaseResult);
    await page.click("#batchCancelActive");
    await page.waitForFunction(
      () => document.querySelector("#batchCancelActive").hidden,
    );
    await page.evaluate(() => {
      window.releaseResult();
      delete window.releaseResult;
      window.testMode = "normal";
    });
    assert.equal(
      await page.evaluate(() => PlateWorkbench.templateStats().cancelled),
      3,
    );
    assert.equal(
      await page.locator("#batchReview article[data-risk=cancelled]").count(),
      2,
    );
    assert.equal(await page.evaluate(() => PlateWorkbench.state.H), null);
    await page.evaluate(() => {
      window.testMode = "second";
      window.posts = 0;
    });
    await page.setInputFiles("#photoInput", [
      file,
      { ...file, name: "pending.png" },
      { ...file, name: "queued.png" },
    ]);
    await page.waitForFunction(() => !!window.releaseResult);
    await page.click("#batchCancelActive");
    await page.waitForFunction(
      () => document.querySelector("#batchCancelActive").hidden,
    );
    await page.evaluate(() => {
      window.releaseResult();
      delete window.releaseResult;
      window.testMode = "normal";
    });
    assert.equal(
      await page.locator("#batchReview article[data-risk=cancelled]").count(),
      2,
    );
    assert.equal(
      await page.evaluate(() => PlateWorkbench.state.fileName),
      file.name,
    );
    assert.deepEqual(
      await page.evaluate(() => PlateWorkbench.state.auto),
      original,
    );
    for (let i = 0; i < 5; i++)
      await page.setInputFiles("#photoInput", {
        ...file,
        name: `burst-${i}.png`,
      });
    await page.waitForFunction(
      () =>
        PlateWorkbench.state.fileName === "burst-4.png" &&
        !PlateWorkbench.templateStats().pending &&
        !PlateWorkbench.scanStats().pending,
    );
    assert.deepEqual(
      await page.evaluate(() => PlateWorkbench.state.auto),
      original,
    );
    const prior = await page.evaluate(() => {
      window.testMode = "hold-scan";
      return PlateWorkbench.scanStats();
    });
    await page.setInputFiles("#photoInput", { ...file, name: "late-scan.png" });
    await page.waitForFunction(() => !!window.releaseScan);
    await page.evaluate(() => {
      window.testMode = "normal";
    });
    await page.setInputFiles("#photoInput", { ...file, name: "new-scan.png" });
    await page.waitForFunction(
      () => PlateWorkbench.state.fileName === "new-scan.png",
    );
    const end = await page.evaluate(() => {
      window.releaseScan();
      return PlateWorkbench.scanStats();
    });
    assert.equal(end.cancelled, prior.cancelled + 1);
    assert.equal(end.fallbacks, prior.fallbacks);
    assert.equal(end.pending, 0);
    assert.equal(end.failures, 0);
    assert.deepEqual(
      await page.evaluate(() => PlateWorkbench.state.auto),
      original,
    );
    assert.deepEqual(errors, []);
    console.log("scan: cancelled old frame, no synchronous fallback");
    console.log(
      "template: recovery, edit guard, source switch, batch cancellation OK",
    );
  } finally {
    await page.close();
  }
}
await new Promise((resolve, reject) =>
  server.once("error", reject).listen(0, "127.0.0.1", resolve),
);
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.EDGE_PATH || undefined,
    args: ["--enable-unsafe-swiftshader"],
  });
  await projectInterrupt(browser, pathToFileURL(join(dist, "plate.html")).href);
  await textureCompat(
    browser,
    pathToFileURL(join(dist, "plate.html")).href,
    syntheticImage,
  );
  await fusionLifecycle(
    browser,
    pathToFileURL(join(dist, "plate.html")).href,
    syntheticImage,
    download,
  );
  await templateLifecycle(browser);
  await exercise(
    browser,
    "http",
    `http://127.0.0.1:${server.address().port}${prefix}index.html`,
  );
  await exercise(browser, "file", pathToFileURL(join(site, "index.html")).href);
  await exercise(
    browser,
    "offline",
    pathToFileURL(join(dist, "plate.html")).href,
  );
} finally {
  server.close();
  server.closeAllConnections();
  await browser?.close();
}
