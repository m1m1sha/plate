declare module "virtual:plate-glue" {
  interface Binding {
    initSync(opts: { module: WebAssembly.Module }): unknown
    analyze_rgba(data: Uint8Array, w: number, h: number, focal: number | null): string
  }
  const binding: Binding
  export default binding
}
