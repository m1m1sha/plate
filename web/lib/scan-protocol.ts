export interface ScanRequest {
  id: number
  module?: WebAssembly.Module
  pixels: ArrayBuffer
  width: number
  height: number
  focal: number | null
}
export type ScanResponse = { id: number; pixels: ArrayBuffer } & (
  { ok: true; json: string } | { ok: false; error: string }
)
export type Frame = { json: string; rgba: Uint8ClampedArray<ArrayBuffer> }
