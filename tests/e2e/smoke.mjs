// Run with `node ../tests/e2e/smoke.mjs` from web/. No photographs or fixture downloads.
import { PlateProject } from "../../web/lib/project-io.ts";
import { projectInterrupt } from "./project-interrupt.mjs";
import {
  fusionLifecycle,
  verifyPaperExport,
  verifyTiles,
} from "./fusion-lifecycle.mjs";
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
    assert.equal(
      await page.locator("#paperSection").getAttribute("open"),
      null,
    );
    assert.equal(await page.locator("#printMode").inputValue(), "auto");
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
    assert.equal(
      await page.locator("#quickReviewBtn").textContent(),
      "核对打印比例",
    );
    await page.click("#quickReviewBtn");
    assert(await page.locator("#wbCalibration").evaluate((d) => d.open));
    assert(
      await page
        .locator("#printMode")
        .evaluate((el) => el === document.activeElement),
    );
    await page.click("#wbCalibration summary");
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
      assert.equal(
        await page.locator("#quickReviewBtn").textContent(),
        "重新标定",
      );
      await page.click("#quickReviewBtn");
      await page.waitForFunction(
        () => PlateWorkbench.state.res?.printScale?.factorY === 0.99,
      );
      assert.match(
        await page.locator("#scaleNote").textContent(),
        /横向 ×1\.00000，纵向 ×0\.99000/,
      );
      assert.equal(
        await page.locator("#quickReviewBtn").textContent(),
        "核对尺寸",
      );
      await page.click("#quickReviewBtn");
      assert(await page.locator("#dimensionCheck").evaluate((d) => d.open));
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
async function batchReuse(browser, url) {
  const context = await browser.newContext({
    offline: true,
    viewport: { width: 1440, height: 960 },
  });
  try {
    const p = await context.newPage();
    p.setDefaultTimeout(13000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const ready = () =>
      p.waitForFunction(
        () =>
          window.PlateWorkbench &&
          document.querySelector("#wasmPill").textContent.includes("就绪"),
      );
    await p.goto(url);
    await ready();
    const help = p.getByText("多图精测、高清去靶，怎么拍？", { exact: true });
    assert(await help.isVisible());
    assert.equal(await help.evaluate((n) => n.parentElement.open), false);
    await help.click();
    assert(await p.getByText("高清复制：", { exact: true }).isVisible());
    await help.click();
    const a = await syntheticImage(p),
      b = {
        ...a,
        name: "second.png",
        buffer: Buffer.concat([a.buffer, Buffer.from([0])]),
      };
    const idle = async (name) =>
      p.waitForFunction(
        (n) =>
          document.querySelector("#batchCancelActive").hidden &&
          PlateWorkbench.state.fileName === n &&
          PlateWorkbench.state.H &&
          !PlateStudio.busy(),
        name,
      );
    const counts = () =>
      p.evaluate(() => [
        PlateWorkbench.scanStats().completed,
        PlateWorkbench.templateStats().completed,
      ]);
    const card = (i) => p.locator(`#batchReview article[data-index="${i}"]`);
    const open = async (i) => {
      await card(i)
        .getByRole("button", { name: /打开工作台/ })
        .click();
      await idle([a, b][i].name);
    };
    await p.setInputFiles("#photoInput", [a, b]);
    await idle(b.name);
    const baseline = await counts();
    assert.deepEqual(baseline, [2, 2]);
    assert(await p.isHidden("#copyOpen"));
    assert.match(await p.textContent("#photoGuide"), /选中建组/);
    const draw = async (y) => {
      await p.click("[data-tool=inner]");
      await p.evaluate(() =>
        document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
      );
      for (const x of [260, 360]) {
        const pos = await p.evaluate(
          ([x, y]) => {
            const rect = PlateWorkbench.state.glCanvas.getBoundingClientRect(),
              q = PlateWorkbench.planeToScreen([x, y]);
            return [rect.left + q[0], rect.top + q[1]];
          },
          [x, y],
        );
        await p.mouse.click(...pos);
      }
      await p.keyboard.press("Escape");
    };
    const shape = () =>
      p.evaluate(() => {
        const w = PlateWorkbench.state;
        return [w.H, w.auto.outer, w.segments.inner];
      });
    const before = await shape();
    const times = [];
    for (let i = 0; i < 12; i++) {
      const elapsed = await p.evaluate(async (i) => {
        const item = document.querySelector(
            `#batchReview article[data-index="${i}"]`,
          ),
          button = item.querySelector("button[aria-label^=打开工作台]");
        const t = performance.now();
        button.click();
        for (;;) {
          await new Promise(requestAnimationFrame);
          if (performance.now() - t > 5000) throw Error("switch timeout");
          if (
            document.querySelector("#batchCancelActive").hidden &&
            document.querySelector(
              `#batchReview article[data-index="${i}"][aria-current=true]`,
            )
          ) {
            await new Promise(requestAnimationFrame);
            return performance.now() - t;
          }
        }
      }, i % 2);
      times.push(+elapsed.toFixed(1));
    }
    console.log("cached-switch-ms", JSON.stringify(times));
    assert.deepEqual(await shape(), before);
    assert.deepEqual(await counts(), baseline);
    await draw(120);
    const edited = await shape();
    assert.equal(edited[2].length, 1);
    const dxf = await download(p, "#wbDxfBtn", ".dxf");
    await p.evaluate(() => {
      window.savedCounts = [];
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, ...args) {
        if (this.name === "edits")
          window.savedCounts.push(value.snapshot.segments.inner.length);
        return put.call(this, value, ...args);
      };
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (...args) => {
        const req = {};
        window.resumeEdit = () => {
          indexedDB.open = open;
          const actual = open(...args);
          actual.onsuccess = () => {
            req.result = actual.result;
            req.onsuccess();
          };
          actual.onerror = () => req.onerror();
        };
        return req;
      };
    });
    await open(0);
    assert(await card(1).getByText("后台保存中", { exact: true }).isVisible());
    assert.equal((await shape())[2].length, 0);
    await open(1);
    assert.deepEqual(await shape(), edited);
    assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), dxf);
    await draw(160);
    await open(0);
    await open(1);
    assert.equal((await shape())[2].length, 2);
    await draw(200);
    const latest = await shape();
    assert.equal(latest[2].length, 3);
    await open(0);
    assert(await card(1).getByText("后台保存中", { exact: true }).isVisible());
    await p.evaluate(() => window.resumeEdit());
    await card(1).getByText("已保存", { exact: true }).waitFor();
    assert.deepEqual(await p.evaluate(() => window.savedCounts), [1, 3]);
    await open(1);
    assert.deepEqual(await shape(), latest);
    assert.deepEqual(await counts(), baseline);
    await p.reload();
    await ready();
    await p.setInputFiles("#photoInput", [a, b]);
    await idle(b.name);
    assert.deepEqual(await shape(), latest);
    assert.deepEqual(await counts(), baseline);
    await p.evaluate(() => {
      indexedDB.open = () => {
        throw new Error("blocked storage");
      };
    });
    await draw(180);
    const newer = await shape();
    assert.equal(newer[2].length, 4);
    await open(0);
    await card(1).getByText("仅本页保留", { exact: true }).waitFor();
    await open(1);
    assert.deepEqual(await shape(), newer);
    assert.deepEqual(await counts(), baseline);
    await p.reload();
    await ready();
    await p.setInputFiles("#photoInput", [a, { ...a, name: b.name }]);
    await idle(b.name);
    await draw(140);
    await open(0);
    assert.equal((await shape())[2].length, 0);
    await card(1).getByText("请保存项目", { exact: true }).waitFor();
    await open(1);
    assert.equal((await shape())[2].length, 1);
    assert.deepEqual(await counts(), baseline);
    assert.deepEqual(errors, []);
    console.log(
      "batch reuse: coalesced 1/2/3 to 1/3, reload, blocked storage, duplicates and DXF OK",
    );
  } finally {
    await context.close();
  }
}
async function relayPaper(browser, url) {
  const p = await browser.newPage({
    offline: true,
    viewport: { width: 1550, height: 1100 },
  });
  p.setDefaultTimeout(25000);
  try {
    await p.goto(url);
    await p.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    const imgs = await p.evaluate(() => {
      const board = document.createElement("canvas");
      board.width = 6200;
      board.height = 2300;
      const ctx = board.getContext("2d");
      ctx.fillStyle = "#c6d7e1";
      ctx.fillRect(0, 0, 6200, 2300);
      let seed = 752;
      const rand = () =>
        (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
      for (const left of [1660, 3300])
        for (let i = 0; i < 220; i++) {
          const x = left + rand() * 1160,
            y = 80 + rand() * 2060;
          for (let j = 0; j < 18; j++) {
            const v = Math.floor(rand() * 200);
            ctx.fillStyle = `rgb(${v} ${v} ${v})`;
            ctx.fillRect(
              x + rand() * 55,
              y + rand() * 55,
              4 + rand() * 15,
              4 + rand() * 15,
            );
          }
        }
      for (const [x, y, color] of [
        [2500, 1530, "#ff8080"],
        [4600, 400, "#80ff80"],
        [5500, 400, "#ffff80"],
        [2500, 400, "#8080ff"],
      ]) {
        ctx.fillStyle = color;
        ctx.fillRect(x - 80, y - 80, 160, 160);
      }
      const pages = PlateTargets.pdf("A4", true).split("\nstream\n").slice(1);
      return [
        [1700, 2185],
        [1700, 3500],
        [4300, 3500],
      ].map(([tl, br], n) => {
        const c = document.createElement("canvas");
        c.width = 3000;
        c.height = 2300;
        const g = c.getContext("2d");
        g.drawImage(board, -1600 * n, 0);
        for (const i of [0, 3]) {
          g.save();
          g.translate((i ? br : tl) - 1600 * n, i ? 1080 : 70);
          g.scale(3, 3);
          g.fillStyle = "white";
          g.fillRect(0, 0, 210, 297);
          g.fillStyle = "black";
          g.beginPath();
          for (const line of pages[i].split("\nf\n")[0].split("\n")) {
            if (!line.endsWith(" re")) continue;
            const [x, y, d] = line
              .split(" ")
              .map((v) => (Number(v) * 25.4) / 72);
            g.rect(x, 297 - y - d, d, d);
          }
          g.fill();
          g.restore();
        }
        return c.toDataURL().split(",")[1];
      });
    });
    await p.selectOption("#printMode", "native", { force: true });
    const files = imgs.map((x, i) => ({
      name: `relay-${i}.png`,
      mimeType: "image/png",
      buffer: Buffer.from(x, "base64"),
    }));
    await p.setInputFiles("#photoInput", files);
    await p.waitForFunction(() =>
      document
        .querySelector("#batchReview .br-head .br-status")
        ?.textContent.includes("已确认不同原片 3 张"),
    );
    for (const el of await p.locator("#batchReview .br-select").all())
      await el.check();
    await p.click("#batchGroup-merge");
    await p.click("#fusionOpen");
    await p.check("#fusionConfirm");
    await p.click("#paperPreview");
    await p.waitForFunction(() => !PlateStudio.busy());
    console.log("relay status", await p.textContent("#projectStatus"));
    assert(await p.isVisible("#paperLinks"));
    const { unzipSync } = createRequire(join(web, "package.json"))("fflate");
    const zip = unzipSync(await download(p, "#paperZip", ".zip")),
      meta = JSON.parse(Buffer.from(zip["scale.json"]).toString());
    console.log("relay graph", JSON.stringify(meta.connections));
    assert.deepEqual(
      meta.connections.map((l) => [l.from, l.to].sort().join("-")).sort(),
      ["1-2", "2-3"],
    );
    assert(meta.paperCoverage.missing > 0 && meta.paperCoverage.filled > 0);
    assert.equal(await p.locator("#paperDetect").count(), 0);
    const stats = await p.evaluate(() => {
      const c = document.querySelector("#paperPreviewCanvas"),
        a = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      const centers = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ];
      for (let i = 0; i < a.length; i += 4)
        for (let k = 0; k < 3; k++)
          if (
            a[i + k] === 255 &&
            a[i + ((k + 1) % 3)] === 128 &&
            a[i + ((k + 2) % 3)] === 128
          ) {
            centers[k][0] += (i / 4) % c.width;
            centers[k][1] += Math.floor(i / 4 / c.width);
            centers[k][2]++;
          }
      const yellow = [0, 0, 0];
      for (let i = 0; i < a.length; i += 4)
        if (a[i] === 255 && a[i + 1] === 255 && a[i + 2] === 128) {
          yellow[0] += (i / 4) % c.width;
          yellow[1] += Math.floor(i / 4 / c.width);
          yellow[2]++;
        }
      centers.push(yellow);
      return centers.map(([x, y, n]) => [x / n, y / n, n]);
    });
    const dist = (i, j) =>
      Math.hypot(stats[i][0] - stats[j][0], stats[i][1] - stats[j][1]) *
      meta.mmPerPx;
    console.log(
      "relay xy",
      JSON.stringify({
        stats,
        x: dist(3, 2),
        y: dist(0, 2),
        cover: meta.paperCoverage,
      }),
    );
    assert(stats.every((v) => v[2] > 700));
    assert(stats[1][2] / stats[2][2] > 0.4 && stats[1][2] / stats[2][2] < 0.6);
    assert(stats[0][2] > 1500 && stats[3][2] > 1500);
    assert(Math.abs(dist(3, 2) - 1000) < 2);
    assert.match(await p.textContent("#paperCoverage"), /补拍/);
    assert(
      meta.connections.every((l) => l.method === "features" && l.count >= 6),
    );
    assert(Math.abs(dist(0, 2) - 1130 / 3) < 2);
    assert.match(await p.textContent("#paperGapHint"), /优先补拍/);
    await p.click("#fusionClose");
    await p.reload();
    await p.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    await p.selectOption("#printMode", "native", { force: true });
    await p.setInputFiles("#photoInput", [files[0], files[2]]);
    await p.waitForFunction(() =>
      document
        .querySelector("#batchReview .br-head .br-status")
        ?.textContent.includes("已确认不同原片 2 张"),
    );
    for (const el of await p.locator("#batchReview .br-select").all())
      await el.check();
    await p.click("#batchGroup-merge");
    await p.click("#fusionOpen");
    await p.check("#fusionConfirm");
    await p.click("#paperPreview");
    await p.waitForFunction(() => !PlateStudio.busy());
    const reason = await p.textContent("#projectStatus");
    console.log("disconnected", reason);
    assert.match(reason, /主图侧：#[12]。未连通：#[12]。.*过渡照片/);
    assert.equal(await p.locator("#paperPng").count(), 0);
  } finally {
    await p.close();
  }
}
async function movedPaper(browser, url, dark = false, large = false) {
  const page = await browser.newPage({
    offline: true,
    viewport: { width: 1550, height: 1100 },
  });
  page.setDefaultTimeout(15000);
  try {
    await page.goto(url);
    await page.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    const files = await page.evaluate(
      async ([dark, large]) => {
        const im = new Image();
        im.src = "data:image/svg+xml;base64," + btoa(PlateTargets.svg("A4"));
        await im.decode();
        const c = document.createElement("canvas");
        c.width = 3000;
        c.height = 1600;
        const g = c.getContext("2d");
        g.fillStyle = "#25262b";
        g.fillRect(0, 0, 3000, 1600);
        g.fillStyle = "#c6d7e1";
        g.fillRect(100, 100, 2800, 1400);
        let seed = 319;
        const rand = () =>
          (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
        for (let i = 0; i < 1200; i++) {
          g.fillStyle = `rgb(${Math.floor(rand() * 140)} 78 83)`;
          g.fillRect(
            1040 + rand() * 890,
            200 + rand() * 1160,
            4 + rand() * 18,
            4 + rand() * 16,
          );
        }
        if (!dark && !large) {
          g.fillStyle = "#181818";
          g.fillRect(500, 1297, 2000, 6);
        }
        g.fillStyle = dark ? "#ff0000" : "#ff8080";
        g.fillRect(500, 680, 160, 160);
        g.fillStyle = dark ? "#00ff00" : "#80ff80";
        g.fillRect(2360, 680, 160, 160);
        return (dark || large ? [180, 1980] : [180, 1980, 0, 0, 0]).map(
          (x, i) => {
            const canvas = document.createElement("canvas");
            canvas.width = c.width * (large ? 1.5 : 1);
            canvas.height = c.height * (large ? 1.5 : 1);
            const ctx = canvas.getContext("2d");
            if (large) ctx.scale(1.5, 1.5);
            ctx.fillStyle = "#25262b";
            ctx.fillRect(0, 0, c.width, c.height);
            if (i) {
              ctx.translate(1500, 800);
              ctx.rotate(0.028);
              ctx.translate(-1500, -800);
            }
            ctx.drawImage(c, i === 3 ? 18 : 0, 0);
            if (i === 4) {
              ctx.fillStyle = "black";
              ctx.fillRect(2160, 145, 240, 54);
            }
            if (x) ctx.drawImage(im, x, 200, 840, 1188);
            return canvas.toDataURL().split(",")[1];
          },
        );
      },
      [dark, large],
    );
    await page.selectOption("#printMode", "native", { force: true });
    if (!dark && !large) {
      const load = (i) => ({
        name: `bare-${i}.png`,
        mimeType: "image/png",
        buffer: Buffer.from(files[i], "base64"),
      });
      await page.setInputFiles("#photoInput", load(1));
      await page.waitForFunction(() => PlateWorkbench.state.H);
      const snapshot = () =>
        page.evaluate(() =>
          JSON.stringify([
            PlateWorkbench.state.H,
            PlateWorkbench.state.auto,
            PlateWorkbench.state.segments,
          ]),
        );
      const initial = await snapshot();
      assert(await page.isHidden("#copyOpen"));
      assert.match(await page.textContent("#photoGuide"), /单图可直接测量/);
      await page.click("#bareOpen");
      const tryBare = async (i) => {
        await page.setInputFiles("#bareInput", load(i));
        await page.waitForFunction(() => !PlateStudio.busy());
        return page.textContent("#projectStatus");
      };
      assert.match(await tryBare(1), /检测到标靶/);
      assert.equal(await page.locator("#bareCanvas").count(), 0);
      const result = await tryBare(2);
      console.log("bare result", result);
      assert(await page.isVisible("#barePng"), result);
      const count = await page.evaluate(() => {
        const c = document.querySelector("#bareCanvas"),
          a = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let green = 0;
        for (let i = 0; i < a.length; i += 4)
          if (a[i] === 128 && a[i + 1] === 255 && a[i + 2] === 128) green++;
        return green;
      });
      assert(count > 4000);
      console.log("bare donor green", count);
      const png = await download(page, "#barePng", ".png");
      assert(png.length > 1024);
      await page.waitForFunction(() => !PlateStudio.busy());
      const audit = await page.evaluate(async () => {
        const w = PlateWorkbench.state,
          ref = await PlateMosaic.render(
            [
              {
                file: w.sourceFile,
                H: w.H,
                sheets: w.sheets,
                cam: w.cam,
                dist: w.dist,
                imgW: w.imgW,
                imgH: w.imgH,
                index: 0,
                group: 0,
                primary: true,
              },
            ],
            {},
            { maxSide: 1600, maskSheets: true, retainPaperMask: true },
          );
        const c = ref.canvas,
          raw = c.getContext("2d").getImageData(0, 0, c.width, c.height).data,
          actual = document
            .querySelector("#bareCanvas")
            .getContext("2d")
            .getImageData(0, 0, c.width, c.height).data;
        let outside = 0,
          filled = 0;
        for (let i = 0; i < ref.paperMask.length; i++) {
          if (ref.paperMask[i]) {
            if (actual[4 * i + 3]) filled++;
          } else
            for (let j = 0; j < 4; j++)
              if (actual[4 * i + j] !== raw[4 * i + j]) outside++;
        }
        return { outside, filled, required: ref.paperCoverage.missing };
      });
      console.log("bare mask", JSON.stringify(audit));
      assert.equal(audit.outside, 0);
      assert.equal(audit.filled, audit.required);
      await page.evaluate(() => {
        const orig = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (done, type) {
          HTMLCanvasElement.prototype.toBlob = orig;
          window.highCanvas = this;
          orig.call(
            this,
            (b) => {
              window.finishBare = () => done(b);
            },
            type,
          );
        };
      });
      let unexpected = 0;
      const extra = () => unexpected++;
      page.on("download", extra);
      await page.click("#bareHd");
      await page.waitForFunction(() => !!window.finishBare);
      await page.click("#bareStop");
      await page.evaluate(() => window.finishBare());
      await page.waitForFunction(() => !PlateStudio.busy());
      page.off("download", extra);
      assert.equal(unexpected, 0);
      assert.equal(await page.evaluate(() => window.highCanvas.width), 0);
      const { unzipSync } = createRequire(join(web, "package.json"))("fflate");
      const zip = unzipSync(await download(page, "#bareHd", ".zip"));
      const meta = JSON.parse(Buffer.from(zip["scale.json"]).toString());
      assert(
        meta.width > 1600 &&
          meta.width * meta.height <= 8000000 &&
          meta.mmPerPx > 0,
      );
      assert.equal(meta.method, "fixed-camera");
      const hdAudit = await page.evaluate(async (raw) => {
        const w = PlateWorkbench.state;
        const ref = await PlateMosaic.render(
          [
            {
              file: w.sourceFile,
              H: w.H,
              sheets: w.sheets,
              cam: w.cam,
              dist: w.dist,
              imgW: w.imgW,
              imgH: w.imgH,
              index: 0,
              group: 0,
              primary: true,
            },
          ],
          {},
          { maxSide: 4096, maskSheets: true, retainPaperMask: true },
        );
        const c = ref.canvas,
          g = c.getContext("2d"),
          original = g.getImageData(0, 0, c.width, c.height).data;
        const im = await createImageBitmap(
          new Blob([Uint8Array.from(atob(raw), (x) => x.charCodeAt(0))], {
            type: "image/png",
          }),
        );
        if (im.width !== c.width || im.height !== c.height)
          throw Error("HD dimensions");
        g.clearRect(0, 0, c.width, c.height);
        g.drawImage(im, 0, 0);
        im.close();
        const actual = g.getImageData(0, 0, c.width, c.height).data;
        let changed = 0,
          filled = 0,
          green = 0;
        for (let i = 0; i < ref.paperMask.length; i++) {
          const j = 4 * i;
          if (ref.paperMask[i]) {
            if (actual[j + 3]) filled++;
            if (
              actual[j] === 128 &&
              actual[j + 1] === 255 &&
              actual[j + 2] === 128
            )
              green++;
          } else
            for (let k = 0; k < 4; k++)
              if (actual[j + k] !== original[j + k]) changed++;
        }
        return {
          changed,
          filled,
          green,
          width: c.width,
          height: c.height,
          mm: ref.mmPerPx,
        };
      }, Buffer.from(zip[meta.image]).toString("base64"));
      console.log("bare HD", JSON.stringify(hdAudit));
      assert.equal(hdAudit.changed, 0);
      assert.equal(hdAudit.mm, meta.mmPerPx);
      assert.equal(hdAudit.filled, meta.filled);
      assert(hdAudit.green > 16000);
      await page.click("#paperDetect");
      await page.waitForFunction(() => !PlateStudio.busy());
      assert(
        await page.isVisible("#paperCadCanvas"),
        await page.textContent("#projectStatus"),
      );
      assert(await page.isDisabled("#paperCadDxf"));
      await page.check("#paperCadCheck");
      const dxf = (await download(page, "#paperCadDxf", ".dxf")).toString();
      const readEdges = (layer) =>
        dxf
          .split("\nLINE\n")
          .filter((s) => s.startsWith(`8\nAUTO_${layer}\n`))
          .map((s) =>
            [10, 20, 11, 21].map((k) =>
              Number(s.split(`\n${k}\n`)[1].split("\n")[0]),
            ),
          );
      const outer = readEdges("OUTER"),
        inner = readEdges("INNER");
      const span = (i) => {
        const v = outer.flatMap((s) => [s[i], s[i + 2]]);
        return Math.max(...v) - Math.min(...v);
      };
      console.log(
        "bare CAD",
        JSON.stringify({
          width: span(0),
          height: span(1),
          inner: inner.slice(0, 4),
        }),
      );
      assert(Math.abs(span(0) - 700) < 3 && Math.abs(span(1) - 350) < 3);
      assert(
        inner.some(
          ([x, y, u, v]) =>
            Math.abs(Math.hypot(x - u, y - v) - 500) < 4 && Math.abs(y - v) < 2,
        ),
      );
      assert.deepEqual(await download(page, "#barePng", ".png"), png);
      await page.waitForFunction(() => !PlateStudio.busy());
      assert.equal(initial, await snapshot());
      const local = await tryBare(4);
      assert.equal(await page.locator("#paperCadDxf").count(), 0);
      console.log("bare local", local);
      assert.match(local, /局部变化/);
      assert.equal(await page.locator("#bareHd").count(), 0);
      assert.match(await tryBare(3), /固定机位核验未通过/);
      assert.equal(await page.locator("#bareCanvas").count(), 0);
      assert.equal(initial, await snapshot());
      await page.click("#bareClose");
      const scans = () =>
        page.evaluate(() => PlateWorkbench.scanStats().completed);
      const beforeAppend = await scans();
      await page.click("#fusionOpen");
      await page.waitForFunction(() => !PlateStudio.busy());
      assert(await page.isVisible("#precisionAppend"));
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.click("#precisionAppend"),
      ]);
      await chooser.setFiles(load(0));
      await page.waitForFunction(
        () =>
          !document.querySelector("#copyOpen").hidden &&
          document.querySelector("#batchCancelActive").hidden,
      );
      assert.equal(await scans(), beforeAppend + 1);
      assert.equal(await page.locator("#batchReview article").count(), 2);
      console.log("precision append: one new scan");
      await page.click("#batchCloseAll");
      if (await page.isVisible("#wbCloseDialog"))
        await page.click("#wbCloseDiscard");
      await page.waitForFunction(() => !PlateWorkbench.state.H);
    }
    await page.setInputFiles(
      "#photoInput",
      files.slice(0, 2).map((x, i) => ({
        name: `moved-${i}.png`,
        mimeType: "image/png",
        buffer: Buffer.from(x, "base64"),
      })),
    );
    await page.waitForFunction(() =>
      document
        .querySelector("#batchReview .br-head .br-status")
        ?.textContent.includes("已确认不同原片 2 张"),
    );
    for (const el of await page.locator("#batchReview .br-select").all())
      await el.check();
    await page.click("#batchGroup-merge");
    assert(await page.isVisible("#copyOpen"));
    assert.match(await page.textContent("#photoGuide"), /同一样板 2 张/);
    const runs = () =>
      page.evaluate(() => [
        PlateWorkbench.scanStats().completed,
        PlateWorkbench.templateStats().completed,
      ]);
    const counts = await runs();
    await page.evaluate(() => {
      const decode = window.createImageBitmap.bind(window);
      window.pairReads = 0;
      window.createImageBitmap = (...a) => {
        if (a[0] instanceof File) window.pairReads++;
        return decode(...a);
      };
      window.restorePair = () => (window.createImageBitmap = decode);
      document
        .querySelector("#copyOpen")
        .addEventListener(
          "click",
          () => (window.beginPair = performance.now()),
          { capture: true, once: true },
        );
    });
    await page.click("#copyOpen");
    await page.waitForFunction(() => !PlateStudio.busy());
    const opening = await page.evaluate(() => ({
      reads: window.pairReads,
      ms: Math.round(performance.now() - window.beginPair),
      canvases: document.querySelectorAll(".fusion-pair canvas").length,
    }));
    console.log("copy timing", opening);
    assert.equal(opening.reads, 0);
    assert.equal(opening.canvases, 0);
    if (large) {
      await page.evaluate(() => {
        const orig = window.createImageBitmap;
        window.createImageBitmap = async (...args) => {
          window.createImageBitmap = orig;
          const im = await orig(...args);
          window.lateAssist = im;
          await new Promise((resolve) => (window.resumeAssist = resolve));
          return im;
        };
      });
      await page.click("#copyAssist > summary");
      await page.waitForFunction(() => !!window.resumeAssist);
      const cards = page.locator("#batchReview .br-select");
      await cards.first().check();
      await page.click("#batchGroup-split");
      assert(await page.isHidden("#fusionPanel"));
      assert(await page.isHidden("#copyOpen"));
      await page.evaluate(() => window.resumeAssist());
      await page.waitForFunction(() => !PlateStudio.busy());
      assert.equal(await page.evaluate(() => window.lateAssist.width), 0);
      assert.equal(await page.locator("#fusionPanel canvas").count(), 0);
      for (const c of await cards.all()) await c.check();
      await page.click("#batchGroup-merge");
      console.log("delayed regroup OK");
      await page.click("#copyOpen");
      await page.waitForFunction(() => !PlateStudio.busy());
      assert.equal(await page.locator(".fusion-pair canvas").count(), 0);
      await page.evaluate(() => {
        const orig = window.createImageBitmap;
        window.createImageBitmap = async (...args) => {
          window.createImageBitmap = orig;
          throw Error("fixture decode failure");
        };
      });
      await page.click("#copyAssist > summary");
      await page.waitForFunction(
        () =>
          !PlateStudio.busy() && !document.querySelector("#retryPair").hidden,
      );
      assert.match(await page.textContent("#projectStatus"), /双图加载失败/);
      await page.evaluate(() => {
        const orig = window.createImageBitmap;
        window.createImageBitmap = async (...args) => {
          window.createImageBitmap = orig;
          const im = await orig(...args);
          window.cancelledAssist = im;
          await new Promise((r) => (window.moreAssist = r));
          return im;
        };
      });
      await page.click("#retryPair");
      await page.waitForFunction(() => !!window.moreAssist);
      const summary = page.locator("#copyAssist > summary");
      await summary.click();
      await page.waitForFunction(
        () => !document.querySelector("#copyAssist").open,
      );
      await page.evaluate(
        () =>
          new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(() => r())),
          ),
      );
      await summary.click();
      await page.evaluate(() => window.moreAssist());
      await page.waitForFunction(
        () =>
          !PlateStudio.busy() &&
          document.querySelectorAll("#copyAssist canvas").length === 2,
      );
      assert.equal(await page.evaluate(() => window.cancelledAssist.width), 0);
      assert(await page.isHidden("#retryPair"));
      assert.match(await page.textContent("#projectStatus"), /双图已重新加载/);
      console.log("lazy preview: failure, retry, collapse and reopen OK");
      await summary.click();
      await page.focus("#fusionConfirm");
    }
    assert.deepEqual(await runs(), counts);
    assert.equal(await page.isChecked("#fusionConfirm"), false);
    assert.match(await page.textContent("#projectStatus"), /高清复制/);
    console.log("mode guide: single, group, copy without rescanning", counts);
    assert(await page.isHidden("#replaceEdge"));
    assert(await page.isHidden("#paperRegion"));
    assert(await page.isVisible("#paperPreview"));
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "fusionConfirm",
    );
    if (!dark && !large) {
      await page.setViewportSize({ width: 390, height: 844 });
      const width = () =>
        page
          .locator("#fusionPanel")
          .evaluate((n) => [n.clientWidth, n.scrollWidth]);
      const narrow = await width();
      assert(
        narrow[0] > 0 && narrow[1] <= narrow[0] + 1,
        JSON.stringify(narrow),
      );
      await page.locator("#copyAssist > summary").focus();
      await page.keyboard.press("Enter");
      assert(await page.isVisible("#paperRegion"));
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".fusion-pair canvas").length === 2 &&
          !PlateStudio.busy(),
      );
      assert.equal(await page.evaluate(() => window.pairReads), 2);
      const expanded = await width();
      assert(expanded[1] <= expanded[0] + 1, JSON.stringify(expanded));
      await page.keyboard.press("Space");
      assert(await page.isHidden("#paperRegion"));
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector("#copyAssist").open,
      );
      assert.equal(await page.evaluate(() => window.pairReads), 2);
      await page.keyboard.press("Space");
      console.log("copy narrow", narrow, expanded);
      await page.setViewportSize({ width: 1550, height: 1100 });
      await page.focus("#fusionConfirm");
    }
    await page.evaluate(() => window.restorePair());
    await page.keyboard.press("Space");
    assert(await page.isChecked("#fusionConfirm"));
    await page.keyboard.press("Tab");
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "paperPreview",
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !PlateStudio.busy());
    if (dark) {
      assert(await page.isVisible("#paperRegion"));
      assert(await page.isHidden("#replaceEdge"));
      const status = () => page.textContent("#projectStatus");
      console.log("dark auto", await status());
      assert.equal(await page.locator("#paperPreviewCanvas").count(), 0);
      assert.match(await status(), /有效角点不足/);
      assert.match(await status(), /个特征点/);
      const first = (await page.inputValue("#fusionSource")) === "1";
      await page
        .getByText("精确输入对应点（局部毫米坐标）", { exact: true })
        .click();
      const fields = page.locator(".fusion-coordinate");
      const add = async (x, y) => {
        const a = [x, y],
          b = [x - 450, y];
        for (const [i, v] of (first ? [...b, ...a] : [...a, ...b]).entries())
          await fields.nth(i).fill(String(v));
        await page.click("#anchorAdd");
      };
      const run = async () => {
        await page.check("#fusionConfirm");
        await page.click("#paperPreview");
        await page.waitForFunction(() => !PlateStudio.busy());
      };
      const state = () =>
        page.evaluate(() =>
          JSON.stringify([
            PlateWorkbench.state.H,
            PlateWorkbench.state.auto,
            PlateWorkbench.state.segments,
          ]),
        );
      const untouched = await state();
      await page.check("#paperRegion");
      const boards = page.locator(".fusion-pair figure canvas");
      assert.equal(await boards.count(), 2);
      const mark = async (i, x, y) => {
        const view = boards.nth(i),
          rect = await view.boundingBox();
        await view.click({
          position: { x: x * rect.width, y: y * rect.height },
        });
      };
      await mark(0, 0.36, 0.19);
      await mark(1, 0.4, 0.2);
      assert.match(await status(), /同一张照片/);
      await mark(0, 0.361, 0.191);
      assert.match(await status(), /太窄/);
      await run();
      assert.match(await status(), /每张照片框选/);
      await mark(0, 0.64, 0.82);
      await mark(1, 0.36, 0.19);
      await mark(1, 0.64, 0.82);
      await run();
      assert(await page.isVisible("#paperCoverage"), await status());
      assert.equal(
        await page.getAttribute("#paperCoverage", "data-method"),
        "region",
      );
      assert.equal(
        await page.getAttribute("#paperCoverage", "data-missing"),
        "0",
      );
      const colors = await page.evaluate(() => {
        const c = document.querySelector("#paperPreviewCanvas"),
          a = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let red = 0,
          green = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (a[i] === 255 && !a[i + 1] && !a[i + 2]) red++;
          if (!a[i] && a[i + 1] === 255 && !a[i + 2]) green++;
        }
        return [red, green];
      });
      assert(colors.every((x) => x > 4000));
      console.log(
        "region rescue",
        colors,
        await page.getAttribute("#paperCoverage", "data-filled"),
      );
      assert.equal(await state(), untouched);
      await verifyPaperExport(page, download, false);
      await page.evaluate(() => {
        const c = document.querySelector("#paperPreviewCanvas"),
          encode = c.toBlob.bind(c);
        c.toBlob = (done, type) =>
          encode((b) => {
            window.finishClean = () => done(b);
          }, type);
        const click = HTMLAnchorElement.prototype.click;
        window.lateDownloads = 0;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download) {
            window.lateDownloads++;
            return;
          }
          click.call(this);
        };
        window.releaseHook = () => {
          HTMLAnchorElement.prototype.click = click;
        };
      });
      await page.click("#paperPng");
      await page.waitForFunction(() => !!window.finishClean);
      await mark(0, 0.12, 0.22);
      await page.evaluate(() => window.finishClean());
      await page.waitForFunction(() => !PlateStudio.busy());
      assert.equal(
        await page.evaluate(() => {
          window.releaseHook();
          return window.lateDownloads;
        }),
        0,
      );
      await mark(0, 0.24, 0.32);
      await run();
      assert.equal(await page.locator("#paperPreviewCanvas").count(), 0);
      assert.match(await status(), /有效角点不足/);
      assert.equal(await state(), untouched);
      await page.uncheck("#paperRegion");
      assert.equal(await page.locator("#paperPreviewCanvas").count(), 0);
      await run();
      assert.match(await status(), /有效角点不足/);
      await add(235, 40);
      await add(420, 45);
      await run();
      assert.match(await status(), /还需 1 对/);
      await add(60, 190);
      await run();
      assert.match(await status(), /落在靶纸/);
      await page.click("#anchorUndo");
      await add(9999, 9999);
      await run();
      assert.match(await status(), /超出照片/);
      await page.click("#anchorUndo");
      await add(327.5, 42.5);
      await run();
      assert.match(await status(), /接近直线/);
      await page.click("#anchorUndo");
      await add(340, 255);
      await run();
      assert.equal(
        await page.getAttribute("#paperCoverage", "data-method"),
        "manual",
      );
    }
    assert(
      await page.isVisible("#paperCoverage"),
      await page.textContent("#projectStatus"),
    );
    const data = await page.evaluate((dark) => {
      const c = document.querySelector("#paperPreviewCanvas"),
        a = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let red = 0,
        green = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (
          a[i] === 255 &&
          a[i + 1] === (dark ? 0 : 128) &&
          a[i + 2] === (dark ? 0 : 128)
        )
          red++;
        if (
          a[i] === (dark ? 0 : 128) &&
          a[i + 1] === 255 &&
          a[i + 2] === (dark ? 0 : 128)
        )
          green++;
      }
      return {
        red,
        green,
        ...document.querySelector("#paperCoverage").dataset,
      };
    }, dark);
    console.log("moved paper", data);
    assert(data.red > 4000 && data.green > 4000);
    assert.equal(+data.missing, 0);
    assert.equal(await page.locator("#paperGapToggle").count(), 0);
    assert(+data.filled > 100000);
    if (!large && !dark) {
      const get = () =>
        page.evaluate(() =>
          JSON.stringify([
            PlateWorkbench.state.H,
            PlateWorkbench.state.auto,
            PlateWorkbench.state.segments,
            PlateWorkbench.state.history,
            PlateWorkbench.state.future,
          ]),
        );
      const original = await get();
      const before = await download(page, "#paperPng", ".png");
      await page.waitForFunction(() => !PlateStudio.busy());
      await page.click("#paperDetect");
      await page.waitForFunction(() => !PlateStudio.busy());
      const msg = await page.textContent("#projectStatus");
      console.log("clean CAD", msg);
      assert(await page.isVisible("#paperCadCanvas"), msg);
      assert(await page.isDisabled("#paperCadDxf"));
      await page.check("#paperCadCheck");
      const dxf = (await download(page, "#paperCadDxf", ".dxf")).toString();
      const segments = dxf
        .split("\nLINE\n")
        .filter((s) => s.startsWith("8\nAUTO_OUTER\n"))
        .map((s) =>
          [10, 20, 11, 21].map((k) =>
            Number(s.split(`\n${k}\n`)[1].split("\n")[0]),
          ),
        );
      const span = (i) => {
        const v = segments.flatMap((s) => [s[i], s[i + 2]]);
        return Math.max(...v) - Math.min(...v);
      };
      const ink = dxf
        .split("\nLINE\n")
        .filter((s) => s.startsWith("8\nAUTO_INNER\n"))
        .map((s) =>
          [10, 20, 11, 21].map((k) =>
            Number(s.split(`\n${k}\n`)[1].split("\n")[0]),
          ),
        );
      console.log("ink support", JSON.stringify(ink.slice(0, 6)));
      assert(
        ink.some(
          ([x, y, u, v]) =>
            Math.abs(Math.hypot(x - u, y - v) - 500) < 4 && Math.abs(y - v) < 2,
        ),
      );
      console.log("clean dimensions", segments.length, span(0), span(1));
      assert(Math.abs(span(0) - 700) < 3);
      assert(Math.abs(span(1) - 350) < 3);
      assert.equal(await get(), original);
      assert.deepEqual(await download(page, "#paperPng", ".png"), before);
      await page.waitForFunction(() => !PlateStudio.busy());
    }
    if (large) await verifyTiles(page, download);
    else {
      assert.equal(await page.locator("#paperTileZip").count(), 0);
      await verifyPaperExport(page, download, false);
      if (dark) {
        await page.click("#fusionClose");
        await page.click("#copyOpen");
        await page.waitForFunction(() => !PlateStudio.busy());
        assert(await page.isVisible("#paperRegion"));
        assert.equal(await page.locator("#copyAssist canvas").count(), 2);
        assert.match(await page.textContent("#copyAssist"), /3 对控制点/);
        console.log("copy anchors restored");
      }
    }
  } finally {
    await page.close();
  }
}
async function sheetDraft(browser) {
  const p = await browser.newPage({ offline: true });
  p.setDefaultTimeout(10000);
  try {
    await p.goto(pathToFileURL(join(dist, "plate.html")).href);
    await p.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    const png = await p.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 2600;
      c.height = 1600;
      const g = c.getContext("2d");
      g.fillStyle = "#25262b";
      g.fillRect(0, 0, 2600, 1600);
      g.fillStyle = "#c6d7e1";
      g.fillRect(80, 80, 2440, 1440);
      const pages = PlateTargets.pdf("A4", true).split("\nstream\n").slice(1);
      for (const i of [0, 3]) {
        g.save();
        g.translate(i ? 2300 : 200, 200);
        if (i) g.rotate(Math.PI / 2);
        g.scale(4, 4);
        g.fillStyle = "white";
        g.fillRect(0, 0, 210, 297);
        g.fillStyle = "black";
        g.beginPath();
        for (const line of pages[i].split("\nf\n")[0].split("\n")) {
          if (!line.endsWith(" re")) continue;
          const [x, y, d] = line.split(" ").map((v) => (Number(v) * 25.4) / 72);
          g.rect(x, 297 - y - d, d, d);
        }
        g.fill();
        g.restore();
      }
      return c.toDataURL().split(",")[1];
    });
    const file = {
      name: "two.png",
      mimeType: "image/png",
      buffer: Buffer.from(png, "base64"),
    };
    await p.setInputFiles("#photoInput", file);
    await p.waitForFunction(() => PlateWorkbench.state.H);
    const state = () =>
      p.evaluate(() => {
        const w = PlateWorkbench.state;
        return [w.H, w.auto.outer, w.res.multitarget.sheets.length];
      });
    const before = await state();
    assert.equal(before[2], 2);
    const curves = await p.evaluate(async () => {
      const items = [];
      for (const k1 of [-0.17, 0.24]) {
        const cam = { fx: 560, fy: 520, cx: 320, cy: 240 },
          dist = { k1, k2: 0.025, p1: 0.006, p2: -0.004 };
        const corners = [
          [82, 66],
          [267, 91],
          [231, 410],
          [46, 385],
        ];
        const make = async (paper) => {
          const c = document.createElement("canvas");
          c.width = 640;
          c.height = 480;
          const ctx = c.getContext("2d");
          ctx.fillStyle = "rgb(21,70,112)";
          ctx.fillRect(0, 0, 640, 480);
          if (paper) {
            ctx.beginPath();
            for (let i = 0; i < 4; i++) {
              const a = corners[i],
                b = corners[(i + 1) % 4];
              for (let j = 0; j < 512; j++) {
                const x = (a[0] + ((b[0] - a[0]) * j) / 512 - 320) / 560,
                  y = (a[1] + ((b[1] - a[1]) * j) / 512 - 240) / 520,
                  r = x * x + y * y;
                const u =
                    320 +
                    560 *
                      (x * (1 + k1 * r + 0.025 * r * r) +
                        0.012 * x * y -
                        0.004 * (3 * x * x + y * y)),
                  v =
                    240 +
                    520 *
                      (y * (1 + k1 * r + 0.025 * r * r) +
                        0.006 * (x * x + 3 * y * y) -
                        0.008 * x * y);
                ctx.lineTo(u, v);
              }
            }
            ctx.closePath();
            ctx.fillStyle = "white";
            ctx.fill();
          }
          return new Promise((resolve) => c.toBlob(resolve, "image/png"));
        };
        const row = {
          file: await make(true),
          imgW: 640,
          imgH: 480,
          H: [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ],
          index: 0,
          group: 1,
          primary: true,
          sheets: [corners],
          cam,
          dist,
        };
        const donor = {
          ...row,
          index: 1,
          primary: false,
          file: await make(false),
          sheets: [],
        };
        const opts = { maskSheets: true, maxSide: 640 };
        const solo = await PlateMosaic.render([row], {}, opts);
        const combined = await PlateMosaic.render(
          [row, donor],
          { transforms: { 1: { cos: 1, sin: 0, tx: 0, ty: 0 } } },
          opts,
        );
        for (const [input, reference] of [
          [[row], solo],
          [[row, donor], combined],
        ]) {
          const width = reference.canvas.width,
            height = reference.canvas.height,
            expected = reference.canvas
              .getContext("2d")
              .getImageData(0, 0, width, height).data;
          let samples = 0,
            parts = 0;
          const counts = new Uint8Array(width * height);
          const tiled = await PlateMosaic.renderTiles(
            input,
            { transforms: { 1: { cos: 1, sin: 0, tx: 0, ty: 0 } } },
            { ...opts, tileSize: 193 },
            async ({ x, y, canvas }) => {
              const actual = canvas
                .getContext("2d")
                .getImageData(0, 0, canvas.width, canvas.height).data;
              parts++;
              for (let j = 0; j < canvas.height; j++)
                for (let i = 0; i < canvas.width; i++) {
                  const a = (y + j) * width + x + i,
                    b = j * canvas.width + i;
                  counts[a]++;
                  samples++;
                  for (let channel = 0; channel < 4; channel++)
                    if (actual[b * 4 + channel] !== expected[a * 4 + channel])
                      throw Error(`tile difference ${x + i},${y + j}`);
                }
            },
          );
          if (
            samples !== width * height ||
            !counts.every((x) => x === 1) ||
            parts !== tiled.count ||
            tiled.paperCoverage.missing !== reference.paperCoverage.missing
          )
            throw Error("tile coverage drift");
          items.push({
            tiled: true,
            k1,
            parts,
            samples,
            missing: tiled.paperCoverage.missing,
          });
        }
        const stats = (m) => {
          const c = m.canvas,
            data = c
              .getContext("2d")
              .getImageData(0, 0, c.width, c.height).data;
          let leak = 0,
            valid = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3]) {
              valid++;
              if (data[i] > 21 || data[i + 1] > 70 || data[i + 2] > 112) leak++;
            }
          }
          const at = (x, y) => {
            const i = Math.floor((x - m.bounds.minX) / m.mmPerPx),
              j = Math.floor((y - m.bounds.minY) / m.mmPerPx);
            return data[4 * (j * c.width + i) + 3];
          };
          return {
            leak,
            valid,
            inner: at(150, 200),
            near: at(277, 91),
            ...m.paperCoverage,
          };
        };
        items.push({ k1, solo: stats(solo), combined: stats(combined) });
      }
      return items;
    });
    console.log("distorted masks", JSON.stringify(curves));
    assert.equal(curves.filter((v) => v.tiled).length, 4);
    for (const { solo, combined } of curves.filter((v) => !v.tiled)) {
      assert.equal(solo.leak, 0);
      assert.equal(combined.leak, 0);
      assert.equal(solo.inner, 0);
      assert.equal(solo.near, 255);
      assert.equal(combined.inner, 255);
      assert(solo.missing > 30000);
      assert.equal(solo.missing, combined.filled);
      assert.equal(combined.missing, 0);
    }
    const coverage = await p.evaluate(async () => {
      const w = PlateWorkbench.state;
      const row = {
        file: w.sourceFile,
        H: w.H,
        index: 0,
        group: 1,
        primary: true,
        imgW: w.imgW,
        imgH: w.imgH,
        sheets: w.sheets,
      };
      const masked = await PlateMosaic.render(
        [row],
        {},
        { maxSide: 700, maskSheets: true },
      );
      const plain = await PlateMosaic.render([row], {}, { maxSide: 700 });
      const a = masked.canvas
        .getContext("2d")
        .getImageData(0, 0, masked.canvas.width, masked.canvas.height).data;
      const b = plain.canvas
        .getContext("2d")
        .getImageData(0, 0, plain.canvas.width, plain.canvas.height).data;
      let removed = 0,
        retained = 0;
      for (let i = 3; i < a.length; i += 4) {
        if (b[i] && !a[i]) removed++;
        if (a[i]) retained++;
      }
      return {
        removed,
        retained,
        centers: w.sheets.map((poly) => {
          const coord = (k) => poly.reduce((sum, p) => sum + p[k], 0) / 4;
          const x = Math.floor(
              (coord(0) - masked.bounds.minX) / masked.mmPerPx,
            ),
            y = Math.floor((coord(1) - masked.bounds.minY) / masked.mmPerPx);
          return a[4 * (y * masked.canvas.width + x) + 3];
        }),
      };
    });
    assert.deepEqual(coverage.centers, [0, 0]);
    assert(coverage.removed > 0 && coverage.retained > 0);
    console.log("paper mask", coverage);
    assert.equal(await p.locator("#sheetRows input").count(), 0);
    await p.click("#sheetCheck summary");
    const inputs = p.locator("#sheetRows input"),
      save = p.locator("#sheetDraftBtn");
    await inputs.first().waitFor();
    assert.equal(await inputs.count(), 4);
    assert(await save.isDisabled());
    for (const [i, v] of [150, 232.65, 151, 150].entries())
      await inputs.nth(i).fill(String(v));
    assert(await save.isDisabled());
    await inputs.last().fill("235");
    assert(await save.isEnabled());
    const record = JSON.parse(
      (await download(p, "#sheetDraftBtn", ".json")).toString(),
    );
    assert.deepEqual(record, {
      version: 1,
      applied: false,
      format: "A4",
      sheets: [
        { role: "TL", xMm: 150, yMm: 232.65 },
        { role: "BR", xMm: 151, yMm: 235 },
      ],
    });
    const preview = p.locator("#sheetPreviewBtn"),
      output = p.locator("#sheetPreview");
    await p.click("[data-tool=inner]");
    await p.evaluate(() =>
      document.querySelector("#wbStage").scrollIntoView({ block: "center" }),
    );
    for (const x of [225, 260]) {
      const pos = await p.evaluate((x) => {
        const rect = PlateWorkbench.state.glCanvas.getBoundingClientRect(),
          v = PlateWorkbench.planeToScreen([x, 120]);
        return [v[0] + rect.left, v[1] + rect.top];
      }, x);
      await p.mouse.click(...pos);
    }
    await p.keyboard.press("Escape");
    assert(
      await p.evaluate(() => PlateWorkbench.state.segments.inner.length > 0),
    );
    const beforeDxf = await download(p, "#wbDxfBtn", ".dxf");
    await preview.click();
    const result = await output.textContent();
    console.log("xy preview", result);
    const verdict = p.locator("#sheetVerdict"),
      next = p.locator("#sheetNextBtn"),
      numbers = p.locator("#sheetBreakdown");
    assert.doesNotMatch(await verdict.textContent(), /仅供对照：/);
    await p.evaluate(() => {
      const w = PlateWorkbench.state;
      window.savedCrop = w.crop;
      w.crop = [0, 0, 200, 160];
    });
    await preview.click();
    assert.match(await verdict.textContent(), /裁剪范围/);
    await p.evaluate(() => {
      PlateWorkbench.state.crop = window.savedCrop;
      delete window.savedCrop;
    });
    await p.selectOption("#printMode", "native", { force: true });
    assert(await output.isHidden());
    await preview.click();
    assert.match(await verdict.textContent(), /用纸设置已变/);
    await p.selectOption("#printMode", "auto", { force: true });
    assert(await output.isHidden());
    await preview.click();
    const savedPreviewProject = await download(p, "#projectSave", ".plate");
    await p.waitForFunction(() => !PlateStudio.busy());
    const pair = async (scale = 0) => {
      await p.click("#sheetPair summary");
      await p.locator("#pairView").waitFor();
      const measure = await p.evaluate(() => {
        const [a, b] = ["pairBefore", "pairAfter"].map((id) =>
          document.getElementById(id),
        );
        const pixels = (c) =>
          c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        const u = pixels(a),
          v = pixels(b);
        let diff = 0,
          seen = 0;
        for (let i = 0; i < u.length; i += 4) {
          if (u[i + 3] && v[i + 3]) seen++;
          if (
            u[i] !== v[i] ||
            u[i + 1] !== v[i + 1] ||
            u[i + 2] !== v[i + 2] ||
            u[i + 3] !== v[i + 3]
          )
            diff++;
        }
        return {
          width: a.width,
          height: a.height,
          spans: [u, v].map((data) =>
            [true, false].map((horizontal) => {
              const n = horizontal ? a.width : a.height;
              let left = n,
                right = -1;
              for (let k = 0; k < n; k++) {
                const j = horizontal
                  ? Math.floor(a.height / 2) * a.width + k
                  : k * a.width + Math.floor(a.width / 2);
                if (data[4 * j] > 125 && data[4 * j + 3] > 128) {
                  left = Math.min(left, k);
                  right = k;
                }
              }
              return right - left + 1;
            }),
          ),
          sameGrid: a.width === b.width && a.height === b.height,
          seen,
          diff,
        };
      });
      assert(
        measure.sameGrid &&
          measure.width <= 1280 &&
          measure.height <= 1280 &&
          measure.seen > measure.width * measure.height * 0.8,
      );
      console.log("sheet pair", JSON.stringify(measure));
      if (scale)
        for (const [i, size] of measure.spans[0].entries()) {
          assert(size > 500);
          assert(Math.abs(measure.spans[1][i] - size * scale) <= 2);
        }
      const sampleCad = () =>
        p.evaluate(() =>
          ["pairBefore", "pairAfter"].map((id) => {
            const c = document.getElementById(id),
              pixels = c
                .getContext("2d")
                .getImageData(0, 0, c.width, c.height).data;
            let red = 0,
              sum = 0,
              hash = 0;
            for (let i = 0; i < pixels.length; i += 4) {
              if (
                pixels[i] > 215 &&
                pixels[i + 1] < 60 &&
                pixels[i + 2] < 130
              ) {
                red++;
                sum += (i / 4) % c.width;
              }
              for (let j = 0; j < 4; j++)
                hash = (Math.imul(hash, 31) + pixels[i + j]) | 0;
            }
            return [red, sum / red, hash];
          }),
        );
      const history = () =>
        p.evaluate(() => {
          const w = PlateWorkbench.state;
          return {
            history: w.history,
            future: w.future,
            H: w.H,
            segments: w.segments,
            auto: w.auto,
            active: w.active,
            crop: w.crop,
            theta: w.theta,
          };
        });
      const saved = await history();
      assert(saved.history.length);
      const rewind = p.locator("#pairRevertBtn");
      const plain = await sampleCad();
      await rewind.click();
      assert.deepEqual(await sampleCad(), [plain[0], plain[0]]);
      await rewind.click();
      assert.deepEqual(await sampleCad(), plain);
      await p.click("#pairCadBtn");
      const overlay = await sampleCad();
      assert(
        overlay.every(([count]) => count > 10),
        JSON.stringify(overlay),
      );
      if (scale) {
        assert(overlay[1][1] > overlay[0][1]);
        console.log(
          "CAD red centers",
          overlay.map((x) => x[1]),
        );
      }
      for (let n = 0; n < 3; n++) {
        await rewind.click();
        assert.deepEqual(await sampleCad(), [overlay[0], overlay[0]]);
        assert.match(await p.textContent("#pairCaption"), /已撤回/);
        await rewind.click();
        assert.deepEqual(await sampleCad(), overlay);
      }
      await p.click("#pairCadBtn");
      assert.deepEqual(await sampleCad(), plain);
      assert.deepEqual(await history(), saved);
      return measure.diff;
    };
    assert((await pair()) > 0);
    await p.click("#sheetPair summary");
    await p.waitForFunction(
      () => document.querySelector("#pairBefore").width === 0,
    );
    assert.match(await verdict.textContent(), /拟合偏差增大/);
    assert(await numbers.isHidden());
    await next.click();
    assert(await inputs.first().evaluate((n) => document.activeElement === n));
    await p.click("#sheetNumbers summary");
    assert(await numbers.isVisible());
    assert.match(result, /横向变为/);
    assert.match(result, /偏差增大/);
    assert.match(result, /未应用/);
    await preview.click();
    assert.equal(await output.textContent(), result);
    await inputs.first().fill("");
    assert(await preview.isDisabled());
    assert(await output.isHidden());
    for (const [i, v] of [150, 235, 150, 235].entries())
      await inputs.nth(i).fill(String(v));
    await preview.click();
    assert.match(
      await output.textContent(),
      /横向变为 100\.000 mm，纵向变为 100\.000 mm/,
    );
    assert.equal(await pair(), 0);
    await p.click("#sheetPair summary");
    const bad = await p.evaluate(() =>
      JSON.parse(window.wasm_bindgen.preview_sheet_xy("{}")),
    );
    assert.equal(bad.ok, false);
    assert.match(await verdict.textContent(), /没有独立尺量/);
    assert(await numbers.isHidden());
    await next.click();
    assert(
      await p
        .locator("#linePhoto")
        .evaluate((n) => document.activeElement === n),
    );
    const photo = p.locator("#linePhoto"),
      lengths = p.locator("#lineLengths input");
    await p.waitForFunction(
      () => document.querySelector("#linePhoto").width > 0,
    );
    const point = async (x, y) => {
      const box = await photo.boundingBox();
      await photo.click({
        position: { x: (box.width * x) / 2600, y: (box.height * y) / 1600 },
      });
    };
    await point(80, 80);
    await preview.click();
    assert.match(await output.textContent(), /两个端点/);
    await point(2520, 80);
    await lengths.first().fill("610");
    await preview.click();
    assert.match(await output.textContent(), /只核对了一条线/);
    const fineCanvas = p.locator("#fineCanvas");
    const radiusMm = async () =>
      Number((await output.textContent()).match(/上限 ±([0-9.]+)/)[1]);
    const rough = await radiusMm();
    assert(rough > 1);
    await p.click("#lineFine summary");
    await p.waitForFunction(
      () => document.querySelector("#fineCanvas").width === 320,
    );
    const refineCenter = async (i) => {
      await p.selectOption("#finePoint", String(i));
      const box = await fineCanvas.boundingBox();
      await fineCanvas.click({
        position: { x: box.width / 2, y: box.height / 2 },
      });
      await preview.click();
      return radiusMm();
    };
    await p.selectOption("#fineScale", "16");
    await preview.click();
    assert.equal(await radiusMm(), rough);
    await fineCanvas.press("Shift+ArrowLeft");
    await preview.click();
    assert(Math.abs((await radiusMm()) - rough) < 0.005);
    await p.click("#fineRestoreBtn");
    const mixed = await refineCenter(0),
      fine = await refineCenter(1);
    console.log("pick mm", rough, mixed, fine);
    assert(rough > mixed && mixed > fine && Math.abs(fine - 0.5) < 0.01);
    await p.click("#lineFine summary");
    const baseLength = Number(
      (await output.textContent()).match(
        /线 1 实测 [0-9.]+ mm：标称 ([0-9.]+)/,
      )[1],
    );
    for (const [err, text] of [
      [1, "预览在容差内"],
      [1.9, "请放大复点"],
      [2.1, "请放大复点"],
      [3, "仍超限"],
    ]) {
      await lengths.first().fill((baseLength + err).toFixed(3));
      await preview.click();
      const s = await output.textContent();
      assert(s.includes(text), s);
      assert.match(s, /预览选点影响上限/);
      if (err === 2.1) {
        assert.doesNotMatch(s, /新增超限|仍超限/);
        console.log("boundary", s);
        assert.equal(await next.textContent(), "放大复点");
        await next.click();
        assert(await fineCanvas.evaluate((n) => document.activeElement === n));
        await p.selectOption("#finePoint", "1");
        await p.click("#lineFine summary");
      }
    }
    await lengths.first().fill("610");
    await preview.click();
    await p.click("#lineFine summary");
    const lens = p.locator("#fineCanvas");
    const coords = async () => {
      const s = await p.locator("#finePosition").textContent();
      return s.match(/[0-9.]+/g).map(Number);
    };
    await p.waitForFunction(
      () => document.querySelector("#fineCanvas").width === 320,
    );
    assert.equal(await p.locator("#finePoint").inputValue(), "1");
    await p.selectOption("#finePoint", "0");
    await p.click("#fineRestoreBtn");
    const initial = await coords();
    await preview.click();
    assert.equal(await radiusMm(), mixed);
    const originalPreview = await output.textContent();
    await lens.press("ArrowRight");
    assert(await output.isHidden());
    await lens.press("Shift+ArrowDown");
    const step = await coords();
    assert.equal(step[2], initial[2]);
    assert(
      Math.abs(step[0] - initial[0] - 1) < 0.011 &&
        Math.abs(step[1] - initial[1] - 0.1) < 0.011,
    );
    await preview.click();
    assert.notEqual(await output.textContent(), originalPreview);
    await p.click("#fineRestoreBtn");
    await preview.click();
    assert.equal(await output.textContent(), originalPreview);
    for (const width of [320, 192]) {
      await lens.evaluate((c, w) => {
        c.style.width = w + "px";
      }, width);
      for (const scale of [4, 8, 16]) {
        await p.click("#fineRestoreBtn");
        assert.deepEqual(await coords(), initial);
        await p.selectOption("#fineScale", String(scale));
        const rect = await lens.boundingBox();
        await lens.click({
          position: {
            x: rect.width * (0.5 + ((80 - initial[0]) * scale) / 320),
            y: rect.height * (0.5 + ((80 - initial[1]) * scale) / 320),
          },
        });
        const q = await coords();
        const err = Math.hypot(q[0] - 80, q[1] - 80);
        console.log(
          "fine-point",
          width,
          scale,
          Math.hypot(initial[0] - 80, initial[1] - 80).toFixed(3),
          err.toFixed(3),
        );
        assert(err < (2.1 * 320) / rect.width / scale);
      }
    }
    await p.click("#fineRestoreBtn");
    await p.selectOption("#finePoint", "1");
    await p.click("#lineFine summary");
    assert.equal(await lengths.first().inputValue(), "610");
    await p.click("#lineFine summary");
    await refineCenter(0);
    await p.click("#lineFine summary");
    await point(80, 80);
    await point(80, 1520);
    await lengths.last().fill("360");
    await p.click("#lineFine summary");
    await refineCenter(2);
    await refineCenter(3);
    await p.click("#lineFine summary");
    await preview.click();
    assert.match(await verdict.textContent(), /所选核对线的预览偏差在容差内/);
    assert(await next.isHidden());
    for (const [i, v] of [151.5, 237.35, 151.5, 237.35].entries())
      await inputs.nth(i).fill(String(v));
    await preview.click();
    const warning = await output.textContent();
    console.log("axis checks", warning);
    assert.match(warning, /新增超限/);
    assert.match(await verdict.textContent(), /线 1 预览超限/);
    assert.equal(await next.textContent(), "检查标靶尺寸");
    assert.match(warning, /线 2 实测 360/);
    assert.match(warning, /变差/);
    assert.match(warning, /已选不同方向/);
    assert((await pair(1.01)) > 0);
    await p.click("#undoCheckBtn");
    assert(await output.isHidden());
    assert.equal(await lengths.count(), 1);
    assert.equal(await p.locator("#pairAfter").evaluate((c) => c.width), 0);
    await point(2520, 80);
    await lengths.last().fill("610");
    await preview.click();
    assert.match(await output.textContent(), /方向太接近/);
    assert.match(await verdict.textContent(), /预览超限/);
    for (const [i, v] of [150, 235, 150, 235].entries())
      await inputs.nth(i).fill(String(v));
    await p.click("#lineFine summary");
    await refineCenter(2);
    await refineCenter(3);
    await p.click("#lineFine summary");
    assert.match(await verdict.textContent(), /另一方向/);
    await point(8, 8);
    await point(36, 8);
    await p.click("#lineFine summary");
    await p.selectOption("#fineScale", "4");
    await p.selectOption("#finePoint", "4");
    const startPt = await coords();
    await lens.click({ position: { x: 2, y: 2 } });
    assert.match(await p.locator("#finePosition").textContent(), /超出照片/);
    await p.selectOption("#finePoint", "5");
    const endPt = await coords(),
      bb = await lens.boundingBox();
    await lens.click({
      position: {
        x: bb.width * (0.5 + (startPt[0] - endPt[0]) / 80),
        y: bb.height * (0.5 + (startPt[1] - endPt[1]) / 80),
      },
    });
    assert.match(await p.locator("#finePosition").textContent(), /两点太近/);
    assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), beforeDxf);
    await p.click("#wbUndoBtn");
    assert(await p.isEnabled("#wbRedoBtn"));
    await p.click("#wbRedoBtn");
    assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), beforeDxf);
    console.log("preview rollback: CAD history, undo/redo and DXF OK");
    assert.deepEqual(await state(), before);
    await p.click("#wbCloseBtn");
    if (await p.isVisible("#wbCloseDialog")) await p.click("#wbCloseDiscard");
    await p.waitForFunction(() => !PlateWorkbench.state.H);
    assert.equal(await inputs.count(), 0);
    assert.equal(await lengths.count(), 0);
    assert.equal(await photo.evaluate((c) => c.width), 0);
    assert.equal(await lens.evaluate((c) => c.width), 0);
    assert.equal(await p.locator("#finePoint option").count(), 0);
    await p.setInputFiles("#projectInput", {
      name: "candidate-roundtrip.plate",
      mimeType: "application/octet-stream",
      buffer: savedPreviewProject,
    });
    await p.waitForFunction(
      () =>
        !PlateStudio.busy() &&
        PlateWorkbench.state.H &&
        document
          .querySelector("#projectStatus")
          .textContent.includes("项目已打开"),
    );
    assert.deepEqual(await state(), before);
    assert(await output.isHidden());
    assert.equal(await inputs.count(), 0);
    assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), beforeDxf);
    await p.click("#sheetCheck summary");
    await inputs.first().waitFor();
    assert.equal(await inputs.first().inputValue(), "");
    assert(await preview.isDisabled());
    for (const [i, v] of [150, 232.65, 151, 235].entries())
      await inputs.nth(i).fill(String(v));
    await preview.click();
    const expected = await numbers.textContent();
    await p.click("#rememberSheetBtn");
    await inputs.first().fill("149");
    const storedProject = await download(p, "#projectSave", ".plate");
    await p.waitForFunction(() => !PlateStudio.busy());
    const storedDoc = await PlateProject.unpack(new Blob([storedProject]));
    assert.deepEqual(storedDoc.rows[0].sheetDraft, record);
    const reopen = async (buffer) => {
      await p.click("#wbCloseBtn");
      if (await p.isVisible("#wbCloseDialog")) await p.click("#wbCloseDiscard");
      await p.waitForFunction(() => !PlateWorkbench.state.H);
      await p.setInputFiles("#projectInput", {
        name: "remember.plate",
        mimeType: "application/octet-stream",
        buffer,
      });
      await p.waitForFunction(
        () => !PlateStudio.busy() && PlateWorkbench.state.H,
      );
      await p.click("#sheetCheck summary");
      await inputs.first().waitFor();
    };
    await reopen(storedProject);
    assert.equal(await inputs.first().inputValue(), "150");
    assert.equal(await numbers.textContent(), expected);
    assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), beforeDxf);
    storedDoc.rows[0].sheetDraft.sheets[0].role = "TR";
    const wrong = await PlateProject.pack(storedDoc.rows, storedDoc.meta);
    await reopen(Buffer.from(await wrong.arrayBuffer()));
    assert.equal(await inputs.first().inputValue(), "");
    assert(await preview.isDisabled());
    assert.match(await p.textContent("#memorySheetStatus"), /未填入/);
    await p.click("#forgetSheetBtn");
    const removed = await download(p, "#projectSave", ".plate");
    await p.waitForFunction(() => !PlateStudio.busy());
    assert.equal(
      (await PlateProject.unpack(new Blob([removed]))).rows[0].sheetDraft,
      undefined,
    );
    console.log("sheet draft archive: re-solve, mismatch, removal and DXF OK");
    await p.click("#wbCloseBtn");
    if (await p.isVisible("#wbCloseDialog")) await p.click("#wbCloseDiscard");
    await p.waitForFunction(() => !PlateWorkbench.state.H);
    console.log("sheet compatibility: stale settings, crop, reopen and DXF OK");
    // 纸张独立缩放打印图案，样板边界和留出核验线不随纸变化。
    for (const angle of [0, 35, 90]) {
      const png = await p.evaluate((angle) => {
        const c = document.createElement("canvas");
        c.width = 3200;
        c.height = 1840;
        const g = c.getContext("2d");
        g.fillStyle = "#25262b";
        g.fillRect(0, 0, 3200, 1840);
        g.fillStyle = "#c6d7e1";
        g.fillRect(80, 80, 3040, 1680);
        const pages = PlateTargets.pdf("A4", true).split("\nstream\n").slice(1);
        for (const i of [0, 3]) {
          g.save();
          g.translate(i ? 2380 : 760, 920);
          g.rotate(i ? (angle * Math.PI) / 180 : 0);
          g.scale(4, 4);
          g.fillStyle = "white";
          g.fillRect(-105, -148.5, 210, 297);
          g.scale(i ? 1.012 : 0.988, i ? 0.992 : 1.008);
          g.translate(-105, -148.5);
          g.fillStyle = "black";
          g.beginPath();
          for (const line of pages[i].split("\nf\n")[0].split("\n")) {
            if (!line.endsWith(" re")) continue;
            const [x, y, d] = line
              .split(" ")
              .map((v) => (Number(v) * 25.4) / 72);
            g.rect(x, 297 - y - d, d, d);
          }
          g.fill();
          g.restore();
        }
        return c.toDataURL().split(",")[1];
      }, angle);
      await p.setInputFiles("#photoInput", {
        ...file,
        name: `scaled-${angle}.png`,
        buffer: Buffer.from(png, "base64"),
      });
      await p.waitForFunction(() => PlateWorkbench.state.H);
      const result = await p.evaluate(() => {
        const w = PlateWorkbench.state,
          markers = w.res.markers;
        const a = [80, 80],
          b = [3120, 80],
          c = [80, 1760],
          d = [3120, 1760],
          checks = [
            [a, b],
            [a, c],
            [a, d],
            [b, c],
            [c, d],
            [b, d],
          ];
        const solve = (reverse, lines = checks, scale = 1) => {
          const spans = [
            [148.2, 236.88],
            [151.8, 233.12],
          ];
          if (reverse) spans.reverse();
          return JSON.parse(
            window.wasm_bindgen.preview_sheet_xy(
              JSON.stringify({
                format: "A4",
                markers,
                checks: lines,
                sheets: spans.map(([xMm, yMm], i) => ({
                  role: i ? "BR" : "TL",
                  xMm: xMm * scale,
                  yMm: yMm * scale,
                })),
              }),
            ),
          );
        };
        return {
          good: solve(false),
          wrong: solve(true),
          common: solve(false, checks, 1.01),
          zero: solve(false, [[a, a]]).ok,
          control: solve(false, []).after,
          count: markers.length,
        };
      });
      assert.equal(result.count, 8);
      assert(result.good.ok, JSON.stringify(result));
      assert.equal(result.zero, false);
      assert.equal(result.control, result.good.after);
      const truth = [
        760,
        420,
        Math.hypot(760, 420),
        Math.hypot(760, 420),
        760,
        420,
      ];
      const errors = (res, i) =>
        res.checks.map((v, j) => +(v[i] - truth[j]).toFixed(4));
      const nominal = errors(result.good, 0),
        corrected = errors(result.good, 1),
        wrong = result.wrong.ok ? errors(result.wrong, 1) : result.wrong.error;
      console.log(
        "xy-distance",
        JSON.stringify({
          angle,
          nominal,
          corrected,
          wrong,
          common: errors(result.common, 1),
          rms: [result.good.after, result.common.after],
        }),
      );
      const peak = (a) => Math.max(...a.map(Math.abs));
      assert(peak(corrected) < peak(nominal));
      assert(peak(corrected) < 0.25);
      assert(Math.abs(result.good.after - result.common.after) < 0.001);
      assert(peak(errors(result.common, 1)) > 8);
      if (Array.isArray(wrong)) assert(peak(corrected) < peak(wrong));
      if (angle === 90) {
        await p.click("[data-tool=inner]");
        await p.evaluate(() =>
          document
            .querySelector("#wbStage")
            .scrollIntoView({ block: "center" }),
        );
        for (const x of [250, 350]) {
          const pos = await p.evaluate((x) => {
            const r = PlateWorkbench.state.glCanvas.getBoundingClientRect(),
              v = PlateWorkbench.planeToScreen([x, 120]);
            return [r.left + v[0], r.top + v[1]];
          }, x);
          await p.mouse.click(...pos);
        }
        await p.keyboard.press("Escape");
        const original = await download(p, "#wbDxfBtn", ".dxf");
        const copy = p.locator("#sheetCopyBtn");
        await p.click("#sheetCheck summary");
        for (const [i, v] of [148.2, 236.88, 151.8, 233.12].entries())
          await inputs.nth(i).fill(String(v));
        await p.click("#rememberSheetBtn");
        await preview.click();
        assert(await copy.isHidden());
        await p.click("#checkLines summary");
        await p.waitForFunction(
          () => document.querySelector("#linePhoto").width > 0,
        );
        const endpoints = [
          [80, 80],
          [3120, 80],
          [80, 80],
          [80, 1760],
        ];
        for (const [x, y] of endpoints) {
          const box = await photo.boundingBox();
          await photo.click({
            position: { x: (box.width * x) / 3200, y: (box.height * y) / 1840 },
          });
        }
        await lengths.first().fill("760");
        await lengths.last().fill("420");
        await p.click("#lineFine summary");
        await p.selectOption("#fineScale", "8");
        for (const [i, [x, y]] of endpoints.entries()) {
          await p.selectOption("#finePoint", String(i));
          const [u, v] = await coords(),
            box = await lens.boundingBox();
          await lens.click({
            position: {
              x: box.width * (0.5 + (x - u) / 40),
              y: box.height * (0.5 + (y - v) / 40),
            },
          });
        }
        await preview.click();
        console.log(
          "copy guard",
          await verdict.textContent(),
          await numbers.textContent(),
        );
        assert(await copy.isVisible());
        await lengths.first().fill("720");
        await preview.click();
        assert(await copy.isHidden());
        assert.match(await verdict.textContent(), /超限/);
        await lengths.first().fill("760");
        await preview.click();
        assert(await copy.isVisible());
        await copy.click();
        const trial = p.locator("[data-sheet-trial]");
        const snapshot = () =>
          p.evaluate(() => {
            const w = PlateWorkbench.state;
            return JSON.stringify([
              w.H,
              w.sheets,
              w.viewCenter,
              w.auto,
              w.segments,
              w.history,
              w.future,
            ]);
          });
        const beforeTrial = await snapshot();
        await trial.click();
        assert.match(await trial.textContent(), /返回原画布/);
        assert.equal(await snapshot(), beforeTrial);
        await p.evaluate(() =>
          PlateWorkbench.state.glCanvas.dispatchEvent(
            new MouseEvent("mousedown", {
              button: 0,
              bubbles: true,
              cancelable: true,
            }),
          ),
        );
        assert.match(await trial.textContent(), /试看校正/);
        assert.equal(await snapshot(), beforeTrial);
        const correctedDxf = await download(p, "#sheetCopyDxfBtn", ".dxf");
        assert(!original.equals(correctedDxf));
        const coordsOf = (buf) =>
          buf
            .toString()
            .split("\nLINE\n")
            .filter((s) => s.startsWith("8\nINNER\n"))
            .map((s) =>
              [10, 20, 11, 21].map((k) =>
                Number(s.split(`\n${k}\n`)[1].split("\n")[0]),
              ),
            );
        const [x1, y1, x2, y2] = coordsOf(correctedDxf)[0];
        const actualLength = Math.hypot(x1 - x2, y1 - y2);
        const expectedLength = await p.evaluate(() => {
          const w = PlateWorkbench.state;
          const [a, b] = w.segments.inner[0].points.map(([x, y]) => {
            const [a, b, c] = w.H.map(([m, n, t]) => x * m + y * n + t);
            return [a / c, b / c];
          });
          return Math.hypot(b[0] - a[0], b[1] - a[1]) / 4;
        });
        console.log("copy length mm", actualLength, expectedLength);
        assert(Math.abs(actualLength - expectedLength) < 0.15);
        await copy.click();
        assert(await p.locator("#sheetCopyDxfBtn").isHidden());
        await copy.click();
        assert.deepEqual(
          await download(p, "#sheetCopyDxfBtn", ".dxf"),
          correctedDxf,
        );
        const copyArchive = await download(p, "#sheetCopyProjectBtn", ".plate");
        const saved = await PlateProject.unpack(new Blob([copyArchive]));
        assert.equal(saved.rows.length, 1);
        assert.equal(saved.rows[0].sheetCopy.lines.length, 2);
        assert.equal(saved.rows[0].sheetDraft.applied, false);
        await reopen(copyArchive);
        assert.equal(await lengths.count(), 2);
        assert.equal(await lengths.first().inputValue(), "760");
        assert.equal(await lengths.last().inputValue(), "420");
        assert(await copy.isVisible(), await verdict.textContent());
        await copy.click();
        assert.deepEqual(
          await download(p, "#sheetCopyDxfBtn", ".dxf"),
          correctedDxf,
        );
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), original);
        await p.click("#wbSaveBtn");
        assert.match(await p.textContent("#wbSaveState"), /副本不覆盖/);
        const again = await download(p, "#projectSave", ".plate");
        await p.waitForFunction(() => !PlateStudio.busy());
        await reopen(again);
        await copy.click();
        assert.deepEqual(
          await download(p, "#sheetCopyDxfBtn", ".dxf"),
          correctedDxf,
        );
        console.log(
          "copy archive: original and corrected DXF stable after two reopens",
        );
        const apply = p.locator("[data-sheet-apply]");
        assert(await apply.isVisible());
        await apply.click();
        assert(await p.locator("#wbCoordBar").isVisible());
        const versionId = await p.evaluate(
          () => PlateWorkbench.state.coordVersion?.id,
        );
        assert.match(versionId, /^[0-9a-f]{16}$/);
        assert.match(await p.textContent("#wbCoordLabel"), new RegExp(versionId));
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), correctedDxf);
        const appliedArchive = await download(p, "#projectSave", ".plate");
        assert.deepEqual(
          (await PlateProject.unpack(new Blob([appliedArchive]))).rows[0]
            .coordVersion,
          { version: 1, kind: "sheet-measured", id: versionId },
        );
        await p.waitForFunction(() => !PlateStudio.busy());
        await reopen(appliedArchive);
        assert(await p.locator("#wbCoordBar").isVisible());
        assert.equal(
          await p.evaluate(() => PlateWorkbench.state.coordVersion?.id),
          versionId,
        );
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), correctedDxf);
        const numbersOf = (buf) =>
          buf.toString().match(/-?\d+\.\d{4}/g).map(Number);
        const closeDxf = (a, b) => {
          const x = numbersOf(a),
            y = numbersOf(b);
          assert.equal(x.length, y.length);
          assert(x.every((v, i) => Math.abs(v - y[i]) < 0.001));
        };
        await p.click("#wbCoordRollbackBtn");
        assert(await p.locator("#wbCoordBar").isHidden());
        assert.equal(
          await p.evaluate(() => PlateWorkbench.state.coordVersion),
          null,
        );
        closeDxf(await download(p, "#wbDxfBtn", ".dxf"), original);
        await p.keyboard.press("Control+z");
        assert.equal(
          await p.evaluate(() => PlateWorkbench.state.coordVersion?.id),
          versionId,
        );
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), correctedDxf);
        await p.click("#wbCoordRollbackBtn");
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), original);
        console.log("coord version: formal apply, reopen parity and rollback OK");
        await inputs.first().fill("149");
        assert(await copy.isHidden());
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), original);
        await p.click("#forgetSheetBtn");
        const detached = await download(p, "#projectSave", ".plate");
        await p.waitForFunction(() => !PlateStudio.busy());
        const detachedDoc = await PlateProject.unpack(new Blob([detached]));
        assert.equal(detachedDoc.rows[0].sheetDraft, undefined);
        assert.equal(detachedDoc.rows[0].sheetCopy, undefined);
        await reopen(detached);
        assert.equal(await inputs.first().inputValue(), "");
        await p.click("#wbSaveBtn");
        await p.waitForFunction(() => !PlateStudio.busy());
        assert.match(await p.textContent("#wbSaveState"), /副本不覆盖/);
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), original);
        console.log("copy cleared: original storage isolated");
        const twin = {
          ...saved.rows[0],
          index: 1,
          group: 2,
          sheetCopy: structuredClone(saved.rows[0].sheetCopy),
        };
        twin.sheetCopy.lines[0].mm = 760.4;
        const multi = await PlateProject.pack(
          [saved.rows[0], twin],
          saved.meta,
        );
        await reopen(Buffer.from(await multi.arrayBuffer()));
        const values = async () => {
          const buf = await download(p, "#projectSave", ".plate");
          await p.waitForFunction(() => !PlateStudio.busy());
          const doc = await PlateProject.unpack(new Blob([buf]));
          return doc.rows.map((r) => r.sheetCopy.lines[0].mm);
        };
        assert.deepEqual(await values(), [760, 760.4]);
        await p.click("#checkLines summary");
        await lengths.first().fill("700");
        await preview.click();
        assert(await copy.isHidden());
        assert.deepEqual(await values(), [760, 760.4]);
        await lengths.first().fill("760.2");
        await preview.click();
        await copy.click();
        assert.deepEqual(await values(), [760.2, 760.4]);
        await copy.click();
        assert.deepEqual(await values(), [760, 760.4]);
        await copy.click();
        const choose = async (i) => {
          await p
            .locator(`#batchReview article[data-index="${i}"]`)
            .getByRole("button", { name: /打开工作台/ })
            .click();
          await p.waitForFunction(
            (i) =>
              document.querySelector("#batchCancelActive").hidden &&
              document.querySelector(
                `#batchReview article[data-index="${i}"][aria-current=true]`,
              ),
            i,
          );
          await p.click("#sheetCheck summary");
          await inputs.first().waitFor();
        };
        await choose(1);
        assert.equal(await lengths.first().inputValue(), "760.4");
        await choose(0);
        assert.equal(await lengths.first().inputValue(), "760.2");
        assert.deepEqual(await values(), [760.2, 760.4]);
        assert.deepEqual(await download(p, "#wbDxfBtn", ".dxf"), original);
        console.log(
          "multi copy: same bytes, independent values, discard and cache OK",
        );
        await p.click("#batchCloseAll");
        if (await p.isVisible("#wbCloseDialog"))
          await p.click("#wbCloseDiscard");
        await p.waitForFunction(() => !PlateWorkbench.state.H);
        continue;
      }
      await p.click("#wbCloseBtn");
      if (await p.isVisible("#wbCloseDialog")) await p.click("#wbCloseDiscard");
      await p.waitForFunction(() => !PlateWorkbench.state.H);
    }
    await p.setInputFiles("#photoInput", await syntheticImage(p));
    await p.waitForFunction(() => PlateWorkbench.state.H);
    assert(await p.locator("#sheetCheck").isHidden());
    console.log("sheet draft: rotated TL/BR, invalid spans, export, reset OK");
  } finally {
    await p.close();
  }
}
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.EDGE_PATH || undefined,
    args: ["--enable-unsafe-swiftshader"],
  });
  await relayPaper(browser, pathToFileURL(join(dist, "plate.html")).href);
  await batchReuse(browser, pathToFileURL(join(dist, "plate.html")).href);
  await movedPaper(browser, pathToFileURL(join(dist, "plate.html")).href);
  await movedPaper(browser, pathToFileURL(join(dist, "plate.html")).href, true);
  await movedPaper(
    browser,
    pathToFileURL(join(dist, "plate.html")).href,
    false,
    true,
  );
  await sheetDraft(browser);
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
