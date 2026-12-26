import assert from "node:assert/strict";
import { PlateProject } from "../../web/lib/project-io.ts";
import { download, syntheticImage } from "./fixture-images.mjs";
export async function projectInterrupt(browser, url) {
  const page = await browser.newPage({ offline: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto(url);
    await page.waitForFunction(
      () =>
        window.PlateWorkbench &&
        document.querySelector("#wasmPill").textContent.includes("就绪"),
    );
    const img = await syntheticImage(page);
    await page.selectOption("#printMode", "measured", { force: true });
    await page.evaluate(() => {
      const x = document.querySelector("#printedSpan");
      x.value = "150";
      x.dispatchEvent(new Event("input"));
    });
    await page.setInputFiles("#photoInput", img);
    await page.waitForFunction(
      () => PlateWorkbench.state.auto.outer.length >= 3,
    );
    const idle = () =>
      page.waitForFunction(
        () =>
          !PlateStudio.busy() &&
          (document.querySelector("#batchReview").hidden ||
            document.querySelector("#batchCancelActive").hidden),
      );
    const save = async () => {
      const file = await download(page, "#projectSave", ".plate");
      await idle();
      return PlateProject.unpack(new Blob([file]));
    };
    const seed = await save();
    const dxf = await download(page, "#wbDxfBtn", ".dxf");
    const fixture = async (name, n, target, broken = false) => {
      const rows = Array.from({ length: n }, (_, i) => ({
        ...seed.rows[0],
        index: i,
        group: 1,
        primary: i === 0,
        file: new File(
          [
            broken === "all" || (broken && i === 1)
              ? img.buffer.subarray(0, 32)
              : img.buffer,
          ],
          `${name}-${i}.png`,
          { type: "image/png" },
        ),
      }));
      const archive = await PlateProject.pack(rows, {
        ...seed.meta,
        tools:
          target === 2
            ? Object.fromEntries(
                Object.entries(seed.meta.tools).map(([k, v]) => [k, !v]),
              )
            : seed.meta.tools,
        plans:
          n > 1
            ? [
                [
                  1,
                  {
                    key: JSON.stringify(
                      rows.map((r) => [r.index, r.primary, r.frame]),
                    ),
                    anchors: {
                      1: [
                        [
                          [30, 50],
                          [30, 50],
                        ],
                        [
                          [50, 20],
                          [50, 20],
                        ],
                      ],
                    },
                    replacements: [{ edge: 0, source: 1, sourceEdge: 0 }],
                    natural: true,
                    parts: name === "early",
                  },
                ],
              ]
            : [],
        activeIndex: 0,
        target,
        anchorHistory: { version: 1, project: name, labels: [], uses: [] },
      });
      return {
        name: name + ".plate",
        mimeType: "application/octet-stream",
        buffer: Buffer.from(await archive.arrayBuffer()),
      };
    };
    const a = await fixture("A", 1, 1),
      b = await fixture("B", 3, 2),
      c = await fixture("C", 1, 3),
      bad = await fixture("partial", 2, 1, true);
    const open = async (file, accept = true) => {
      const dlg = page.waitForEvent("dialog").then(async (d) => {
        assert.match(d.message(), /替换当前批次/);
        await (accept ? d.accept() : d.dismiss());
      });
      await page.setInputFiles("#projectInput", file);
      await dlg;
    };
    const verify = async (name, n) => {
      const doc = await save();
      assert.equal(doc.meta.anchorHistory.project, name);
      assert.equal(doc.rows.length, n);
      assert(doc.rows.every((r) => r.file.name.startsWith(name + "-")));
      assert(dxf.equals(await download(page, "#wbDxfBtn", ".dxf")));
      return doc;
    };
    await open(a);
    await idle();
    await open(b, false);
    await idle();
    await verify("A", 1);
    await page.evaluate(() => {
      const send = Worker.prototype.postMessage;
      let n = 0;
      Worker.prototype.postMessage = function (m, ...rest) {
        if (m.input?.rgba && (++n === 2 || window.holdNext)) {
          window.holdNext = false;
          const cb = this.onmessage;
          this.onmessage = (e) => {
            window.late = () => cb.call(this, e);
          };
        }
        return send.call(this, m, ...rest);
      };
    });
    await open(b);
    await page.waitForFunction(() => !!window.late);
    await page.setInputFiles("#photoInput", { ...img, name: "busy.png" });
    await page.setInputFiles("#projectInput", c);
    assert(await page.evaluate(() => PlateStudio.busy()));
    await page.click("#batchCancelActive");
    await idle();
    assert.match(await page.textContent("#projectStatus"), /恢复已停止/);
    assert.equal(
      await page.locator("#batchReview article[data-risk=cancelled]").count(),
      2,
    );
    assert.equal(await page.inputValue("#toleranceMm"), "1");
    const compareMeta = async (doc, original) => {
      const before = await PlateProject.unpack(new Blob([original.buffer]));
      for (const k of [
        "target",
        "tools",
        "activeIndex",
        "plans",
        "anchorHistory",
      ])
        assert.deepEqual(doc.meta[k], before.meta[k], `lost ${k}`);
      assert.deepEqual(
        doc.rows.map((r) => r.primary),
        before.rows.map((r) => r.primary),
      );
    };
    assert.match(
      await page.evaluate(() => PlateStudio.projectionConflict()),
      /恢复尚未完成/,
    );
    const interrupted = await verify("B", 3);
    await compareMeta(interrupted, b);
    const copy = await download(page, "#projectSave", ".plate");
    await idle();
    const show = async (selector) =>
      page.locator(selector).evaluate((node) => {
        for (let p = node.parentElement; p; p = p.parentElement)
          if (p.tagName === "DETAILS") p.open = true;
      });
    await show("#toleranceMm");
    await page.fill("#toleranceMm", "0");
    assert.equal((await save()).meta.target, 2);
    await page.fill("#toleranceMm", "4");
    await page.fill("#toleranceMm", "1");
    const tools = {
      grid: "wbGridBtn",
      ortho: "wbOrthoBtn",
      endpointSnap: "wbEndpointBtn",
      snap: "wbSnapBtn",
    };
    for (const id of Object.values(tools)) {
      await show("#" + id);
      await page.click("#" + id);
      await page.click("#" + id);
      if (id === tools.grid)
        assert.deepEqual((await save()).meta.tools, {
          ...interrupted.meta.tools,
          grid: seed.meta.tools.grid,
        });
    }
    const edited = await save();
    assert.equal(edited.meta.target, 1, "同值切回后应保留用户容差");
    assert.deepEqual(edited.meta.tools, seed.meta.tools);
    const choose = async (index) => {
      await page
        .locator(`#batchReview article[data-index="${index}"]`)
        .getByRole("button", { name: /打开工作台|定位工作台|重试/ })
        .click();
      await idle();
      assert.equal(
        await page.evaluate(() => PlateWorkbench.state.fileName),
        `B-${index}.png`,
      );
    };
    await choose(2);
    assert.equal((await save()).meta.activeIndex, 2);
    await choose(0);
    await choose(1);
    const retried = await save();
    assert.equal(retried.meta.activeIndex, 1);
    assert.deepEqual(retried.meta.plans, interrupted.meta.plans);
    await page.click("#fusionOpen");
    await idle();
    assert(await page.isChecked("#naturalMode"));
    assert.match(await page.textContent("#fusionPanel"), /2 对控制点/);
    assert(!(await page.isChecked("#fusionConfirm")));
    await page.click("#fusionClose");
    const changed = await download(page, "#projectSave", ".plate");
    await idle();
    await open({ ...b, buffer: changed });
    await idle();
    assert.equal(await page.inputValue("#toleranceMm"), "1");
    assert.equal(
      await page.evaluate(() => PlateWorkbench.state.fileName),
      "B-1.png",
    );
    assert.match(
      await page.evaluate(() => PlateStudio.projectionConflict()),
      /融合关系/,
    );
    assert.deepEqual((await save()).meta.tools, edited.meta.tools);
    await open({ ...b, buffer: copy });
    await idle();
    assert.equal(await page.inputValue("#toleranceMm"), "2");
    await compareMeta(await verify("B", 3), b);
    await open(c);
    await idle();
    await page.evaluate(() => {
      late();
      delete window.late;
    });
    await verify("C", 1);
    assert.equal(
      await page.evaluate(() => PlateStudio.projectionConflict()),
      null,
    );
    assert.equal(await page.inputValue("#toleranceMm"), "3");
    await open(bad);
    await idle();
    assert.match(await page.textContent("#projectStatus"), /1 张需复核/);
    await compareMeta(await verify("partial", 2), bad);
    await page
      .locator('#batchReview article[data-index="1"] [data-action=exclude]')
      .click();
    assert.deepEqual((await save()).meta.plans, [], "重组后旧方案不可复活");
    const empty = async (name, file, state) => {
      assert(await page.isVisible("#batchReview"));
      assert(!(await page.isVisible("#workbenchSection")));
      assert(await page.isVisible("#batchSaveProject"), "无画布时无法保存批次");
      assert(
        await page.evaluate(() => {
          const w = PlateWorkbench.state;
          return (
            !w.H &&
            !w.sourceCanvas &&
            !w.sourceFile &&
            !w.auto.outer.length &&
            !w.history.length &&
            window.previousCanvas.width === 0 &&
            window.resetTexture
          );
        }),
      );
      assert.equal(
        await page.locator(`#batchReview article[data-risk=${state}]`).count(),
        2,
      );
      const bytes = await download(page, "#batchSaveProject", ".plate");
      await idle();
      const actual = await PlateProject.unpack(new Blob([bytes])),
        prior = await PlateProject.unpack(new Blob([file.buffer]));
      assert.equal(actual.meta.anchorHistory.project, name);
      assert.equal(actual.rows.length, 2);
      await compareMeta(actual, file);
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(actual.rows[i].snapshot, prior.rows[i].snapshot);
        assert.deepEqual(
          await actual.rows[i].file.arrayBuffer(),
          await prior.rows[i].file.arrayBuffer(),
        );
      }
    };
    const reset = () =>
      page.evaluate(() => {
        window.previousCanvas = PlateWorkbench.state.sourceCanvas;
        window.resetTexture = false;
      });
    await page.evaluate(() => {
      const proto = WebGL2RenderingContext.prototype,
        upload = proto.texImage2D;
      proto.texImage2D = function (...a) {
        if (a.length === 9 && a[3] === 1 && a[4] === 1)
          window.resetTexture = true;
        return upload.apply(this, a);
      };
      window.holdNext = true;
    });
    const early = await fixture("early", 2, 2),
      invalid = await fixture("invalid", 2, 2, "all");
    await reset();
    await open(early);
    await page.waitForFunction(() => !!window.late);
    await page.click("#batchCancelActive");
    await idle();
    assert.match(await page.textContent("#projectStatus"), /已完成 0\/2/);
    await empty("early", early, "cancelled");
    await open(a, false);
    await idle();
    await empty("early", early, "cancelled");
    await open(a);
    await idle();
    await page.evaluate(() => {
      late();
      delete window.late;
    });
    await verify("A", 1);
    await reset();
    await open(invalid);
    await idle();
    assert.match(await page.textContent("#projectStatus"), /未能恢复/);
    await empty("invalid", invalid, "failed");
    const rejectPhoto = page.waitForEvent("dialog").then(async (d) => {
      assert.match(d.message(), /替换当前项目批次/);
      await d.dismiss();
    });
    await page.setInputFiles("#photoInput", {
      ...img,
      name: "replacement.png",
    });
    await rejectPhoto;
    await empty("invalid", invalid, "failed");
    await open(c, false);
    await idle();
    await empty("invalid", invalid, "failed");
    await open(c);
    await idle();
    await verify("C", 1);
    console.log(
      "empty batch: early stop, failed decode, original bytes, save and recovery OK",
    );
    await page.setInputFiles("#photoInput", { ...img, name: "fresh.png" });
    await page.waitForFunction(
      () => PlateWorkbench.state.fileName === "fresh.png",
    );
    assert.equal((await save()).meta.anchorHistory, undefined);
    assert.deepEqual(errors, []);
    console.log(
      "project: dismiss, stop, busy, late, decode failure, fresh import OK",
    );
  } finally {
    await page.close();
  }
}
