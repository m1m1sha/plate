import { build as bundle } from "esbuild"
import { readFile, mkdir, writeFile } from "node:fs/promises"
import { pathToFileURL, fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { resolve } from "node:path"

export const ui = fileURLToPath(new URL(".", import.meta.url))
export const web = ui
export const hash = (input: string | Uint8Array) =>
  createHash("sha256").update(input).digest("hex").slice(0, 12)

// React 静态预渲染。Dev 与发布共用一份组件树和 DOM 校验，浏览器不依赖 React。
export async function renderPage(cssLink: string, scripts: string) {
  const temp = resolve(ui, "node_modules/.plate-build")
  await mkdir(temp, { recursive: true })
  const entry = resolve(temp, "page.mjs")
  const result = await bundle({
    absWorkingDir: ui,
    entryPoints: ["Page.tsx"],
    platform: "node",
    format: "esm",
    bundle: true,
    packages: "external",
    jsx: "automatic",
    write: false,
  })
  const code = result.outputFiles[0].contents
  await writeFile(entry, code)
  const { renderPlate }: { renderPlate: (version: string) => string } = await import(
    pathToFileURL(entry).href + "?v=" + hash(code)
  )
  const { version } = JSON.parse(await readFile(resolve(web, "package.json"), "utf8"))
  const markup = renderPlate(version)
  const ids = [...markup.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
  if (new Set(ids).size !== ids.length) throw Error("duplicate DOM ids")
  const expected: string[] = JSON.parse(await readFile(resolve(ui, "dom-ids.json"), "utf8"))
  const missing = expected.filter((id) => !ids.includes(id))
  if (missing.length) throw Error("Missing UI hooks: " + missing.join(", "))
  const notices = await readFile(resolve(ui, "THIRD-PARTY-NOTICES.txt"), "utf8")
  const licenses = await Promise.all(
    ["LICENSE-MIT", "LICENSE-APACHE"].map((name) => readFile(resolve(web, "..", name), "utf8")),
  )
  return [
    "<!doctype html>",
    "<!--\n" + [...licenses, notices].join("\n").replaceAll("--", "—") + "\n-->",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>PLATE · 模板制图工作台</title>",
    cssLink,
    "</head>",
    "<body>",
    markup.replace(
      /><(section|aside|header|footer|details|main|template|button|div|label|input|figure|p)\b/g,
      ">\n<$1",
    ),
    "<!-- BEGIN EMBEDDED ASSETS -->",
    scripts,
    "<!-- END EMBEDDED ASSETS -->",
    "</body>",
    "</html>",
    "",
  ].join("\n")
}
