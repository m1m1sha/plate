import type { XY, Edge, Line, Paper, Scale, Observation } from "./uncertainty.ts"
type Bounds = { minX: number; minY: number; maxX: number; maxY: number }
type Raster = {
  w: number
  h: number
  gray: ArrayLike<number>
  valid?: ArrayLike<number>
  origin?: number[]
  mmPerPx?: number
}
type Rectify = (bounds?: Bounds) => Raster
type Snapshot = {
  segments: Record<"outer" | "inner", Line[]>
  auto: { outer: Edge[]; inner: Edge[]; sizeMm?: XY | null }
  active: XY[]
  crop?: number[] | null
}
type Workbench = Snapshot & { history: Snapshot[]; future: Snapshot[] }
function complete(a: (number | null)[]): a is number[] {
  return a.every(Number.isFinite)
}
// 印刷版式决定标记的相对几何，纸张/实测中心距决定物理比例。
export const PlatePrintScale = (function () {
  "use strict"
  // 在名义毫米平面上寻找纸边，不能用角标的相对排布推断打印比例。
  function paperEdges(r: Raster) {
    const median = (a: number[]) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)]
    function edge(axis: boolean, side: boolean) {
      const positions = [],
        length = axis ? 420 : 297,
        span = axis ? 297 : 420
      for (let i = 0; i < 61; i++) {
        const along = Math.round(span * (0.28 + (0.44 * i) / 60))
        const sample = (t: number) =>
          r.gray[(axis ? t + 45 : along + 45) * r.w + (axis ? along + 45 : t + 45)]
        let best = 18,
          at = null
        for (let d = -25; d <= 47; d++) {
          const t = side ? length - d : d,
            s = side ? -1 : 1
          const diff = sample(t + s * 2) + sample(t + s * 4) - sample(t - s * 2) - sample(t - s * 4)
          if (diff > best) {
            best = diff
            at = t
          }
        }
        if (at !== null) positions.push(at)
      }
      if (!positions.length) return null
      const center = median(positions),
        good = positions.filter((v) => Math.abs(v - center) <= 3)
      return good.length >= 32 ? median(good) : null
    }
    return [edge(false, false), edge(true, false), edge(false, true), edge(true, true)]
  }
  // 纸在名义平面中变大，说明内部版式相对纸张缩小；若整页一起缩印，
  // 归一化后的图像与原尺寸完全一样。后者只能靠外部提供的纸型或实测距离。
  function autoScale(res: Observation, raster?: Rectify, physicalPaperFormat?: Paper): Scale {
    const fmt = res.paper?.format,
      mode = "auto"
    const unknown = (problem: string, observed: number[] | null = null): Scale => ({
      mode,
      factor: 1,
      approximate: true,
      bounds: null,
      observed,
      classification: "ambiguous",
      note: `${problem}，暂用名义尺寸，请实测上排角标中心距`,
    })
    if (!fmt || !["A3", "A4"].includes(fmt) || res.paper?.ambiguous) return unknown("角标版式未确定")
    if (res.multitarget?.sheets?.length !== 1) {
      return {
        mode,
        factor: 1,
        approximate: false,
        bounds: null,
        classification: "multi",
        note: `${fmt} 多靶 · 沿用原标定，不从单张纸推断整组比例`,
      }
    }
    if (typeof raster !== "function") return unknown("缺少纸边图像")
    const page = { A3: [297, 420], A4: [210, 297] },
      [W, H] = page[fmt]
    // 优先用 1 mm 固定步长适应宿主 maxSide=540，缺边时再扩大窗口。
    const px = fmt === "A3" ? 45 : Math.ceil(W * 0.26) + 8,
      py = fmt === "A3" ? 45 : Math.ceil(H * 0.26) + 8
    const box = { minX: -px, minY: -py, maxX: W + px, maxY: H + py }
    let im = raster(box)
    if (!im?.gray || !(im.w > 0 && im.h > 0) || im.gray.length !== im.w * im.h)
      return unknown("纸边图像不可用")
    let [x0, y0] = im.origin || [box.minX, box.minY],
      step = im.mmPerPx ?? 1
    if (!Number.isFinite(step) || step <= 0 || step > 2) return unknown("纸边采样不足")
    function sample(x: number, y: number) {
      const i = Math.floor((x - x0) / step),
        j = Math.floor((y - y0) / step),
        k = j * im.w + i
      return i < 0 || j < 0 || i >= im.w || j >= im.h || (im.valid && !im.valid[k]) ? NaN : im.gray[k]
    }
    function side(vertical: boolean, reverse: boolean) {
      const length = vertical ? W : H,
        span = vertical ? H : W
      const dir = reverse ? -1 : 1,
        inset = vertical ? (fmt === "A3" ? 29 : 9) : fmt === "A3" ? 39 : 10
      const positions = []
      for (let i = 0; i < 61; i++) {
        const along = Math.round(span * (0.28 + (0.44 * i) / 60))
        const at = (t: number) => (vertical ? sample(t, along) : sample(along, t))
        let best = 18,
          pos = null
        for (let d = -Math.ceil(0.26 * length); d <= inset; d++) {
          const t = reverse ? length - d : d
          const diff = at(t + dir * 2) + at(t + dir * 4) - at(t - dir * 2) - at(t - dir * 4)
          if (diff > best) {
            best = diff
            pos = t
          }
        }
        if (pos !== null) positions.push(pos)
      }
      // 要求半数以上剖面支持同一纸边位置。
      const median = (a: number[]) => a.sort((a, b) => a - b)[Math.floor(a.length / 2)]
      if (positions.length < 32) return null
      const center = median(positions),
        inliers = positions.filter((x) => Math.abs(x - center) <= 3)
      return inliers.length >= 32 ? median(inliers) : null
    }
    const measure = () => [side(true, false), side(false, false), side(true, true), side(false, true)]
    let observed = measure()
    if (fmt === "A3" && !complete(observed)) {
      // 明显缩印时纸边可能超出首轮窗口。
      const wide = { minX: -86, minY: -118, maxX: 383, maxY: 538 }
      im = raster(wide)
      if (!im?.gray || im.gray.length !== im.w * im.h) return unknown("纸边图像不可用")
      ;[x0, y0] = im.origin || [wide.minX, wide.minY]
      step = im.mmPerPx ?? 1
      if (!Number.isFinite(step) || step <= 0 || step > 2) return unknown("纸边采样不足")
      observed = measure()
    }
    if (!complete(observed)) return unknown("纸边缺失、受遮挡或对比不足")
    const [l, t, r, b] = observed,
      w = r - l,
      h = b - t
    if (
      Math.abs(l + r - W) > W * 0.055 ||
      Math.abs(t + b - H) > H * 0.055 ||
      Math.abs(w / W / (h / H) - 1) > 0.055
    )
      return unknown("纸边偏心或横纵尺度冲突", observed)
    // 历史纸型有其独立的版心边距（不是标准 A3 整页缩印）。仅在这一族
    // 中采用既有 A4 实物先验；显式指定实际纸型始终优先。
    const legacy =
      fmt === "A3" &&
      w >= 263 &&
      w <= 276 &&
      h >= 362 &&
      h <= 377 &&
      Math.abs(l + r - W) <= 8 &&
      Math.abs(t + b - H) <= 8 &&
      h / H < w / W - 0.012
    const supplied = physicalPaperFormat ?? res.physicalPaperFormat
    const paper = supplied ?? (legacy ? "A4" : null)
    const nominal = Math.abs(w / W - 1) < 0.025 && Math.abs(h / H - 1) < 0.025
    const reduced = w > W * 1.055 && h > H * 1.055
    if (!paper) {
      if (nominal)
        return {
          mode,
          factor: 1,
          classification: "nominal",
          approximate: false,
          bounds: null,
          observed,
          note: `${fmt} 排布与原比例相符；不能排除整页缩印，请核实纸型或实测中心距`,
        }
      const result = unknown(
        reduced ? "版心相对纸张明显缩小，实物纸型未知" : "纸边与标准版式不一致",
        observed,
      )
      if (reduced) result.classification = "reduced"
      return result
    }
    if (!["A3", "A4"].includes(paper)) return unknown("实物纸型未知", observed)
    if (nominal && fmt === paper)
      return {
        mode,
        factor: 1,
        classification: "nominal",
        approximate: false,
        bounds: null,
        observed,
        note: `${fmt} 原尺寸，纸边与实物纸型相符`,
      }
    const [pw, ph] = page[paper],
      factor = (pw * w + ph * h) / (w * w + h * h)
    const diff = Math.abs(pw / w - ph / h) / Math.min(pw / w, ph / h)
    const label = legacy && !supplied ? "疑似历史 A4 纸，按已知先验估算" : `按指定 ${paper} 纸边估算`
    return {
      mode,
      factor,
      approximate: true,
      bounds: paper === "A4" ? observed : null,
      observed,
      classification: legacy && !supplied ? "legacy-a4" : factor < 1 ? "reduced" : "enlarged",
      note: `${fmt} 排布 · ${label}，横纵比例差 ${(diff * 100).toFixed(1)}%，请实测中心距复核`,
    }
  }
  function calibrate(res: Observation, mode: string, raster?: Rectify, physicalPaperFormat?: Paper): Scale {
    if (mode === "auto") return autoScale(res, raster, physicalPaperFormat)
    const fmt = res.paper?.format,
      single = res.multitarget?.sheets?.length === 1
    const standard = { factor: 1, mode, note: single ? `${fmt} 版式 · 原尺寸` : `${fmt} 多靶 · 原尺寸` }
    if (!single && mode.startsWith("measured:"))
      return {
        ...standard,
        classification: "multi",
        note: "多张标靶仍按原版式计算，未套用单张纸的实测中心距。请核对样板横、纵尺寸。",
      }
    if (!single || mode === "native" || !fmt) return standard
    const ref = fmt === "A3" ? 197 : 150
    if (mode.startsWith("measured:")) {
      const span = Number(mode.split(":")[1])
      if (!Number.isFinite(span) || span < 1 || span > 1000)
        throw Error("请输入有效横向角标中心距（1–1000 mm）")
      const parts = mode.split(":")
      if (parts.length > 2) {
        const h = Number(parts[2]),
          factorY = h / (fmt === "A3" ? 300 : 235)
        if (
          parts.length !== 3 ||
          !Number.isFinite(h) ||
          h < 1 ||
          h > 1000 ||
          Math.abs(factorY / (span / ref) - 1) > 0.1
        )
          throw Error("请核对纵向中心距，横纵缩放差不得超过 10%")
        return { mode, factor: span / ref, factorY, note: `${fmt} 实测横距 ${span} mm、纵距 ${h} mm` }
      }
      return { mode, factor: span / ref, note: `${fmt} 版式 · 实测中心距 ${span} mm` }
    }
    if (fmt !== "A3") return standard
    if (!raster) throw Error("缺少纸边图像")
    const bounds = paperEdges(raster())
    const [l, t, r, b] = bounds.map((x) => x ?? NaN),
      dx = r - l,
      dy = b - t
    const kx = 210 / dx,
      ky = 297 / dy,
      spread = Math.abs(kx - ky) / Math.min(kx, ky)
    const reliable =
      complete(bounds) &&
      dx >= 240 &&
      dx <= 335 &&
      dy >= 340 &&
      dy <= 475 &&
      spread < 0.055 &&
      Math.abs(l + r - 297) < 16 &&
      Math.abs(t + b - 420) < 20
    const factor = reliable ? (210 * dx + 297 * dy) / (dx * dx + dy * dy) : Math.min(210 / 297, 297 / 420)
    const detail = reliable
      ? `纸边拟合，横纵比例差 ${(spread * 100).toFixed(1)}%`
      : `未找到一致纸边，暂按满幅缩印`
    return {
      mode,
      factor,
      approximate: true,
      note: `A3 排布 / A4 纸 · ${detail}，请量取上排中心距复核`,
      bounds: reliable ? bounds : null,
    }
  }
  function transform(H: number[][], k: number, ky = k) {
    return H.map(([a, b, c]) => [a / k, b / ky, c])
  }
  function rescale(wb: Workbench, k: number, ky = k) {
    if (k === 1 && ky === 1) return
    const seen = new Set<XY>()
    function point(p?: XY | null) {
      if (p && !seen.has(p)) {
        seen.add(p)
        p[0] *= k
        p[1] *= ky
      }
    }
    function convert(s: Snapshot) {
      for (const kind of ["outer", "inner"] as const) {
        s.segments[kind].forEach((e) => e.points.forEach(point))
        s.auto[kind].forEach((e) => e.forEach(point))
      }
      if (ky === k) point(s.auto.sizeMm)
      else s.auto.sizeMm = null
      s.active.forEach(point)
      if (s.crop) s.crop = s.crop.map((v, i) => v * (i % 2 ? ky : k))
    }
    convert(wb)
    wb.history.forEach(convert)
    wb.future.forEach(convert)
  }
  function describe(scale: Scale) {
    if (scale.classification === "multi") return scale.note
    const x = scale.factor.toFixed(5),
      y = (scale.factorY ?? scale.factor).toFixed(5)
    return scale.note + ` · 横向 ×${x}，纵向 ×${y}`
  }
  return { calibrate, transform, rescale, describe }
})()
Object.assign(globalThis, { PlatePrintScale })
