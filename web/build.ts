import { build } from "vite"
import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { ui, web, hash, renderPage } from "./render-page.ts"

import { trial, buildWasm } from "./wasm-build.ts"

execFileSync(process.execPath, [resolve(ui, "node_modules/typescript/bin/tsc"), "--noEmit"], {
  cwd: ui,
  stdio: "inherit",
})
const { raw, base64, glue, fallback } = await buildWasm()
const viteResult = await build({ configFile: resolve(ui, "vite.config.ts") })
const outputs = [viteResult].flat().flatMap((item) => ("output" in item ? item.output : []))
const js = outputs.find((o) => o.type === "chunk" && o.isEntry)
const css = outputs.find((o) => o.type === "asset" && o.fileName === "style.css")
if (
  outputs.length !== 2 ||
  !css ||
  js?.type !== "chunk" ||
  css.type !== "asset" ||
  js.fileName !== "plate.bundle.js" ||
  js.imports.length ||
  js.dynamicImports.length
)
  throw Error("单包要求：一个无外部依赖的经典脚本和一个样式文件。实际：" + outputs.map((o) => o.fileName))
const cssText = typeof css.source === "string" ? css.source : new TextDecoder().decode(css.source)
if (/<\/script/i.test(js.code + glue) || /<\/style/i.test(cssText))
  throw Error("生成内容包含 HTML 结束标记，不能安全内嵌")
const dist = resolve(web, trial ? "../target/peaks-ui/dist" : "dist"),
  site = resolve(dist, "site"),
  assets = resolve(site, "assets")
const revision = hash(raw)
const html = await renderPage(
  `<link rel="stylesheet" href="assets/style.css?v=${hash(cssText)}">`,
  [
    `<script data-engine="${revision}" src="assets/plate_wasm.js?v=${hash(glue)}"></script>`,
    `<script src="assets/plate.bundle.js?v=${hash(js.code)}"></script>`,
  ].join("\n"),
)
const offline = await renderPage(
  `<style>\n${cssText}\n</style>`,
  [
    `<script id="plate-wasm-bytes" type="application/octet-stream">${base64}</script>`,
    `<script>\n${glue}\n</script>`,
    `<script>\n${js.code}\n</script>`,
  ].join("\n"),
)
if (/<script\b[^>]*\bsrc=|<link\b[^>]*\brel="stylesheet"/i.test(offline))
  throw Error("离线包包含外部脚本或样式")
await mkdir(assets, { recursive: true })
for (const [name, content] of Object.entries({
  [js.fileName]: js.code,
  [css.fileName]: cssText,
  "plate_wasm.js": glue,
  "plate_wasm_bg.wasm": raw,
  "plate_wasm_data.js": fallback,
}))
  await writeFile(resolve(assets, name), content)
await writeFile(resolve(site, "index.html"), html)
await writeFile(resolve(dist, "plate.html"), offline)
console.log(
  `dist/site/index.html + 5 assets, WASM ${raw.length} B; dist/plate.html ${Buffer.byteLength(offline)} B`,
)
