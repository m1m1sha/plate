import assert from "node:assert/strict";
export async function syntheticImage(page) {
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

export async function download(page, selector, extension) {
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

export async function texturedPair(page, base) {
  const pictures = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = "data:image/png;base64," + b64;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = 2200;
    c.height = 1600;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    let seed = 319;
    const rand = () =>
      (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < 1100; i++) {
      ctx.fillStyle = `rgb(${Math.floor(rand() * 140)} 78 83)`;
      ctx.fillRect(
        1140 + rand() * 860,
        180 + rand() * 800,
        4 + rand() * 18,
        4 + rand() * 16,
      );
    }
    const shifted = document.createElement("canvas");
    shifted.width = c.width;
    shifted.height = c.height;
    const q = shifted.getContext("2d");
    q.fillStyle = "#25262b";
    q.fillRect(0, 0, c.width, c.height);
    q.drawImage(c, 24, 12);
    return [c, shifted].map((v) => v.toDataURL().split(",")[1]);
  }, base.buffer.toString("base64"));
  const files = pictures.map((p, i) => ({
    name: `view-${i}.png`,
    mimeType: "image/png",
    buffer: Buffer.from(p, "base64"),
  }));
  assert(!files[0].buffer.equals(files[1].buffer));
  return files;
}
