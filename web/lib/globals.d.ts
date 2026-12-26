/// <reference types="vite/client" />
// 兼容 Node 验证器、WASM 胶水及旧工作台插件的浏览器 API。
declare var PlateUI: {
  create(kind: "ghost" | "primary" | "button"): HTMLButtonElement
  create(kind: string): HTMLElement
}
declare var PlateTemplateExtract: typeof import("./template-extract.ts").PlateTemplateExtract
declare var PlateDxf: {
  build(wb: import("./geometry.ts").Drawing): { entities: number; content: string }
  LAYERS: Record<string, { name: string; color: number }>
}
declare var PlateUncertainty: typeof import("./uncertainty.ts").PlateUncertainty
declare var PlatePrecision: typeof import("./precision.ts").PlatePrecision
declare var PlateRiskMap: typeof import("./risk-map.ts").PlateRiskMap
declare var PlatePrintScale: typeof import("./print-scale.ts").PlatePrintScale
declare var PlateRegistration: typeof import("./fixed-registration.ts").PlateRegistration
declare var PlateSampleGroups: typeof import("./sample-groups.ts").PlateSampleGroups
declare var PlateStudio: typeof import("./studio.ts").PlateStudio
declare var PlateFeatures: typeof import("./features.ts").PlateFeatures
declare var PlateGraph: typeof import("./pose-graph.ts").PlateGraph
declare var PlateMosaic: typeof import("./mosaic.ts").PlateMosaic
declare var PlateEdges: typeof import("./edge-quality.ts").PlateEdges
declare var PlateAlign: typeof import("./multi-align.ts").PlateAlign
declare var PlateFusion: typeof import("./fusion.ts").PlateFusion
declare var PlateProject: typeof import("./project-io.ts").PlateProject
declare var PlateLineEdit: typeof import("./line-edit.ts").PlateLineEdit
declare var PlateTargets: {
  formats: Record<
    string,
    {
      page_w_mm: number
      page_h_mm: number
      marker_side_mm: number
      center_span_mm: number[]
      margin_mm: number[]
    }
  >
  pdf(fmt: string, multi?: boolean): string
  svg(fmt: string): string
}
declare var PlateWasmBase64: string | undefined
declare var PlateTargetPage: object
declare var PlateWorkbench: object
declare var createPlateReview: typeof import("./batch-review.ts").createPlateReview
declare var wasm_bindgen: {
  (options: { module_or_path: WebAssembly.Module }): Promise<unknown>
  analyze_gray(data: Uint8Array, w: number, h: number, f?: number | null): string
  analyze_rgba(data: Uint8ClampedArray | Uint8Array, w: number, h: number, f?: number | null): string
  preview_sheet_xy?(input: string): string
  plate_wasm_version(): string
}
