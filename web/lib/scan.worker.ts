import engine from "virtual:plate-glue"
import type { ScanRequest, ScanResponse } from "./scan-protocol"
// 主线程传编译模块与像素所有权。复用 worker 的独立 WASM 内存，不触碰 DOM。
let initialized = false
const port = self as unknown as { postMessage(result: ScanResponse, transfer: Transferable[]): void }
self.onmessage = ({ data }: MessageEvent<ScanRequest>) => {
  const { id, module, pixels, width, height, focal } = data
  let result: ScanResponse
  try {
    if (!initialized) {
      if (!module) throw Error("缺少识别模块")
      engine.initSync({ module })
      initialized = true
    }
    if (pixels.byteLength !== width * height * 4) throw Error("像素缓冲区尺寸不匹配")
    const json = engine.analyze_rgba(new Uint8Array(pixels), width, height, focal)
    result = { ok: true, json, id, pixels }
  } catch (error) {
    result = { ok: false, error: String(error), id, pixels }
  }
  port.postMessage(result, [pixels])
}
