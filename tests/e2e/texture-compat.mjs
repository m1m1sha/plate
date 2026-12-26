import assert from "node:assert/strict";
// 在独立页面模拟能力缺失；仅返回统计，不写入图像。
export async function textureCompat(browser, url, syntheticImage) {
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
    const seed = await syntheticImage(page);
    const fixtures = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const c = document.createElement("canvas");
      c.width = image.width;
      c.height = image.height;
      const ctx = c.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const encode = (m) => {
        const s = c.toDataURL("image/" + m, 0.96);
        if (!s.startsWith("data:image/" + m + ";")) throw Error(m);
        return s.split(",")[1];
      };
      const jpeg = encode("jpeg");
      ctx.clearRect(0, 0, 64, 64);
      ctx.fillStyle = "rgba(255,0,0,0.5)";
      ctx.fillRect(32, 0, 32, 64);
      const png = encode("png"),
        webp = encode("webp");
      const proto = WebGL2RenderingContext.prototype,
        upload = proto.texImage2D;
      window.textureCalls = [];
      proto.texImage2D = function (...args) {
        const src = args.at(-1);
        if (src)
          window.textureCalls.push(
            ArrayBuffer.isView(src)
              ? "rgba"
              : src instanceof HTMLCanvasElement
                ? "canvas"
                : "other",
          );
        return upload.apply(this, args);
      };
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (job, ...rest) {
        if (window.rejectTemplate && job?.input?.rgba) {
          structuredClone(job, { transfer: rest[0] });
          throw Error("texture fallback probe");
        }
        return send.call(this, job, ...rest);
      };
      return { jpeg, png, webp };
    }, seed.buffer.toString("base64"));
    let first;
    for (const [mode, format, route] of [
      ["normal", "jpeg", "rgba"],
      ["transparent", "png", "canvas"],
      ["transparent", "webp", "canvas"],
      ["legacy", "jpeg", "rgba"],
      ["failure", "jpeg", "canvas"],
      ["restart", "jpeg", "rgba"],
    ]) {
      await page.evaluate((mode) => {
        window.rejectTemplate = mode === "failure";
        if (mode === "legacy") {
          Reflect.deleteProperty(ArrayBuffer.prototype, "transfer");
          if ("transfer" in ArrayBuffer.prototype)
            throw Error("transfer still present");
        }
      }, mode);
      await page.setInputFiles("#photoInput", {
        name: `${mode}.${format}`,
        mimeType: `image/${format}`,
        buffer: Buffer.from(fixtures[format], "base64"),
      });
      await page.waitForFunction(
        () => PlateWorkbench.state.auto.outer.length >= 3,
      );
      const actual = await page.evaluate(() => {
        const { gl, tex, sourceCanvas: c, auto } = PlateWorkbench.state;
        const { width: w, height: h } = c;
        const f = gl.createFramebuffer(),
          old = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        try {
          gl.bindFramebuffer(gl.FRAMEBUFFER, f);
          gl.framebufferTexture2D(
            gl.FRAMEBUFFER,
            gl.COLOR_ATTACHMENT0,
            gl.TEXTURE_2D,
            tex,
            0,
          );
          if (
            gl.checkFramebufferStatus(gl.FRAMEBUFFER) !==
            gl.FRAMEBUFFER_COMPLETE
          )
            throw Error("texture incomplete");
          const pixels = new Uint8Array(w * h * 4);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          if (gl.getError() || gl.isContextLost())
            throw Error("texture read failed");
          const expected = c.getContext("2d").getImageData(0, 0, w, h).data;
          let diff = 0;
          for (let i = 0; i < pixels.length; i++)
            if (pixels[i] !== expected[i]) diff++;
          return {
            diff,
            alpha: [pixels[3], pixels[48 * 4 + 3]],
            calls: window.textureCalls.splice(0),
            auto,
            stats: PlateWorkbench.templateStats(),
          };
        } finally {
          gl.bindFramebuffer(gl.FRAMEBUFFER, old);
          gl.deleteFramebuffer(f);
        }
      });
      assert.deepEqual(actual.calls, [route], mode);
      assert.equal(
        actual.diff,
        0,
        `${mode}/${format} texture mismatches: ${actual.diff}`,
      );
      assert.equal(actual.stats.pending, false);
      if (format === "jpeg") {
        first ??= actual.auto;
        assert.deepEqual(actual.auto, first);
        assert.deepEqual(actual.alpha, [255, 255]);
      } else {
        assert.equal(actual.alpha[0], 0);
        assert(Math.abs(actual.alpha[1] - 128) <= 1);
      }
      assert.equal(
        actual.stats.fallbacks,
        ["failure", "restart"].includes(mode) ? 1 : 0,
      );
      await page.click("#wbCloseBtn");
      await page.waitForFunction(() => !PlateWorkbench.state.H);
    }
    assert.deepEqual(errors, []);
    console.log(
      "texture: JPEG, alpha PNG/WebP, missing transfer, fallback and restart OK",
    );
  } finally {
    await page.close();
  }
}
