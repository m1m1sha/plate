import { backend } from "virtual:plate-peaks"
import { PlateTemplateExtract } from "./template-extract.ts"
import type { Request, Response } from "./template-tasks.ts"
const port = self as unknown as { postMessage(message: Response, transfer: Transferable[]): void }
self.onmessage = ({ data: { id, input, timing, returnPixels, module } }: MessageEvent<Request>) => {
  try {
    backend.attach(module)
    if (timing) performance.clearMeasures()
    Object.assign(globalThis, { __plateTiming: timing })
    const packet = PlateTemplateExtract.fromPixels(input, backend.find),
      f = packet.record?.fine
    const transfer = f ? [f.tint.buffer, f.gray.buffer, f.valid.buffer, f.skip.buffer] : []
    const raster = timing
      ? performance.getEntriesByName("plate:rectify").reduce((n, e) => n + e.duration, 0)
      : 0
    if (returnPixels) transfer.push(input.rgba.buffer)
    port.postMessage(
      {
        id,
        peakRoute: backend.route(),
        packet: returnPixels ? { ...packet, uploadPixels: input.rgba } : packet,
        raster,
      },
      transfer,
    )
  } catch (e) {
    port.postMessage({ id, error: String(e) }, [])
  }
}
