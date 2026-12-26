import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
export const trial = process.env.PLATE_PEAKS_LAB === "1"
export const wasmDir = resolve(root, trial ? "target/peaks-ui/wasm" : "web/.generated/wasm")
const target = "wasm32-unknown-unknown"
const version = "0.2.130"
export const glueBridge = "window.wasm_bindgen = wasm_bindgen;"

// Always run Cargo: its own dependency graph handles incremental builds and lockfile validation.
export async function buildWasm() {
  const installed = execFileSync("wasm-bindgen", ["--version"], { cwd: root, encoding: "utf8" }).trim()
  if (installed !== `wasm-bindgen ${version}`) {
    throw Error(`需要 wasm-bindgen-cli ${version}，当前为 ${installed}`)
  }
  const dir = resolve(root, trial ? "target/peaks-ui/cargo" : process.env.CARGO_TARGET_DIR || "target")
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--target",
      target,
      "--target-dir",
      dir,
      "-p",
      "plate-wasm",
      ...(trial ? ["--features", "peaks-lab"] : []),
    ],
    { cwd: root, stdio: "inherit" },
  )
  await mkdir(wasmDir, { recursive: true })
  execFileSync(
    "wasm-bindgen",
    [
      "--target",
      "no-modules",
      "--out-dir",
      wasmDir,
      "--out-name",
      "plate_wasm",
      resolve(dir, target, "release/plate_wasm.wasm"),
    ],
    { cwd: root, stdio: "inherit" },
  )
  const raw = await readFile(resolve(wasmDir, "plate_wasm_bg.wasm"))
  if (!WebAssembly.validate(new Uint8Array(raw))) throw Error("生成的 WASM 无效")
  const path = resolve(wasmDir, "plate_wasm.js")
  const source = await readFile(path, "utf8")
  if (!source.includes("plate_wasm_version") || !source.includes("analyze_rgba")) throw Error("缺少识别接口")
  // Scope the binding so a retry can safely load the same classic script twice.
  const glue = `(function(){\n${source.trimEnd()}\n${glueBridge}\n})();\n`
  const base64 = raw.toString("base64")
  const fallback = `window.PlateWasmBase64="${base64}";\n`
  await writeFile(path, glue)
  await writeFile(resolve(wasmDir, "plate_wasm_data.js"), fallback)
  return { raw, base64, glue, fallback }
}

export async function workerGlue() {
  const glue = await readFile(resolve(wasmDir, "plate_wasm.js"), "utf8")
  if (!glue.includes(glueBridge)) throw Error("WASM 胶水不匹配，请重建")
  return "export default " + glue.replace(glueBridge, "return wasm_bindgen;")
}
