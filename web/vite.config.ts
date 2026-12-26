import { defineConfig, type Plugin } from "vite"
import tailwindcss from "@tailwindcss/vite"
import { resolve } from "node:path"
import { readFile } from "node:fs/promises"
import { ui, web, renderPage } from "./render-page.ts"

import { peaksLab } from "./peaks-lab.ts"
import { trial, buildWasm, wasmDir, workerGlue } from "./wasm-build.ts"

const external = ["plate_wasm.js", "plate_wasm_bg.wasm", "plate_wasm_data.js"]
const classic = external.slice(0, 1).map((p) => `<script src="/assets/${p}"></script>`)
const development: Plugin = {
  name: "plate-dev",
  apply: "serve",
  async configureServer(server) {
    await buildWasm()
    // 仅挂载三个发布资源，不能将整个工程（照片及标定数据）作为 Vite 根。
    const allowed = new Map(external.map((p) => ["/assets/" + p, resolve(wasmDir, p)]))
    server.watcher.add([...allowed.values()])
    server.watcher.on("change", (file) => {
      if (/\.tsx$/.test(file) || file.endsWith("dom-ids.json") || [...allowed.values()].includes(file))
        server.ws.send({ type: "full-reload" })
    })
    server.middlewares.use(async (req, res, next) => {
      const path = req.url?.split("?")[0] ?? ""
      try {
        if (allowed.has(path)) {
          const content = await readFile(allowed.get(path)!)
          res.setHeader(
            "Content-Type",
            path.endsWith(".wasm") ? "application/wasm" : "text/javascript; charset=utf-8",
          )
          res.setHeader("Cache-Control", "no-store")
          return res.end(content)
        }
        if (path !== "/" && path !== "/index.html") return next()
        const html = await renderPage(
          "",
          [...classic, '<script type="module" src="/lib/client.ts"></script>'].join("\n"),
        )
        const page = await server.transformIndexHtml("/index.html", html)
        res.setHeader("Content-Type", "text/html; charset=utf-8")
        res.setHeader("Cache-Control", "no-store")
        res.end(page)
      } catch (err) {
        next(err)
      }
    })
  },
}

// 以模块形式复用 wasm-bindgen 生成的胶水，Worker 内不访问 window。
function wasmGlue(): Plugin {
  return {
    name: "plate-worker-wasm",
    resolveId(id) {
      if (id === "virtual:plate-glue") return "\0plate-glue"
    },
    async load(id) {
      if (id !== "\0plate-glue") return
      return workerGlue()
    },
  }
}

export default defineConfig({
  root: web,
  define: {
    __PLATE_PEAKS__: JSON.stringify(trial),
    __PLATE_ACTIVE_CLOCK__: JSON.stringify(process.env.PLATE_ACTIVE_CLOCK === "1"),
    __PLATE_IDLE_PIXELS__: process.env.PLATE_SCAN_IDLE === "1" ? "12000000" : "0",
    __PLATE_IDLE_MS__: "30000",
  },
  publicDir: false,
  base: "./",
  cacheDir: resolve(ui, "node_modules/.vite"),
  plugins: [tailwindcss(), development, wasmGlue(), peaksLab(ui, trial)],
  worker: { plugins: () => [wasmGlue(), peaksLab(ui, trial)] },
  server: { host: "127.0.0.1", fs: { strict: true, allow: [web] } },
  optimizeDeps: { entries: ["lib/client.ts"] },
  build: {
    // 经典 IIFE 而非 ESM；file:// 下不能依赖跨文件 module fetch。
    lib: {
      entry: resolve(ui, "lib/client.ts"),
      name: "PlateBundle",
      formats: ["iife"],
      fileName: () => "plate.bundle.js",
      cssFileName: "style",
    },
    outDir: resolve(ui, "node_modules/.plate-build/client"),
    write: false,
    target: "es2022",
    minify: "oxc",
    cssMinify: "lightningcss",
    cssCodeSplit: false,
    sourcemap: false,
    reportCompressedSize: true,
  },
})
