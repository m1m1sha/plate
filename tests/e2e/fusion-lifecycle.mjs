import assert from "node:assert/strict";
import { PlateProject } from "../../web/lib/project-io.ts";
import { digestPhoto } from "../../web/lib/observation-review.ts";
import { texturedPair } from "./fixture-images.mjs";
import { createRequire } from "node:module";
const { unzipSync } = createRequire(
  new URL("../../web/package.json", import.meta.url),
)("fflate");
export async function verifyTiles(page, download) {
  const btn = "#paperTileZip";
  await page.locator(btn).waitFor();
  let count = 0;
  const seen = () => count++;
  page.on("download", seen);
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    let attempts = 0;
    HTMLCanvasElement.prototype.toBlob = function (cb, ...args) {
      if (++attempts !== 2) return encode.call(this, cb, ...args);
      HTMLCanvasElement.prototype.toBlob = encode;
      window.delayedTile = this;
      encode.call(
        this,
        (blob) => {
          window.resumeTile = () => cb(blob);
        },
        ...args,
      );
    };
  });
  await page.click(btn);
  await page.waitForFunction(() => !!window.resumeTile);
  await page.click("#stopAlignment");
  await page.evaluate(() => window.resumeTile());
  await page.waitForFunction(() => !PlateStudio.busy());
  assert.equal(count, 0);
  assert.equal(await page.evaluate(() => window.delayedTile.width), 0);
  page.off("download", seen);
  const zip = unzipSync(await download(page, btn, ".zip"));
  await page.waitForFunction(() => !PlateStudio.busy());
  const meta = JSON.parse(Buffer.from(zip["scale.json"]).toString());
  const { width, height, tileSize, tiles, bounds, mmPerPx } = meta;
  assert.equal(meta.version, 2);
  assert(width * height > 8000000);
  assert.equal(
    tiles.length,
    Math.ceil(width / tileSize) * Math.ceil(height / tileSize),
  );
  assert.equal(Object.keys(zip).length, tiles.length + 1);
  await page.evaluate(
    ([w, h]) => {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      window.joined = c;
    },
    [width, height],
  );
  for (const [i, t] of tiles.entries()) {
    assert.equal(t.x, (i % Math.ceil(width / tileSize)) * tileSize);
    assert.equal(t.y, Math.floor(i / Math.ceil(width / tileSize)) * tileSize);
    assert.equal(t.width, Math.min(tileSize, width - t.x));
    assert.equal(t.height, Math.min(tileSize, height - t.y));
    assert.equal(t.minX, bounds.minX + t.x * mmPerPx);
    assert.equal(t.minY, bounds.minY + t.y * mmPerPx);
    await page.evaluate(
      async ({ t, b64 }) => {
        const im = await createImageBitmap(
          new Blob([Uint8Array.from(atob(b64), (x) => x.charCodeAt(0))], {
            type: "image/png",
          }),
        );
        if (im.width !== t.width || im.height !== t.height)
          throw Error("tile dimensions");
        window.joined.getContext("2d").drawImage(im, t.x, t.y);
        im.close();
      },
      { t, b64: Buffer.from(zip[t.image]).toString("base64") },
    );
  }
  const stats = await page.evaluate(() => {
    const c = window.joined,
      { width: w, height: h } = c,
      a = c.getContext("2d").getImageData(0, 0, w, h).data;
    let holes = 0,
      red = 0,
      green = 0,
      seamHoles = 0;
    for (let i = 0; i < w * h; i++) {
      const x = i % w,
        y = Math.floor(i / w);
      if (!a[4 * i + 3]) {
        holes++;
        if (
          x > 200 &&
          x < w - 200 &&
          y > 200 &&
          y < h - 200 &&
          (x % 2048 === 0 || y % 2048 === 0)
        )
          seamHoles++;
      }
      if (a[4 * i] === 255 && a[4 * i + 1] === 128) red++;
      if (a[4 * i] === 128 && a[4 * i + 1] === 255) green++;
    }
    c.width = 0;
    delete window.joined;
    return { holes, red, green, seamHoles };
  });
  console.log(
    "tile zip",
    JSON.stringify({ width, height, mmPerPx, count: tiles.length, ...stats }),
  );
  assert.equal(stats.seamHoles, 0);
  assert.equal(stats.holes, meta.paperCoverage.transparent);
  assert(stats.red > 30000 && stats.green > 30000);
  assert.equal(meta.paperCoverage.missing, 0);
}
export async function verifyPaperExport(page, download, hasHole) {
  const image = await download(page, "#paperPng", ".png");
  await page.waitForFunction(() => !PlateStudio.busy());
  const files = unzipSync(await download(page, "#paperZip", ".zip"));
  await page.waitForFunction(() => !PlateStudio.busy());
  const scale = JSON.parse(Buffer.from(files["scale.json"]).toString());
  assert.equal(Object.keys(files).length, 2);
  assert.deepEqual(Buffer.from(files[scale.image]), image);
  assert.equal(scale.image.includes("有缺口"), hasHole);
  assert.equal(scale.paperCoverage.missing > 0, hasHole);
  assert(scale.mmPerPx > 0);
  const b = scale.bounds;
  assert(Math.abs(b.maxX - b.minX - scale.width * scale.mmPerPx) < 1e-6);
  assert(Math.abs(b.maxY - b.minY - scale.height * scale.mmPerPx) < 1e-6);
  const check = await page.evaluate(async (raw) => {
    const im = await createImageBitmap(
      new Blob([Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))], {
        type: "image/png",
      }),
    );
    const c = document.createElement("canvas");
    c.width = im.width;
    c.height = im.height;
    const ctx = c.getContext("2d");
    ctx.drawImage(im, 0, 0);
    im.close();
    const src = document.querySelector("#paperPreviewCanvas");
    const a = ctx.getImageData(0, 0, c.width, c.height).data,
      b = src.getContext("2d").getImageData(0, 0, src.width, src.height).data;
    let transparent = 0;
    for (let i = 3; i < a.length; i += 4) if (!a[i]) transparent++;
    return {
      width: c.width,
      height: c.height,
      transparent,
      equal: a.length === b.length && a.every((v, i) => v === b[i]),
    };
  }, image.toString("base64"));
  assert(check.equal);
  assert.equal(check.width, scale.width);
  assert.equal(check.height, scale.height);
  assert(check.transparent >= scale.paperCoverage.missing);
  assert.equal(check.transparent, scale.paperCoverage.transparent);
  const hd = "#paperHdZip";
  assert(await page.isVisible(hd));
  if (hasHole) {
    await page.evaluate(() => {
      const decode = window.createImageBitmap.bind(window);
      window.createImageBitmap = async (...args) => {
        window.createImageBitmap = decode;
        const b = await decode(...args);
        window.hdBitmap = b;
        await new Promise((resolve) => (window.resumeHD = resolve));
        return b;
      };
    });
    let cancelled = 0;
    const count = () => cancelled++;
    page.on("download", count);
    await page.click(hd);
    await page.waitForFunction(() => !!window.resumeHD);
    await page.click("#stopAlignment");
    await page.evaluate(() => window.resumeHD());
    await page.waitForFunction(() => !PlateStudio.busy());
    page.off("download", count);
    assert.equal(cancelled, 0);
    assert.equal(await page.evaluate(() => window.hdBitmap.width), 0);
    assert.match(await page.textContent("#projectStatus"), /已取消高清/);
  }
  await page.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    window.hdReads = 0;
    window.createImageBitmap = (...args) => {
      if (args[0] instanceof File) window.hdReads++;
      return decode(...args);
    };
    window.restoreHD = () => {
      window.createImageBitmap = decode;
    };
  });
  const full = unzipSync(await download(page, hd, ".zip"));
  await page.waitForFunction(() => !PlateStudio.busy());
  const reads = await page.evaluate(() => {
    window.restoreHD();
    return window.hdReads;
  });
  assert.equal(reads, 2);
  const meta = JSON.parse(Buffer.from(full["scale.json"]).toString());
  assert(
    meta.sourceRender &&
      meta.width > scale.width &&
      meta.mmPerPx < scale.mmPerPx,
  );
  assert(
    meta.width * meta.height <= 8000000 &&
      Math.max(meta.width, meta.height) <= 4096,
  );
  assert.equal(meta.bounds.minX, b.minX);
  assert.equal(meta.bounds.minY, b.minY);
  for (const [key, size] of [
    ["maxX", "width"],
    ["maxY", "height"],
  ]) {
    assert(Math.abs(meta.bounds[key] - b[key]) <= scale.mmPerPx + 1e-8);
    assert(
      Math.abs(
        meta.bounds[key] -
          b[key === "maxX" ? "minX" : "minY"] -
          meta[size] * meta.mmPerPx,
      ) < 1e-7,
    );
  }
  const report = await page.evaluate(async (raw) => {
    const im = await createImageBitmap(
      new Blob([Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))], {
        type: "image/png",
      }),
    );
    const c = document.createElement("canvas");
    c.width = im.width;
    c.height = im.height;
    const g = c.getContext("2d");
    g.drawImage(im, 0, 0);
    im.close();
    const data = g.getImageData(0, 0, c.width, c.height).data;
    let holes = 0,
      red = 0,
      green = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (!data[i + 3]) holes++;
      else if (data[i] === 255 && data[i + 1] <= 128 && data[i + 2] <= 128)
        red++;
      else if (data[i + 1] === 255 && data[i] <= 128 && data[i + 2] <= 128)
        green++;
    }
    return { w: c.width, h: c.height, holes, red, green };
  }, Buffer.from(full[meta.image]).toString("base64"));
  assert.equal(report.w, meta.width);
  assert.equal(report.h, meta.height);
  assert.equal(report.holes, meta.paperCoverage.transparent);
  assert.equal(meta.paperCoverage.missing > 0, hasHole);
  if (!hasHole) assert(report.red > 16000 && report.green > 16000);
  assert.equal(
    await page.locator("#paperPreviewCanvas").evaluate((c) => c.width),
    scale.width,
  );
  console.log(
    "HD source",
    JSON.stringify({
      ...report,
      step: meta.mmPerPx,
      missing: meta.paperCoverage.missing,
      method: meta.method,
      reads,
    }),
  );
  console.log(
    "clean export",
    JSON.stringify({
      ...check,
      step: scale.mmPerPx,
      missing: scale.paperCoverage.missing,
      method: scale.method,
    }),
  );
}
export async function fusionLifecycle(browser, url, syntheticImage, download) {
  const page = await browser.newPage({
    offline: true,
    viewport: { width: 1600, height: 1100 },
  });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto(url);
    await page.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    const base = await syntheticImage(page);
    const files = await texturedPair(page, base);
    // 合成图由 100% A4 SVG 生成，横向中心距恰为 150 mm。
    await page.selectOption("#printMode", "measured", { force: true });
    await page.evaluate(() => {
      const x = document.querySelector("#printedSpan");
      x.value = "150";
      x.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.setInputFiles("#photoInput", files);
    await page.waitForFunction(() =>
      document
        .querySelector("#batchReview .br-head .br-status")
        ?.textContent.includes("已确认不同原片 2 张"),
    );
    for (const el of await page.locator("#batchReview .br-select").all())
      await el.check();
    await page.click("#batchGroup-merge");
    await page.click("#fusionOpen");
    await page.check("#naturalMode");
    await page.evaluate(() => {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (job, ...args) {
        if (job.type === window.hold && window.hold) {
          const listener = this.onmessage;
          this.onmessage = (event) => {
            window.deliver = () => listener.call(this, event);
          };
        }
        return send.call(this, job, ...args);
      };
    });
    const idle = () => page.waitForFunction(() => !PlateStudio.busy());
    async function cancel(job, button) {
      await page.evaluate((type) => {
        window.hold = type;
        delete window.deliver;
      }, job);
      await page.click(button);
      await page.waitForFunction(() => !!window.deliver);
      assert(await page.isVisible("#stopAlignment"), `停止不可用: ${button}`);
      await page.click("#stopAlignment");
      await idle();
      await page.evaluate(() => {
        window.deliver();
        delete window.deliver;
        delete window.hold;
      });
      assert.equal(await page.locator("#fusionDxf").count(), 0);
      assert.match(await page.textContent("#projectStatus"), /取消/);
      assert(await page.isEnabled(button));
    }
    await cancel("describe", "#analyzeAlignment");
    await cancel("match", "#analyzeAlignment");
    await page.check("#fusionConfirm");
    await cancel("match", "#fusionRun");
    const stats = await page.evaluate(() => PlateAlign.featureStats());
    assert.equal(stats.cancelled, 3);
    assert.equal(stats.busy, false);
    assert.equal(stats.fallbacks, 0);
    assert.equal(stats.failures, 0);
    await page.evaluate(() => {
      const decode = window.createImageBitmap.bind(window);
      window.createImageBitmap = async (...args) => {
        window.createImageBitmap = decode;
        const bitmap = await decode(...args);
        window.probeBitmap = bitmap;
        await new Promise((done) => {
          window.resumeBitmap = done;
        });
        return bitmap;
      };
    });
    await page.click("#fusionRun");
    await page.waitForFunction(() => !!window.resumeBitmap);
    await page.click("#stopAlignment");
    await page.evaluate(() => window.resumeBitmap());
    await idle();
    assert.equal(await page.evaluate(() => window.probeBitmap.width), 0);
    assert.match(await page.textContent("#projectStatus"), /已取消拼接/);
    assert.equal(await page.locator("#fusionDxf").count(), 0);
    const solve = async () => {
      await page.check("#fusionConfirm");
      await page.click("#fusionRun");
      await idle();
      assert(
        await page.isVisible("#fusionDxf"),
        await page.textContent("#projectStatus"),
      );
      return download(page, "#fusionDxf", ".dxf");
    };
    const cacheStats = () => page.evaluate(() => PlateAlign.cacheStats());
    await page.click("#paperPreview");
    await idle();
    assert(
      await page.isVisible("#paperCoverage"),
      await page.textContent("#projectStatus"),
    );
    assert.match(await page.textContent("#paperCoverage"), /补拍/);
    assert(
      Number(await page.getAttribute("#paperCoverage", "data-missing")) > 10000,
    );
    console.log("fixed paper", await page.textContent("#paperCoverage"));
    const gaps = await page.evaluate(() => {
      const src = document.querySelector("#paperPreviewCanvas"),
        map = document.querySelector("#paperGapMap"),
        read = (c) =>
          c.getContext("2d").getImageData(0, 0, c.width, c.height).data,
        a = read(src),
        b = read(map);
      let marked = 0,
        edge = 0,
        wrong = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (!a[i + 3]) {
          if (!b[i + 3]) edge++;
          else if (b[i] === 255 && b[i + 2] === 20) marked++;
          else wrong++;
        } else for (let j = 0; j < 4; j++) if (a[i + j] !== b[i + j]) wrong++;
      }
      return { marked, edge, wrong };
    });
    console.log("gap highlight", gaps);
    assert.equal(
      gaps.marked,
      Number(await page.getAttribute("#paperCoverage", "data-missing")),
    );
    assert(gaps.edge > 0);
    assert.equal(gaps.wrong, 0);
    assert.match(await page.textContent("#paperGapHint"), /不要用/);
    await page.click("#paperGapToggle");
    assert(await page.isHidden("#paperGapMap"));
    assert(await page.isVisible("#paperPreviewCanvas"));
    await page.click("#paperGapToggle");
    assert(await page.isVisible("#paperGapMap"));
    await verifyPaperExport(page, download, true);
    const first = await solve();
    const two = await cacheStats();
    assert(two.entries >= 2 && two.estimatedBytes <= two.budget);
    await page.evaluate(() => {
      window.previousPreview = Array.from(
        document.querySelectorAll("#fusionPanel canvas"),
      ).at(-1);
    });
    assert(first.equals(await solve()));
    assert(await page.evaluate(() => window.previousPreview.width === 0));
    const again = await cacheStats();
    assert(again.hits > two.hits);
    assert.equal(again.estimatedBytes, two.estimatedBytes);
    const archive = await download(page, "#batchExport", ".zip");
    await idle();
    const entries = unzipSync(archive);
    const names = Object.keys(entries).filter((n) => n.endsWith(".dxf"));
    assert.equal(names.length, 1);
    assert(first.equals(Buffer.from(entries[names[0]])));
    const project = await download(page, "#projectSave", ".plate");
    await idle();
    page.once("dialog", async (dialog) => {
      if (
        dialog.type() === "confirm" &&
        dialog.message().includes("替换当前批次")
      )
        await dialog.accept();
      else await dialog.dismiss();
    });
    await page.setInputFiles("#projectInput", {
      name: "pair.plate",
      mimeType: "application/octet-stream",
      buffer: project,
    });
    await page.waitForFunction(
      () =>
        !PlateStudio.busy() &&
        document
          .querySelector("#projectStatus")
          .textContent.includes("项目已打开"),
    );
    await page.click("#fusionOpen");
    await idle();
    assert(await page.isChecked("#naturalMode"));
    assert(!(await page.isChecked("#fusionConfirm")));
    assert(first.equals(await solve()));
    // 三张同板照片，另留一张独立样板用于跨组隔离。
    await page.evaluate(() => {
      window.oldBoards = Array.from(
        document.querySelectorAll("#fusionPanel canvas"),
      );
    });
    await page.click("#fusionClose");
    assert(
      await page.evaluate(
        () =>
          window.oldBoards.length >= 3 &&
          window.oldBoards.every((c) => !c.width && !c.height),
      ),
    );
    await page.click("#batchCloseAll");
    assert.equal((await cacheStats()).estimatedBytes, 0);
    assert(
      await page.evaluate(
        () =>
          document.querySelector("#dimensionCheck").ontoggle === null &&
          document.querySelector("#outlineMount").childElementCount === 0,
      ),
    );
    const third = await page.evaluate(async (data) => {
      const img = new Image();
      img.src = "data:image/png;base64," + data;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#25262b";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, -18, -16);
      return c.toDataURL().split(",")[1];
    }, files[0].buffer.toString("base64"));
    await page.setInputFiles("#photoInput", [
      ...files,
      { ...base, name: "third.png", buffer: Buffer.from(third, "base64") },
      { ...base, name: "standalone.png" },
    ]);
    await page.waitForFunction(() =>
      document
        .querySelector("#batchReview .br-head .br-status")
        ?.textContent.includes("已确认不同原片 4 张"),
    );
    const card = (i) => page.locator(`#batchReview article[data-index="${i}"]`);
    const group = async (indices, op) => {
      for (const i of indices) await card(i).locator(".br-select").check();
      await page.click("#batchGroup-" + op);
    };
    const act = (i, op) => card(i).locator(`[data-action=${op}]`).click();
    const open = async () => {
      await page.click("#fusionOpen");
      await idle();
      assert(
        await page.isVisible("#fusionSource"),
        await page.textContent("#projectStatus"),
      );
    };
    await group([0, 1, 2], "merge");
    await card(0)
      .getByRole("button", { name: /打开工作台|定位工作台/ })
      .click();
    await page.waitForFunction(
      () =>
        PlateWorkbench.state.fileName === "view-0.png" &&
        document.querySelector("#batchReview progress").hidden,
    );
    await open();
    const source = page.locator("#fusionSource");
    const options = await source
      .locator("option")
      .evaluateAll((a) => a.map((o) => o.value));
    assert.equal(options.length, 2);
    const coords = page.locator(".fusion-coordinate");
    await page
      .getByText("精确输入对应点（局部毫米坐标）", { exact: true })
      .click();
    for (let i = 0; i < 4; i++) await coords.nth(i).fill(String(20 + i));
    await page.click("#anchorAdd");
    await coords.first().fill("123.45");
    const select = async (value) => {
      await source.selectOption(value);
      await idle();
      assert.equal(await source.inputValue(), value);
    };
    await page.evaluate(() => {
      const decode = window.createImageBitmap.bind(window);
      window.createImageBitmap = async (...args) => {
        window.createImageBitmap = decode;
        const bitmap = await decode(...args);
        await new Promise((done) => {
          window.finishSwitch = done;
        });
        return bitmap;
      };
    });
    await source.selectOption(options[1]);
    await page.waitForFunction(() => !!window.finishSwitch);
    for (const id of [
      "#anchorAdd",
      "#fusionRun",
      "#fusionSource",
      "#replaceEdge",
    ])
      assert(await page.isDisabled(id), id);
    await page.evaluate(() => window.finishSwitch());
    await idle();
    assert.equal(await source.inputValue(), options[1]);
    assert.equal(
      await coords.first().inputValue(),
      "",
      "切换不能沿用未提交坐标",
    );
    assert.match(await page.textContent("#fusionPanel"), /0 对控制点/);
    await select(options[0]);
    assert.match(await page.textContent("#fusionPanel"), /1 对控制点/);
    await page.click("#replaceEdge");
    assert.match(await page.textContent("#fusionPanel"), /主边 1 ←/);
    const clean = async () => {
      await open();
      assert.match(await page.textContent("#fusionPanel"), /0 对控制点/);
      assert.match(await page.textContent("#fusionPanel"), /未指定替换边/);
      assert(!(await page.isChecked("#fusionConfirm")));
      assert.equal(await page.locator("#fusionDxf").count(), 0);
    };
    await act(3, "exclude");
    await act(3, "exclude");
    await open();
    assert.match(await page.textContent("#fusionPanel"), /1 对控制点/);
    assert.match(await page.textContent("#fusionPanel"), /主边 1 ←/);
    await act(1, "exclude");
    await act(1, "exclude");
    await clean();
    await page.click("#replaceEdge");
    await act(1, "primary");
    await act(0, "primary");
    await clean();
    await page.click("#replaceEdge");
    await group([2], "split");
    await group([0, 2], "merge");
    await clean();
    assert.notEqual(
      await card(3).getAttribute("data-group"),
      await card(0).getAttribute("data-group"),
    );
    await page.check("#naturalMode");
    const joined = await solve();
    const three = await cacheStats();
    assert(three.entries >= 3 && three.estimatedBytes <= three.budget);
    const items = unzipSync(await download(page, "#batchExport", ".zip"));
    await idle();
    const drawings = Object.keys(items).filter((n) => n.endsWith(".dxf"));
    assert.equal(drawings.length, 2);
    assert.equal(
      drawings.filter((n) => joined.equals(Buffer.from(items[n]))).length,
      1,
    );
    console.log(
      "three views: source isolation, regroup and two independent DXFs OK",
    );
    // 将中间一张拆为独立组，再关闭它。第三张补拍必须由 #3 重排至 #2。
    await group([1], "split");
    await open();
    assert.equal(await source.inputValue(), "2");
    await page
      .getByText("精确输入对应点（局部毫米坐标）", { exact: true })
      .click();
    for (let i = 0; i < 4; i++) await coords.nth(i).fill(String(50 + i));
    await page.click("#anchorAdd");
    await page.click("#replaceEdge");
    const prior = await cacheStats();
    await act(1, "close");
    const after = await cacheStats();
    assert(after.entries < prior.entries);
    assert(after.estimatedBytes < prior.estimatedBytes);
    console.log("cache", JSON.stringify({ two, again, three, prior, after }));
    await open();
    assert.equal(await source.inputValue(), "1");
    const verifyPlan = async () => {
      const text = await page.textContent("#fusionPanel");
      assert.match(text, /补拍 #2 · third.png/);
      assert.match(text, /#2 · 1 对控制点/);
      assert.match(text, /主边 1 ← #2 边 1/);
      assert(!(await page.isChecked("#fusionConfirm")));
    };
    await verifyPlan();
    const saved = await download(page, "#projectSave", ".plate");
    await idle();
    const fromFile = async (buffer) =>
      page.setInputFiles("#projectInput", {
        name: "remap.plate",
        mimeType: "application/octet-stream",
        buffer,
      });
    const bad = await page.evaluate(async (raw) => {
      const blob = new Blob([
        Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)),
      ]);
      const { rows, meta } = await PlateProject.unpack(blob);
      const plan = meta.plans.find(([id]) => id === rows[0].group)[1];
      if (plan.anchors[1][0][0][0] !== 50 || plan.replacements[0].source !== 1)
        throw Error("重编号存档异常");
      plan.replacements[0].source = 2;
      const invalid = await PlateProject.pack(rows, meta);
      return new Promise((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result.split(",")[1]);
        r.readAsDataURL(invalid);
      });
    }, saved.toString("base64"));
    let prompted = false;
    const veto = async (d) => {
      prompted = true;
      await d.dismiss();
    };
    page.on("dialog", veto);
    await fromFile(Buffer.from(bad, "base64"));
    await idle();
    page.off("dialog", veto);
    assert.equal(prompted, false, "跨组替边应在替换当前项目之前拒绝");
    assert.match(await page.textContent("#projectStatus"), /替边/);
    await verifyPlan();
    page.once("dialog", async (d) => d.accept());
    const old = await PlateProject.unpack(new Blob([saved]));
    assert.equal(old.meta.anchorHistory, undefined);
    const anchorHistory = {
      version: 1,
      project: "remap",
      labels: [["marker-A", "定位点"]],
      uses: [
        {
          id: "marker-A",
          purpose: "registration",
          digest: await digestPhoto(old.rows[1].file),
          group: old.rows[1].group,
          revision: 1,
        },
      ],
      extension: "retained",
    };
    const tagged = await PlateProject.pack(old.rows, {
      ...old.meta,
      anchorHistory,
    });
    await fromFile(Buffer.from(await tagged.arrayBuffer()));
    await page.waitForFunction(
      () =>
        !PlateStudio.busy() &&
        document
          .querySelector("#projectStatus")
          .textContent.includes("项目已打开"),
    );
    await open();
    await verifyPlan();
    await page.click("#fusionClose");
    await group([1], "split");
    await act(1, "close");
    await idle();
    const resaved = await download(page, "#projectSave", ".plate");
    await idle();
    const finalDoc = await PlateProject.unpack(new Blob([resaved]));
    assert.equal(finalDoc.rows.length, 2);
    assert.deepEqual(finalDoc.meta.anchorHistory, anchorHistory);
    assert.notEqual(
      await digestPhoto(finalDoc.rows[1].file),
      anchorHistory.uses[0].digest,
    );
    console.log(
      "project: remap, invalid reference rejection and historical source retention OK",
    );
    assert.deepEqual(errors, []);
    console.log(
      "fusion: cancel describe/match/solve, restart, ZIP and project DXF identical",
    );
  } catch (e) {
    console.error(
      errors,
      await page.locator("#projectStatus,#photoFeedback").allTextContents(),
    );
    throw e;
  } finally {
    await page.close();
  }
}
