// Run with `node ../tests/e2e/smoke.mjs` from web/. No photographs or fixture downloads.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const web = fileURLToPath(new URL("../../web/", import.meta.url));
const { chromium } = createRequire(join(web, "package.json"))("playwright");
const site = join(web, "dist", "site");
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

async function syntheticImage(page) {
  // 4 pixels/mm; a printed A4 target on a contrasting rectangular sheet.
  const base64 = await page.evaluate(async () => {
    const paper = new Image();
    paper.src = "data:image/svg+xml;base64," + btoa(PlateTargets.svg("A4"));
    await paper.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 2200;
    canvas.height = 1600;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#25262b";
    ctx.fillRect(0, 0, 2200, 1600);
    ctx.fillStyle = "#c6d7e1";
    ctx.fillRect(100, 100, 2000, 1400);
    ctx.fillStyle = "#101515";
    ctx.fillRect(1250, 1100, 630, 8);
    ctx.drawImage(paper, 240, 200, 840, 1188);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  return {
    name: "synthetic-a4.png",
    mimeType: "image/png",
    buffer: Buffer.from(base64, "base64"),
  };
}

async function download(page, selector, extension) {
  const [item] = await Promise.all([
    page.waitForEvent("download"),
    page.locator(selector).click(),
  ]);
  assert(
    item.suggestedFilename().endsWith(extension),
    item.suggestedFilename(),
  );
  const chunks = [];
  for await (const chunk of await item.createReadStream()) chunks.push(chunk);
  assert.equal(await item.failure(), null);
  const bytes = Buffer.concat(chunks);
  assert(bytes.length > 100, `Empty ${extension} download`);
  return bytes;
}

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
    assert(details.outer >= 4, "No sheet boundary detected");
    assert(
      Math.abs(Math.max(...details.size) - 500) < 4 &&
        Math.abs(Math.min(...details.size) - 350) < 4,
      "Unexpected synthetic dimensions",
    );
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
    page.once("dialog", (dialog) => dialog.accept());
    await page.click("#wbCloseBtn");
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
  await exercise(
    browser,
    "http",
    `http://127.0.0.1:${server.address().port}${prefix}index.html`,
  );
  await exercise(browser, "file", pathToFileURL(join(site, "index.html")).href);
  await exercise(
    browser,
    "offline",
    pathToFileURL(join(web, "dist", "plate.html")).href,
  );
} finally {
  server.close();
  server.closeAllConnections();
  await browser?.close();
}
