// 组内操作始终以原始观测为输入，融合预览不覆盖任何源照片。
import { reviewEvidence, digestPhoto } from "./observation-review.ts"
import { describeAsync, matchAsync } from "./feature-tasks.ts"
import { readAnchorHistory } from "./anchor-history.ts"
import { checkPlanReferences } from "./plan-references.ts"
export const PlateStudio = (function () {
  "use strict"
  type Point = [number, number]
  type Edge = [Point, Point]
  type Layer = "outer" | "inner"
  type Auto = Record<Layer, Edge[]>
  type Segments = Record<Layer, { closed: boolean; points: Point[] }[]>
  type Drawing = { auto: Auto; segments: Segments }
  interface Photo {
    index: number
    imgW: number
    imgH: number
    file: File
    group: number
    primary: boolean
    excluded: boolean
    frame: string
    state: string
    H: number[][]
    sheets: Point[][]
    snapshot: Drawing
    res: { ok?: boolean; correction?: number[]; printScale?: { approximate?: boolean } }
    assessment?: { text: string }
  }
  interface Replacement {
    edge: number
    source: number
    sourceEdge: number
  }
  interface Plan {
    key: string
    anchors: Record<number, Edge[]>
    replacements: Replacement[]
    confirmed: boolean
    approvedAt?: number
    parts?: boolean
    natural?: boolean
  }
  type Seam = {
    source: number
    other?: number
    count: number
    maxMm: number
    rmsMm: number
    method: "features" | "manual" | "anchors" | "fixed" | "graph"
  }
  type Transform = { cos: number; sin: number; tx: number; ty: number }
  interface Solution extends Drawing {
    ok: boolean
    reason?: string
    maxMm: number
    limitMm: number
    transforms: Record<number, Transform>
    seams: Seam[]
    graphSeams?: Seam[]
    warnings: string[]
  }
  interface Raster {
    canvas: HTMLCanvasElement
    bounds: { minX: number; minY: number; maxX: number; maxY: number }
    mmPerPx: number
    base?: ImageData
    corners?: Point[]
  }
  interface Mosaic extends Raster {
    seams: { source: number; overlapRatio: number; meanAbsDiff: number | null }[]
    reason?: string
  }
  type Settings = Record<"ortho" | "endpointSnap" | "snap" | "grid", boolean>
  interface StudioOptions {
    verifyBare: (file: File, width: number, height: number) => Promise<void>
    wb: Settings & { sourceFile: File | null }
    review: ReturnType<typeof createPlateReview>
    el: (id: string) => HTMLElement
  }
  type Controls = HTMLButtonElement | HTMLSelectElement | HTMLInputElement
  type Link = { a: number; b: number; pairs: Edge[] }
  type Tags = HTMLElementTagNameMap & {
    primary: HTMLButtonElement
    ghost: HTMLButtonElement
    alert: HTMLDivElement
  }
  type CloseInfo = { removed: number[]; indices: number[] }
  type SelectItem = [number, string]
  type ProjectPhoto = Omit<Photo, "snapshot"> & {
    settings: { mode: string }
    snapshot: Drawing & { layers: unknown; active: Point[] }
  }
  type Archive = {
    rows: ProjectPhoto[]
    meta: {
      anchorHistory?: unknown
      activeIndex: number
      target: number
      tools?: Settings
      plans?: [number, Plan][]
    }
  }
  const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
  function context(c: HTMLCanvasElement): CanvasRenderingContext2D {
    const ctx = c.getContext("2d")
    if (!ctx) throw Error("无法启用 2D 画布")
    return ctx
  }
  let review: StudioOptions["review"],
    wb: StudioOptions["wb"],
    el: StudioOptions["el"],
    panel: HTMLElement,
    status: HTMLElement
  let active = false,
    epoch = 0,
    analysis: AbortController | null = null
  let history: ReturnType<typeof readAnchorHistory>
  const plans = new Map<number, Plan>()
  function make<T extends keyof Tags>(tag: T, text?: string | null, cls?: string): Tags[T] {
    const n = ["button", "primary", "ghost", "select", "input", "alert"].includes(tag)
      ? (window.PlateUI.create(tag) as Tags[T])
      : (document.createElement(tag) as Tags[T])
    if (text != null) n.textContent = text
    if (cls) n.classList.add(...cls.split(" "))
    return n
  }
  function button(text: string, id: string, fn: () => void) {
    const n = make(id === "fusionRun" ? "primary" : id === "fusionClose" ? "ghost" : "button", text)
    n.type = "button"
    n.id = id
    n.onclick = fn
    return n
  }
  function info(text: string, error = false) {
    if (el("workbenchSection").hidden) el("projectOpenStart").after(status)
    else el("projectTools").after(status)
    status.classList.toggle("error", error)
    status.classList.toggle("info", !error)
    status.setAttribute("role", error ? "alert" : "status")
    status.textContent = text
  }
  function releaseCanvas(c: HTMLCanvasElement) {
    c.width = c.height = 0
  }
  function releaseViews(container: Element) {
    container.querySelectorAll("canvas").forEach(releaseCanvas)
  }
  let panelEvents = new AbortController()
  function invalidate() {
    panelEvents.abort()
    panelEvents = new AbortController()
    epoch++
    analysis?.abort()
    analysis = null
    if (panel) {
      panel.hidden = true
      releaseViews(panel)
      panel.replaceChildren()
    }
  }
  function download(blob: Blob, name: string) {
    const a = make("a")
    a.href = URL.createObjectURL(blob)
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30000)
  }
  async function task(fn: () => Promise<void>) {
    if (active || review.busy()) {
      info("请等待当前任务结束。", true)
      return
    }
    active = true
    try {
      await fn()
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) info(errorText(e), true)
    } finally {
      active = false
      panel.dispatchEvent(new Event("plate-idle"))
    }
  }
  function all() {
    return review.projectRows() as Photo[]
  }
  function byGroup(rows: Photo[]) {
    const groups = new Map<number, Photo[]>()
    for (const r of rows) {
      if (r.excluded) continue
      if (!groups.has(r.group)) groups.set(r.group, [])
      groups.get(r.group)!.push(r)
    }
    return groups
  }
  function validate(group: Photo[] | undefined) {
    if (!group?.length) throw Error("请选择未排除的样板照片")
    if (group.some((r) => !r.H || !r.snapshot || !r.res || r.state === "failed"))
      throw Error("组内有未定标照片，请重试或排除失败项")
    if (group.filter((r) => r.primary).length !== 1) throw Error("请先指定一张主图")
    return group.find((r) => r.primary)!
  }
  function keyOf(group: Photo[]) {
    return JSON.stringify(
      group.map((r) => [
        r.index,
        r.primary,
        r.res?.correction?.some((k) => k !== 1) ? JSON.stringify([r.frame, r.res.correction]) : r.frame,
      ]),
    )
  }
  function planFor(group: Photo[]) {
    const id = group[0].group,
      key = keyOf(group)
    if (deferred.has(id)) {
      if (!group.every((r) => r.res?.ok)) throw Error("请先完成原项目恢复，再修改融合方案")
      const stored = deferred.get(id)!
      discardGroup(id)
      if (stored.key === key) plans.set(id, stored)
    }
    let plan = plans.get(id)
    if (!plan || plan.key !== key) {
      plan = { key, anchors: {}, replacements: [], confirmed: false }
      plans.set(id, plan)
    }
    return plan
  }
  const identity = (r: Photo): Solution => ({
    ...r.snapshot,
    ok: true,
    transforms: { [r.index]: { cos: 1, sin: 0, tx: 0, ty: 0 } },
    seams: [],
    warnings: [],
    maxMm: 0,
    limitMm: 0,
  })
  function paths(drawing: Drawing, kind: Layer) {
    const list = [...(drawing.auto?.[kind] || [])]
    for (const s of drawing.segments?.[kind] || []) {
      for (let j = 1; j < s.points.length; j++) list.push([s.points[j - 1], s.points[j]])
      if (s.closed && s.points.length >= 3) list.push([s.points.at(-1)!, s.points[0]])
    }
    return list
  }
  function project(m: Pick<Raster, "bounds" | "mmPerPx">, p: Point): Point {
    return [(p[0] - m.bounds.minX) / m.mmPerPx, (p[1] - m.bounds.minY) / m.mmPerPx]
  }
  function annotate(m: Raster, drawing: Drawing, labels = false) {
    const c = m.canvas,
      ctx = context(c),
      width = Math.max(2, Math.max(c.width, c.height) / 720)
    ctx.save()
    ctx.lineJoin = "round"
    ctx.font = `bold ${Math.round(width * 7)}px sans-serif`
    for (const kind of ["outer", "inner"] as const)
      paths(drawing, kind).forEach(([a, b], i) => {
        const u = project(m, a),
          v = project(m, b)
        ctx.beginPath()
        ctx.moveTo(...u)
        ctx.lineTo(...v)
        ctx.lineWidth = width + 1
        ctx.strokeStyle = "#fff9"
        ctx.stroke()
        ctx.lineWidth = width
        ctx.strokeStyle = kind === "outer" ? "#e52b3e" : "#145fff"
        ctx.stroke()
        if (labels && kind === "outer") {
          const x = (u[0] + v[0]) / 2,
            y = (u[1] + v[1]) / 2
          ctx.fillStyle = "#13283d"
          ctx.fillRect(x - 3, y - width * 6, width * 10, width * 8)
          ctx.fillStyle = "white"
          ctx.fillText(String(i + 1), x, y)
        }
      })
    ctx.restore()
    return c
  }
  const png = (c: HTMLCanvasElement) =>
    new Promise<Blob>((resolve, reject) =>
      c.toBlob((b) => (b ? resolve(b) : reject(Error("无法生成 PNG"))), "image/png"),
    )
  function fromMosaic(group: Photo[], result: Solution, m: Mosaic) {
    const sheets = group.flatMap((r) => {
      const { cos: c, sin: s, tx, ty } = result.transforms[r.index]
      return r.sheets.map((poly) => poly.map(([x, y]): Point => [x * c - y * s + tx, x * s + y * c + ty]))
    })
    result.auto = extractRaster(m, sheets, false)
    result.segments = { outer: [], inner: [] }
  }
  function extractRaster(m: Raster, sheets: Point[][], strict: boolean) {
    const { minX, minY } = m.bounds,
      k = m.mmPerPx
    const auto: Auto | null = PlateTemplateExtract.autoDetect(
      {
        sourceCanvas: m.canvas,
        sheets,
        imagePlaneBounds: m.bounds,
        H: [
          [1 / k, 0, -minX / k],
          [0, 1 / k, -minY / k],
          [0, 0, 1],
        ],
      },
      { cleanMosaic: strict },
    )
    if (!auto || !PlatePrecision.closed({ auto }))
      throw Error("已对齐，但未提取到完整闭合轮廓。请检查重叠区或改用完整主图。")
    if (strict) {
      const area = Math.abs(auto.outer.reduce((sum, [[x, y], [u, v]]) => sum + x * v - u * y, 0)) / 2
      if (!Number.isFinite(area) || area < 0.05 * m.canvas.width * m.canvas.height * k * k)
        throw Error("候选外框可能只是局部图案，请检查底图或改用主图手绘。")
    }
    // 外框不得跨越拼接底图的未覆盖空洞。
    const { width: w, height: h } = m.canvas,
      rgba = context(m.canvas).getImageData(0, 0, w, h).data
    for (const edge of strict ? auto.outer.concat(auto.inner) : auto.outer) {
      const [[x, y], [u, v]] = edge.map((p) => project(m, p)),
        n = Math.ceil(Math.hypot(u - x, v - y))
      if (!Number.isFinite(n) || n <= 0 || n > 2 * (w + h)) throw Error("外框线段退化或超出拼接区域")
      for (let i = 0; i <= n; i++) {
        const a = Math.floor(x + ((u - x) * i) / n),
          b = Math.floor(y + ((v - y) * i) / n)
        if (a < 1 || a >= w - 1 || b < 1 || b >= h - 1 || !rgba[4 * (b * w + a) + 3])
          throw Error("外框触及无覆盖区，请增加重叠补拍")
        if (strict)
          for (let dy = -2; dy <= 2; dy++)
            for (let dx = -2; dx <= 2; dx++)
              if (
                a + dx < 0 ||
                b + dy < 0 ||
                a + dx >= w ||
                b + dy >= h ||
                !rgba[4 * ((b + dy) * w + a + dx) + 3]
              )
                throw Error("候选线靠近透明边缘，请补拍后重新提取。")
      }
    }
    return auto
  }
  function paperDrawing(
    m: Raster,
    approximate: boolean,
    group: Photo[],
    graph: Solution["transforms"],
    valid: () => boolean,
    fixed?: Parameters<typeof PlateMosaic.checkInk>[5],
  ) {
    const box = make("div"),
      result = make("div")
    const detect = button("从去靶底图提取 CAD", "paperDetect", () =>
      task(async () => {
        if (!valid()) return
        releaseViews(result)
        result.replaceChildren()
        info("正在独立识别去靶底图…")
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (!valid()) return
        const extracted = extractRaster(m, [], true),
          controller = (analysis = new AbortController())
        let supported: boolean[]
        try {
          supported = await PlateMosaic.checkInk(
            group,
            { transforms: graph },
            extracted.inner,
            m.mmPerPx,
            controller.signal,
            fixed,
          )
        } finally {
          if (analysis === controller) analysis = null
        }
        if (!valid()) return
        const auto = { ...extracted, inner: extracted.inner.filter((_, i) => supported[i]) },
          drawing: Drawing = { auto, segments: { outer: [], inner: [] } }
        const dxf = PlateDxf.build(drawing)
        if (!dxf.entities) throw Error("没有有效的重提线段。")
        const overlay = make("canvas")
        overlay.width = m.canvas.width
        overlay.height = m.canvas.height
        overlay.id = "paperCadCanvas"
        context(overlay).drawImage(m.canvas, 0, 0)
        annotate({ ...m, canvas: overlay }, drawing)
        result.append(
          overlay,
          make(
            "p",
            `独立副本：红色外框 ${auto.outer.length} 边，蓝色内线 ${auto.inner.length} 条。已排除 ${extracted.inner.length - auto.inner.length} 条原片证据不足的内线。不含手绘线，不修改原图。`,
          ),
        )
        if (approximate) {
          info("估算纸距仅供预览，请按实测纸距重新标定。", true)
          return
        }
        const label = make("label"),
          approve = make("input")
        approve.type = "checkbox"
        approve.id = "paperCadCheck"
        label.append(approve, " 已检查轮廓、接缝与内线，没有将拼缝误认为板边")
        const save = button("下载重提 DXF", "paperCadDxf", () => {
          if (valid() && result.contains(overlay) && approve.checked)
            download(new Blob([dxf.content]), fixed ? "固定机位-补拍重提副本.dxf" : "去标靶-重提副本.dxf")
        })
        save.disabled = true
        approve.onchange = () => {
          save.disabled = !approve.checked
        }
        result.append(label, save)
        info("请核对重提图纸，尤其是接缝和原先被遮挡的位置。")
      }),
    )
    box.append(detect, result)
    return box
  }
  async function build(group: Photo[], plan: Plan) {
    const controller = (analysis = new AbortController())
    try {
      return await buildActive(group, plan, controller.signal)
    } finally {
      if (analysis === controller) analysis = null
    }
  }
  async function buildActive(group: Photo[], plan: Plan, signal: AbortSignal) {
    const ref = validate(group)
    if (group.length > 1 && (!plan?.confirmed || plan.approvedAt !== PlatePrecision.target))
      throw Error("请先在融合面板核对同一样板并确认生成图纸")
    const parts = group.length > 1 && plan.parts
    // 局部补拍可显式选取手绘边；只纳入选中的线，不把整张补拍的杂线带入主图。
    const solveRows = group.map((r) => {
      if (r === ref || parts || group.length === 1) return r
      const picked = plan.replacements.filter((t) => t.source === r.index)
      if (!picked.length) return r
      const allEdges = paths(r.snapshot, "outer")
      const outer = picked.map((t) => allEdges[t.sourceEdge])
      if (outer.some((e) => !e)) throw Error("补拍边线已变化，请重新选择")
      return { ...r, snapshot: { auto: { outer, inner: [] }, segments: { outer: [], inner: [] } } }
    })
    const replacements = plan?.replacements?.map((t, i, arr) => ({
      ...t,
      sourceEdge: arr.slice(0, i).filter((v) => v.source === t.source).length,
    }))
    const tolerance = PlatePrecision.target
    // 存档只保留匹配方式及人工观测，不信任外部变换。批量导出时重新计算。
    let graph
    if (group.length > 1 && plan.natural) {
      const auto = await PlateAlign.analyze(group, {
        anchors: plan.anchors,
        tolerance,
        progress: info,
        signal,
      })
      signal.throwIfAborted()
      graph = auto.graph
    }
    const solved =
      group.length === 1
        ? identity(ref)
        : parts && graph
          ? graph
          : (parts ? PlateFusion.registerParts : PlateFusion.solve)(solveRows, {
              tolerance,
              anchors: plan.anchors,
              replacements,
              graph,
            })
    if (!solved.ok) throw Error(solved.reason || "联合求解未通过")
    const result = solved as Solution
    if (graph && result.ok) {
      result.graphSeams = graph.seams
      if (!parts) {
        result.warnings.push(...(graph.warnings || []))
        result.maxMm = Math.max(result.maxMm, graph.maxMm)
      } else result.warnings = [...(graph.warnings || []), "分段拼接重新提取底图线条，不合并手绘层。"]
    }

    const mosaic: Mosaic = await PlateMosaic.render(group, result, { maxSide: 2400, signal })
    signal.throwIfAborted()
    if (!mosaic.canvas) throw Error(mosaic.reason || "拼接未通过")
    if (parts) fromMosaic(group, result, mosaic)
    if (group.length > 1 && group.some((r) => r.res.printScale?.approximate))
      result.warnings.push("纸边估算比例仅供预览，须按实测中心距重新标定才能输出融合图纸。")
    const drawing = group.length === 1 ? ref.snapshot : result
    const dxf: { content: string; entities: number } = PlateDxf.build(drawing)
    if (!dxf.entities) throw Error("没有可导出的几何")
    annotate(mosaic, drawing)
    return {
      canvas: mosaic.canvas,
      dxf,
      result,
      seams: mosaic.seams || [],
      previewOnly: group.length > 1 && group.some((r) => r.res.printScale?.approximate),
    }
  }
  // 中断恢复时，仅为另存保留未应用的项目输入，不让它们参与计算。
  const deferred = new Map<number, Plan>()
  let pendingSettings:
    { target: number; tools?: Settings; index: number; edited: Set<keyof Settings | "target"> } | undefined
  let pendingPrimary = new Map<number, { group: number; primary: boolean }>()
  const switches: Record<keyof Settings, string> = {
    ortho: "wbOrthoBtn",
    endpointSnap: "wbEndpointBtn",
    snap: "wbSnapBtn",
    grid: "wbGridBtn",
  }
  const currentTools = (): Settings => ({
    ortho: wb.ortho,
    endpointSnap: wb.endpointSnap,
    snap: wb.snap,
    grid: wb.grid,
  })
  function discardGroup(id: number) {
    plans.delete(id)
    deferred.delete(id)
    for (const [key, v] of pendingPrimary) if (v.group === id) pendingPrimary.delete(key)
  }
  function preserve(rows: ProjectPhoto[], meta: Archive["meta"]) {
    pendingSettings = {
      target: meta.target,
      tools: meta.tools,
      index: meta.activeIndex,
      edited: new Set(),
    }
    pendingPrimary = new Map(rows.map((r) => [r.index, { group: r.group, primary: r.primary }]))
    for (const [id, p] of meta.plans ?? []) deferred.set(id, { ...p, confirmed: false })
  }
  async function save() {
    const live = all(),
      pending = pendingSettings,
      tools = currentTools()
    const rows = live.map((r) =>
      pendingPrimary.get(r.index)?.group === r.group
        ? { ...r, primary: pendingPrimary.get(r.index)!.primary }
        : r,
    )
    const index = pending && rows[pending.index] ? pending.index : review.activeIndex()
    if (pending?.tools)
      for (const key of Object.keys(tools) as (keyof Settings)[])
        if (!pending.edited.has(key) && typeof pending.tools[key] === "boolean")
          tools[key] = pending.tools[key]
    const kept = new Map([...deferred, ...plans])
    const archivePlans: [number, Plan][] = []
    for (const [id, p] of kept) {
      const group = rows.filter((r) => r.group === id && !r.excluded)
      if (group.length < 2 || !group.some((r) => r.primary)) continue
      if (
        !deferred.has(id) &&
        (!group.every((r) => r.res?.ok && r.snapshot && r.frame) || keyOf(group) !== p.key)
      )
        continue
      archivePlans.push([id, p])
    }
    checkPlanReferences(rows, archivePlans, index)
    info("正在打包原片及编辑数据…")
    const blob: Blob = await PlateProject.pack(rows, {
      ...(history === undefined ? {} : { anchorHistory: history }),
      target:
        pending && Number.isFinite(pending.target) && !pending.edited.has("target")
          ? pending.target
          : PlatePrecision.target,
      activeIndex: index,
      tools,
      plans: archivePlans.map(([id, p]) => [
        id,
        {
          key: p.key,
          anchors: p.anchors,
          replacements: p.replacements,
          natural: !!p.natural,
          parts: !!p.parts,
        },
      ]),
    })
    download(blob, "样板项目.plate")
    info(
      `已生成项目文件，包含原片 ${rows.length} 张、标定设置、分组和编辑。${deferred.size ? `已保留 ${deferred.size} 个待恢复融合方案，尚未应用。` : ""}`,
    )
  }
  async function open(file: File) {
    const { rows, meta } = (await PlateProject.unpack(file)) as unknown as Archive
    const incoming = readAnchorHistory(meta.anchorHistory)
    if (
      rows.some(
        (r, i) =>
          i !== r.index ||
          !r.settings?.mode ||
          (r.snapshot && (!r.snapshot.layers || !r.snapshot.active || !r.frame)),
      )
    )
      throw Error("项目的照片顺序或坐标记录不完整")
    const validPoint = (p: unknown) =>
      Array.isArray(p) && p.length === 2 && p.every((x) => Number.isFinite(x) && Math.abs(x) < 1e7)
    if (
      meta.plans != null &&
      (!Array.isArray(meta.plans) ||
        meta.plans.length > 500 ||
        meta.plans.some((entry) => {
          if (!Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(entry[0])) return true
          const p = entry[1]
          if (
            typeof p?.key !== "string" ||
            !p.anchors ||
            typeof p.anchors !== "object" ||
            Array.isArray(p.anchors) ||
            !Array.isArray(p.replacements)
          )
            return true
          return (
            p.replacements.some(
              (r) => ![r?.edge, r?.source, r?.sourceEdge].every((n) => Number.isSafeInteger(n) && n >= 0),
            ) ||
            Object.entries(p.anchors).some(
              ([k, list]) =>
                !/^\d+$/.test(k) ||
                !Array.isArray(list) ||
                list.length > 512 ||
                list.some((pair) => !Array.isArray(pair) || pair.length !== 2 || !pair.every(validPoint)),
            )
          )
        }))
    )
      throw Error("项目控制点或替边方案损坏")
    // 旧版批量导出也会为单图及失败组生成空缓存；无人工记录的非融合组无需还原。
    if (meta.plans)
      meta.plans = meta.plans.filter(([id, p]) => {
        const members = rows.filter((r) => r.group === id && !r.excluded)
        return (
          !members.length ||
          (members.length > 1 && members.some((r) => r.primary)) ||
          Object.keys(p.anchors).length > 0 ||
          p.replacements.length > 0
        )
      })
    checkPlanReferences(rows, meta.plans, meta.activeIndex)
    if ((wb.sourceFile || review.hasRows()) && !window.confirm("打开项目会替换当前批次，是否继续？")) return
    info("正在恢复项目，重新核对各图标定…")
    const { restored, stopped } = await review.importRows(
      rows as unknown as import("./batch-review.ts").BatchRow[],
      meta.activeIndex,
      () => {
        history = incoming
      },
    )
    if (stopped || !restored.some((r) => r.res?.ok)) preserve(rows, meta)
    if (stopped) {
      const completed = restored.filter((r) => r.res?.ok).length
      info(
        `项目恢复已停止 · 已完成 ${completed}/${rows.length} 张。未应用项目容差、工具设置和融合方案，请重新打开原项目以完整恢复。`,
        true,
      )
      return
    }
    if (!restored.some((r) => r.res?.ok)) {
      info(`未能恢复可用照片 · 已保留 ${rows.length} 张原片和项目历史，可在批量复核中保存或重试。`, true)
      return
    }
    if (Number.isFinite(meta.target)) {
      const input = el("toleranceMm") as HTMLInputElement
      input.value = String(meta.target)
      input.dispatchEvent(new Event("input"))
      review.refresh()
    }
    let skippedPlans = 0
    for (const entry of Array.isArray(meta.plans) ? meta.plans : []) {
      if (!Array.isArray(entry)) continue
      const [id, p] = entry
      if (
        !Number.isInteger(id) ||
        typeof p?.key !== "string" ||
        !Array.isArray(p.replacements) ||
        !p.anchors ||
        typeof p.anchors !== "object"
      )
        continue
      const group = restored.filter((r) => r.group === id && !r.excluded)
      if (group.some((r) => !r.res?.ok)) {
        for (const r of rows)
          if (r.group === id) pendingPrimary.set(r.index, { group: id, primary: r.primary })
        deferred.set(id, { ...p, confirmed: false })
        continue
      }
      if (
        group.some((r) => !r.res || !r.snapshot || !r.frame) ||
        keyOf(group as unknown as Photo[]) !== p.key
      ) {
        skippedPlans++
        continue
      }
      plans.set(id, {
        natural: p.natural === true,
        parts: p.parts === true,
        key: p.key,
        anchors: p.anchors,
        replacements: p.replacements,
        confirmed: false,
      })
    }

    for (const key of Object.keys(switches) as (keyof Settings)[]) {
      const id = switches[key]
      if (typeof meta.tools?.[key] === "boolean" && wb[key] !== meta.tools[key]) el(id).click()
    }
    const failed = restored.filter((r) => !r.res).length
    info(
      `项目已打开 · ${rows.length} 张 · ${failed} 张需复核或重试。${skippedPlans ? `已跳过 ${skippedPlans} 个标定变化或失效的融合方案。` : ""}融合方案请重新预览确认。`,
      !!failed || !!skippedPlans,
    )
  }
  async function batch() {
    const groups = byGroup(all()),
      entries: { name: string; data: Blob | string }[] = [],
      report = ["接缝偏差为图间一致性，不代表实际尺寸验收。包含未评估的单图时请先复核再使用。"]
    let success = 0
    const ticket = epoch
    if (!groups.size) throw Error("没有未排除的照片")
    const included = [...groups.values()].flat().sort((a, b) => a.index - b.index)
    for (const row of included) {
      await digestPhoto(row.file)
      if (ticket !== epoch) throw Error("项目已更改，请重新导出")
    }
    if (included.length > 1)
      report.push("全批次（不含排除项）", ...reviewEvidence(included, PlatePrecision.target, true))
    for (const [id, group] of groups) {
      info(`正在导出样板 ${id}…`)
      let temporary: HTMLCanvasElement | undefined
      try {
        if (ticket !== epoch) throw Error("项目已更改，请重新导出")
        report.push(
          `样板-${id} 原片复核`,
          ...reviewEvidence(group, PlatePrecision.target).map((s) => "  " + s),
        )
        const art = await build(group, planFor(group))
        temporary = art.canvas
        if (art.previewOnly) throw Error("比例未实测，只能预览")
        const name = `样板-${id}`
        entries.push(
          { name: name + ".dxf", data: art.dxf.content },
          { name: name + ".png", data: await png(art.canvas) },
        )
        report.push(
          `${name}：${group.length} 张，${art.dxf.entities} 条图元，${group.map((r) => r.assessment?.text || "请复核").join("；")}`,
        )
        success++
        for (const s of [...new Set([...(art.result.graphSeams || []), ...art.result.seams])])
          if (s.method !== "graph" || s.count)
            report.push(
              `  #${s.source + 1} ↔ #${(s.other ?? group.find((r) => r.primary)!.index) + 1}：最大偏差 ${s.maxMm.toFixed(3)} mm，RMS ${s.rmsMm.toFixed(3)} mm`,
            )
        for (const reason of art.result.warnings || []) report.push("  " + reason)
      } catch (e) {
        report.push(`样板-${id} 跳过：${errorText(e)}`)
      } finally {
        if (temporary) releaseCanvas(temporary)
      }
      if (ticket !== epoch) throw Error("项目已更改，请重新导出")
    }
    if (!success) throw Error(report.join("；"))
    entries.push({ name: "复核清单.txt", data: report.join("\r\n") })
    const blob: Blob = await PlateProject.zip(entries)
    if (ticket !== epoch) throw Error("项目已更改，请重新导出")
    download(blob, "样板图纸.zip")
    info(
      `导出 ${success}/${groups.size} 组，每组一份 DXF 和拼接 PNG；未通过的组见复核清单。`,
      success < groups.size,
    )
  }
  function selector(id: string, label: string, items: SelectItem[]) {
    const select = make("select")
    select.id = id
    select.setAttribute("aria-label", label)
    for (const [key, name] of items) select.add(new Option(name, String(key)))
    return select
  }
  function labelEdges(row: Photo): SelectItem[] {
    return paths(row.snapshot, "outer").map(([a, b], i) => [
      i,
      `${i + 1} · ${Math.hypot(a[0] - b[0], a[1] - b[1]).toFixed(1)} mm`,
    ])
  }
  function pairView(
    m: Raster,
    title: string,
    choose: ((point: Point) => void) | null,
    area?: (p: Point) => boolean,
  ) {
    const figure = make("figure"),
      caption = make("figcaption", title),
      c = m.canvas
    c.setAttribute("aria-label", title)
    c.style.cursor = "crosshair"
    figure.append(caption, c)
    const ctx = context(c),
      base = m.base ?? ctx.getImageData(0, 0, c.width, c.height)
    if (choose)
      c.onclick = (e) => {
        const rect = c.getBoundingClientRect(),
          x = ((e.clientX - rect.left) * c.width) / rect.width,
          y = ((e.clientY - rect.top) * c.height) / rect.height
        if (!base.data[(Math.floor(y) * c.width + Math.floor(x)) * 4 + 3]) {
          info("请选择有原片覆盖的位置。", true)
          return
        }
        let p: Point = [m.bounds.minX + x * m.mmPerPx, m.bounds.minY + y * m.mmPerPx]
        if (area?.(p)) return
        let nearest = (12 * c.width) / rect.width
        for (const a of m.corners || []) {
          const [u, v] = project(m, a),
            d = Math.hypot(x - u, y - v)
          if (d < nearest) {
            nearest = d
            p = [...a]
          }
        }
        choose(p)
      }
    return {
      figure,
      base,
      bounds: m.bounds,
      mmPerPx: m.mmPerPx,
      mark(points: Point[]) {
        ctx.putImageData(base, 0, 0)
        points.forEach((p, i) => {
          const [x, y] = project(m, p)
          ctx.beginPath()
          ctx.arc(x, y, 15, 0, 2 * Math.PI)
          ctx.fillStyle = "#0c7357"
          ctx.fill()
          ctx.strokeStyle = "#fff"
          ctx.lineWidth = 2
          ctx.stroke()
          ctx.font = "bold 18px sans-serif"
          ctx.fillStyle = "white"
          ctx.fillText(String(i + 1), x - 6, y + 6)
        })
      },
    }
  }
  async function view(row: Photo, signal?: AbortSignal) {
    const m: Raster = await PlateMosaic.render([row], identity(row), { maxSide: 1440, signal })
    m.corners = paths(row.snapshot, "outer").concat(paths(row.snapshot, "inner")).flat()
    annotate(m, row.snapshot, true)
    return m
  }
  async function editor(copyMode = false) {
    const rows = all(),
      current = rows.find((r) => r.index === review.activeIndex())
    if (!current) throw Error("请选择当前样板")
    const group = byGroup(rows).get(current.group) ?? [],
      ref = validate(group)
    if (group.length < 2) {
      if (copyMode) throw Error("请先选中同一样板照片并建组。")
      invalidate()
      const original = wb.sourceFile,
        version = epoch
      panel.hidden = false
      panel.inert = false
      const append = button("追加同一样板的带靶照片", "precisionAppend", () => {
        if (version === epoch && original === wb.sourceFile && !active && !review.busy())
          el("wbAppendPhotoBtn").click()
      })
      panel.replaceChildren(
        make("strong", "精确测量 · 还需一张带靶照片"),
        make(
          "p",
          "保持标靶和样板不动，换个角度拍全样板。追加后自动归入当前组；已导入的照片请在批量复核中选中建组。",
          "hint",
        ),
        append,
        button("关闭", "fusionClose", invalidate),
      )
      info("已保留当前照片。追加带靶补拍后，再点精确测量。")
      append.focus()
      return
    }
    invalidate()
    const token = epoch,
      plan = planFor(group)
    const header = make("div", null, "fusion-bar"),
      boards = make("div", null, "fusion-pair"),
      controls = make("div", null, "fusion-bar")
    const output = make("div"),
      note = make("p", "", "hint"),
      replaced = make("p", "", "hint")
    const source = selector(
      "fusionSource",
      "补拍照片",
      group.filter((r) => r !== ref).map((r) => [r.index, `#${r.index + 1} ${r.file.name}`]),
    )
    const mainEdge = selector("mainEdge", "主图边号", labelEdges(ref)),
      otherEdge = selector("otherEdge", "补拍边号", [])
    let pair: Edge[] = [],
      pending: Point | null = null,
      other: Photo,
      la: ReturnType<typeof pairView>,
      lb: ReturnType<typeof pairView>
    const confirm = document.createElement("input")
    confirm.type = "checkbox"
    confirm.id = "fusionConfirm"
    const box = make("label")
    box.append(
      confirm,
      copyMode
        ? " 这些照片拍的是同一样板，已核对板面位置"
        : " 已核对为同一实物；匹配点在板面，使用固定靶时标靶未移动",
    )
    const reset = () => {
      plan.confirmed = false

      releaseViews(output)
      output.replaceChildren()
    }
    confirm.onchange = reset
    const parts = document.createElement("input")
    parts.type = "checkbox"
    parts.id = "fusionParts"
    parts.checked = !!plan.parts
    const partsLabel = make("label")
    partsLabel.append(parts, " 分段拼接：各片无完整主框，先拼底图再重新提线（不含手绘）")
    function mode() {
      plan.parts = parts.checked
      for (const n of [
        mainEdge,
        otherEdge,
        el("replaceEdge") as HTMLButtonElement,
        el("clearEdges") as HTMLButtonElement,
      ])
        n.disabled = plan.parts
      replaced.hidden = plan.parts
    }
    parts.onchange = () => {
      mode()
      changeAlignment()
    }
    const regionBox = make("div", null, "fusion-bar"),
      regionNote = make("p", "", "hint")
    const areas = new Map<number, Point[]>()
    let corner: { index: number; p: Point } | undefined
    const region = document.createElement("input")
    region.type = "checkbox"
    region.id = "paperRegion"
    const label = make("label")
    label.append(region, " 框选板面纹理（仅去标靶预览）")
    regionBox.append(label, regionNote)
    regionNote.setAttribute("role", "status")
    function refreshArea() {
      regionNote.textContent = !region.checked
        ? ""
        : corner
          ? `请在 #${corner.index + 1} 点对角位置。`
          : `每张图点两个对角，框住相同的板面纹理，避开背景。已选 ${areas.size}/${group.length} 张。`
      la.mark(region.checked ? [] : pair.map((v) => v[1]))
      lb.mark(region.checked ? [] : pair.map((v) => v[0]).concat(pending ? [pending] : []))
      if (!region.checked) return
      for (const [r, v] of [
        [ref, la],
        [other, lb],
      ] as const) {
        const c = v.figure.querySelector("canvas")!,
          ctx = context(c),
          poly = areas.get(r.index)
        ctx.strokeStyle = "#ffb000"
        ctx.lineWidth = 5
        if (corner?.index === r.index) {
          const [x, y] = project(v, corner.p)
          ctx.strokeRect(x - 7, y - 7, 14, 14)
        } else if (poly) {
          const [x, y] = project(v, poly[0]),
            [u, w] = project(v, poly[2])
          ctx.strokeRect(x, y, u - x, w - y)
        }
      }
    }
    function pickArea(r: Photo, p: Point) {
      if (!region.checked) return false
      if (corner && corner.index !== r.index) {
        info("请先在同一张照片点完两个对角。", true)
        return true
      }
      releaseViews(output)
      output.replaceChildren()
      if (!corner) {
        corner = { index: r.index, p }
        areas.delete(r.index)
      } else {
        const [x, y] = corner.p,
          [u, v] = p
        if (Math.min(Math.abs(u - x), Math.abs(v - y)) < 5) {
          info("框选范围太窄，请选更大的纹理区域。", true)
          return true
        }
        areas.set(r.index, [
          [x, y],
          [u, y],
          [u, v],
          [x, v],
        ])
        corner = undefined
      }
      refreshArea()
      return true
    }
    region.onchange = () => {
      corner = undefined
      areas.clear()
      pending = null
      releaseViews(output)
      output.replaceChildren()
      update()
    }
    function update() {
      refreshArea()
      note.hidden = region.checked
      note.textContent =
        `#${other.index + 1} · ${pair.length} 对控制点 · ` +
        (pending
          ? "请在左侧主图点击相同位置"
          : "先点右侧补拍，再点左侧主图。靠近端点可自动吸附。未开启纹理匹配时，零对使用固定标靶。手工至少两对，分段或全局配准至少三对。指定替边后该补拍仅提供所选边。")
      replaced.textContent =
        plan.replacements
          .map((t) => `主边 ${t.edge + 1} ← #${t.source + 1} 边 ${t.sourceEdge + 1}`)
          .join("；") || "未指定替换边，默认联合拟合。"
    }
    const alignment = make("div", null, "fusion-bar"),
      diagnostics = make("div", null, "hint"),
      ideas = make("div")
    const autoMode = document.createElement("input")
    autoMode.type = "checkbox"
    autoMode.id = "naturalMode"
    autoMode.checked = !!plan.natural
    const opt = make("label")
    opt.append(autoMode, " 自动匹配纹理并联合配准（2–24 张，支持接力重叠）")
    const changeAlignment = () => {
      reset()
      releaseViews(diagnostics)
      diagnostics.replaceChildren()
      ideas.replaceChildren()
    }
    autoMode.onchange = () => {
      plan.natural = autoMode.checked
      changeAlignment()
    }
    const cancel = button("停止分析", "stopAlignment", () => analysis?.abort())
    cancel.hidden = true
    function lockAnalysis() {
      const previous = Array.from(panel.querySelectorAll<Controls>("button,select,input")).filter(
        (n) => n !== cancel && !n.disabled,
      )
      previous.forEach((n) => (n.disabled = true))
      boards.inert = true
      cancel.hidden = false
      return () => {
        previous.forEach((n) => (n.disabled = false))
        boards.inert = false
        cancel.hidden = true
      }
    }
    const test = button("分析匹配与边缘", "analyzeAlignment", () =>
      task(async () => {
        if (pending) throw Error("请先完成或撤销当前点对")
        changeAlignment()
        const controller = (analysis = new AbortController())
        const unlock = lockAnalysis()
        try {
          const tolerance = PlatePrecision.target
          const data = await PlateAlign.analyze(group, {
            anchors: plan.anchors,
            tolerance,
            signal: controller.signal,
            qualityOnly: !plan.natural,
            progress: info,
          })
          if (epoch !== token) return
          const pose =
            data.graph ||
            (parts.checked ? PlateFusion.registerParts : PlateFusion.solve)(group, {
              anchors: plan.anchors,
              tolerance,
            })
          if (!pose.ok) throw Error(pose.reason)
          diagnostics.append(make("strong", plan.natural ? "全局配准检查" : "固定靶 / 手动配准检查"))
          for (const s of pose.seams) diagnostics.append(make("p", seamText(s as Seam)))
          for (const w of pose.warnings || []) diagnostics.append(make("p", w))
          if (data.links) showConnections(data.links)
          if (data.misses?.length)
            diagnostics.append(make("p", `${data.misses.length} 对未直接匹配，其余有效连接已覆盖整组。`))
          if (parts.checked) {
            info("配准检查完成，可进行分段拼接。")
            return
          }
          const measurements = plan.natural
            ? (
                await PlateAlign.analyze(group, {
                  qualityOnly: true,
                  tolerance,
                  signal: controller.signal,
                  progress: info,
                })
              ).measurements
            : data.measurements
          if (token !== epoch) return
          const recommendations: (Replacement & { reason: string })[] = PlateEdges.recommend(
            group,
            measurements,
            pose.transforms,
            { tolerance },
          )
          for (const rec of recommendations) {
            const line = make("div", null, "fusion-bar")
            const apply = button("采用建议", `useEdge-${rec.edge}`, () => {
              if (plan.replacements.some((t) => t.edge === rec.edge)) return
              plan.replacements.push({ edge: rec.edge, source: rec.source, sourceEdge: rec.sourceEdge })
              reset()
              update()
              apply.disabled = true
              apply.textContent = "已选用"
            })
            const exists = plan.replacements.some((t) => t.edge === rec.edge)
            if (exists) {
              apply.disabled = true
              apply.textContent = "已指定"
            }
            line.append(
              make(
                "span",
                `主边 ${rec.edge + 1} ← #${rec.source + 1} 边 ${rec.sourceEdge + 1} · ${rec.reason}`,
              ),
              apply,
            )
            ideas.append(line)
          }
          info(
            recommendations.length
              ? `发现 ${recommendations.length} 条候选补边，请核对后逐条采用。`
              : "未发现质量明显更好的对应边，保留主图。",
          )
        } catch (e) {
          if (token === epoch) {
            changeAlignment()
            info(e instanceof Error && e.name === "AbortError" ? "已取消分析" : errorText(e), true)
          }
        } finally {
          unlock()
          if (analysis === controller) analysis = null
        }
      }),
    )
    alignment.append(opt, test, cancel)
    // 显示自动匹配的原始观测，不把它们写入人工点对。
    function showConnections(links: Link[]) {
      for (const link of links) {
        const a = group.find((r) => r.index === link.a),
          b = group.find((r) => r.index === link.b)
        if (
          !a ||
          !b ||
          (plan.anchors[a.index]?.length && b === ref) ||
          (plan.anchors[b.index]?.length && a === ref)
        )
          continue
        const show = button(
          `查看 #${a.index + 1} ↔ #${b.index + 1} 匹配点`,
          `matches-${a.index}-${b.index}`,
          () =>
            task(async () => {
              const box = make("div", null, "fusion-pair")
              for (const [j, row] of [a, b].entries()) {
                // 复用左右两张已解码的正射底图。独立画布绘点，不改人工控制点。
                const cached = row === ref ? la : row === other ? lb : null
                let m: Raster
                if (cached) {
                  const { base, bounds, mmPerPx } = cached
                  const canvas = make("canvas")
                  canvas.width = base.width
                  canvas.height = base.height
                  m = { canvas, base, bounds, mmPerPx }
                } else m = await view(row)
                if (token !== epoch) return
                const f = pairView(m, `#${row.index + 1} · ${row.file.name}`, null)
                f.mark(link.pairs.map((pair) => pair[j]))
                m.canvas.style.cursor = "default"
                box.append(f.figure)
              }
              releaseViews(diagnostics)
              diagnostics.querySelector(".fusion-pair")?.remove()
              diagnostics.append(box)
            }),
        )
        diagnostics.append(show)
      }
    }
    function seamText(s: Seam) {
      const dest = (s.other ?? ref.index) + 1
      return `#${s.source + 1} ↔ #${dest} · ${{ features: "纹理", manual: "人工", fixed: "固定靶", anchors: "人工", graph: "几何" }[s.method] || "几何"} · ${s.count ?? "—"} 个观测 · 最大偏差 ${s.maxMm.toFixed(3)} mm · RMS ${s.rmsMm.toFixed(3)} mm`
    }
    const fields: HTMLInputElement[] = []
    function addNumeric() {
      const entry = make("details"),
        row = make("div", null, "fusion-bar")
      entry.append(make("summary", "精确输入对应点（局部毫米坐标）"), row)
      for (const name of ["补拍 X", "补拍 Y", "主图 X", "主图 Y"]) {
        const n = make("input") as HTMLInputElement
        n.type = "number"
        n.step = "any"
        n.classList.add("fusion-coordinate")
        n.placeholder = name
        n.setAttribute("aria-label", name)
        fields.push(n)
        row.append(n)
      }
      row.append(
        button("添加点对", "anchorAdd", () => {
          const p = fields.map((n) => n.valueAsNumber)
          if (!p.every((x) => Number.isFinite(x) && Math.abs(x) < 1e7)) {
            info("请填写两张图中同一位置的 X、Y 毫米坐标。", true)
            return
          }
          pair.push([
            [p[0], p[1]],
            [p[2], p[3]],
          ])
          pending = null
          fields.forEach((n) => (n.value = ""))
          changeAlignment()
          update()
        }),
      )
      return entry
    }
    async function switchSource() {
      if (region.checked) corner = undefined
      const unlock = lockAnalysis()
      cancel.hidden = true
      fields.forEach((field) => (field.value = ""))
      source.disabled = true
      controls.inert = true
      boards.inert = true
      pending = null
      try {
        const selected = group.find((r) => r.index === Number(source.value))
        if (!selected) throw Error("找不到补拍照片")
        const right = await view(selected)
        if (token !== epoch) {
          releaseCanvas(right.canvas)
          return
        }
        installRight(selected, right)
      } catch (e) {
        if (token !== epoch) return
        if (other) {
          source.value = String(other.index)
          update()
        } else invalidate()
        throw e
      } finally {
        unlock()
        source.disabled = false
        controls.inert = false
        boards.inert = false
      }
    }
    source.onchange = () => task(switchSource)
    header.append(
      make("strong", `样板 ${ref.group} · ${group.length} 张`),
      source,
      button("关闭", "fusionClose", invalidate),
    )
    controls.append(
      button("撤销点对", "anchorUndo", () => {
        if (pending) pending = null
        else pair.pop()
        changeAlignment()
        update()
      }),
      button("清空本图点对", "anchorClear", () => {
        pending = null
        pair.length = 0
        changeAlignment()
        update()
      }),
      make("span", "主边"),
      mainEdge,
      make("span", "取自补拍边"),
      otherEdge,
      button("指定替边", "replaceEdge", () => {
        if (Number(mainEdge.value) >= ref.snapshot.auto.outer.length || !mainEdge.value || !otherEdge.value) {
          info("两侧都需要可用的外框线段。", true)
          return
        }
        const edge = Number(mainEdge.value)
        plan.replacements = plan.replacements.filter((t) => t.edge !== edge)
        plan.replacements.push({ edge, source: other.index, sourceEdge: Number(otherEdge.value) })
        changeAlignment()
        update()
      }),
      button("清除替边", "clearEdges", () => {
        plan.replacements = []
        changeAlignment()
        update()
      }),
    )
    async function solve() {
      if (copyMode && !autoMode.checked && group.some((r) => r !== ref && !plan.anchors[r.index]?.length))
        throw Error("固定靶精测须核对标靶未移动，请从「精确测量」入口操作。")
      if (!confirm.checked) throw Error("请先核对照片属于同一实物及标靶位置。")
      if (pending) throw Error("请完成或撤销未配对的控制点。")
      reset()
      info("正在检查接缝并生成拼接图…")
      const unlock = lockAnalysis()
      try {
        const art = await build(group, { ...plan, confirmed: true, approvedAt: PlatePrecision.target })
        if (epoch !== token) {
          releaseCanvas(art.canvas)
          return
        }
        const result = art.result
        if (result.graphSeams) releaseViews(diagnostics)
        if (result.graphSeams)
          diagnostics.replaceChildren(
            make("strong", "全局连接偏差"),
            ...result.graphSeams.map((s) => make("p", seamText(s))),
          )
        const description = art.seams
          .filter((m) => m.source !== ref.index)
          .map((m) => {
            const s =
              result.graphSeams && parts.checked ? null : result.seams.find((v) => v.source === m.source)
            return `${s && (s.count || s.method !== "graph") ? seamText(s) : "补拍 #" + (m.source + 1)} · 重叠 ${((m?.overlapRatio || 0) * 100).toFixed(1)}% · 平均色差 ${m?.meanAbsDiff?.toFixed(1) ?? "—"}/255`
          })
        output.append(
          make("h3", `融合图纸 · ${result.auto.outer.length} 边 · ${result.auto.inner.length} 条内线`),
          art.canvas,
        )
        for (const text of [...description, ...result.warnings]) output.append(make("p", text, "hint"))
        if (art.previewOnly) {
          info("拼接预览完成，请先校准打印比例再导出融合图。", true)
          return
        }
        const base = `样板-${ref.group}-融合`
        output.append(
          button("下载融合 DXF", "fusionDxf", () => download(new Blob([art.dxf.content]), base + ".dxf")),
          button("下载拼接 PNG", "fusionPng", () =>
            task(async () => download(await png(art.canvas), base + ".png")),
          ),
        )
        plan.confirmed = true
        plan.approvedAt = PlatePrecision.target

        info(`已生成一份图纸。接缝复核线 ${result.limitMm} mm，跨图偏差不代表绝对测量精度。`)
      } catch (error) {
        if (token !== epoch) return
        if (error instanceof Error && error.name === "AbortError") {
          reset()
          info("已取消拼接，未生成新图纸。", true)
        } else throw error
      } finally {
        unlock()
      }
    }
    const help = make("details")
    const clean = button("去标靶预览", "paperPreview", () =>
      task(async () => {
        if (!confirm.checked || pending) throw Error("请先核对同一样板，并完成未配对的控制点。")
        if (group.some((r) => !r.sheets?.length)) throw Error("请先确认每张照片的标靶范围。")
        if (region.checked && (corner || areas.size !== group.length))
          throw Error("请先为每张照片框选纹理，或取消框选。")
        if (region.checked && group.some((r) => plan.anchors[r.index]?.length))
          throw Error("已有人工控制点，请取消框选或先清空点对。")
        const control = (analysis = new AbortController()),
          unlock = lockAnalysis()
        releaseViews(output)
        output.replaceChildren()
        try {
          info("正在按样板纹理和控制点匹配，不假定标靶固定…")
          const inside = (p: Point, photo: Photo) =>
            photo.sheets.some((poly) => {
              if (poly.length !== 4) return true
              const signs = poly.map(([x, y], i) => {
                const [u, v] = poly[(i + 1) % 4]
                return (u - x) * (p[1] - y) - (v - y) * (p[0] - x)
              })
              return signs.every((x) => x >= -1e-6) || signs.every((x) => x <= 1e-6)
            })
          const inFrame = ([x, y]: Point, row: Photo) => {
            const [u, v, z] = row.H.map(([a, b, c]) => a * x + b * y + c)
            return z > 1e-9 && u >= 0 && v >= 0 && u / z < row.imgW && v / z < row.imgH
          }
          // 沿最长近似基线检查跨向分布，不能以三个几乎共线的控制点代替整片核验。
          const spread = (points: Point[]) => {
            const [x, y] = points[0]
            const [u, v] = points.reduce((best, p) =>
              Math.hypot(p[0] - x, p[1] - y) > Math.hypot(best[0] - x, best[1] - y) ? p : best,
            )
            const d = Math.hypot(u - x, v - y)
            return (
              d > 0 &&
              points.some(
                ([a, b]) =>
                  Math.abs((u - x) * (b - y) - (v - y) * (a - x)) >
                  d * Math.max(0.02 * d, PlatePrecision.target),
              )
            )
          }
          const others = group.filter((r) => r !== ref)
          for (const r of others) {
            const matches = plan.anchors[r.index] ?? []
            if (matches.length && matches.length < 3)
              throw Error(`补拍 #${r.index + 1} 还需 ${3 - matches.length} 对控制点，请在样板不同位置选点。`)
            if (matches.some(([a, b]) => !inFrame(a, r) || !inFrame(b, ref)))
              throw Error(`补拍 #${r.index + 1} 的点超出照片，请重新点选。`)
            if (matches.some(([a, b]) => inside(a, r) || inside(b, ref)))
              throw Error(`补拍 #${r.index + 1} 的控制点落在靶纸上，请改选样板上的同名点。`)
            if (matches.length && (!spread(matches.map((m) => m[0])) || !spread(matches.map((m) => m[1]))))
              throw Error(`补拍 #${r.index + 1} 的点过于集中或接近直线，请换一个离直线更远的点。`)
          }
          const manual = others.every((r) => (plan.anchors[r.index]?.length ?? 0) >= 3)
          const graph = manual
            ? PlateAlign.solve(group, [], plan.anchors, PlatePrecision.target)
            : (
                await PlateAlign.analyze(
                  region.checked
                    ? group.map((r) => ({
                        ...r,
                        snapshot: {
                          ...r.snapshot,
                          segments: {
                            ...r.snapshot.segments,
                            outer: [{ points: areas.get(r.index)!, closed: true }],
                          },
                        },
                      }))
                    : group,
                  {
                    anchors: plan.anchors,
                    signal: control.signal,
                    tolerance: PlatePrecision.target,
                    paperPreview: true,
                  },
                )
              ).graph
          if (!graph) throw Error("缺少可靠配准，请增加样板重叠或补充控制点。")
          const result = await PlateMosaic.render(group, graph, {
            retainPaperMask: true,
            maxSide: 1600,
            signal: control.signal,
            maskSheets: true,
          })
          if (control.signal.aborted || epoch !== token) {
            releaseCanvas(result.canvas)
            return
          }
          const c = result.paperCoverage!
          const message = !c.pixels
            ? "未定位到有效靶纸区域，请核对原片。"
            : c.missing
              ? `靶纸区仍缺 ${c.missing} 像素（约 ${(c.missingMm2 / 100).toFixed(1)} cm²）。请移开标靶，补拍标记区域。`
              : `靶纸区已由其他照片覆盖，请检查接缝和残影。`
          result.canvas.id = "paperPreviewCanvas"
          result.canvas.style.background = "repeating-conic-gradient(#bbb 0 25%,#eee 0 50%) 0 / 20px 20px"
          const summary = make("p", message)
          summary.id = "paperCoverage"
          summary.dataset.missing = String(c.missing)
          summary.dataset.filled = String(c.filled)
          summary.dataset.method = manual ? "manual" : region.checked ? "region" : "graph"
          if (region.checked) summary.textContent = "已使用框选区域内的纹理配准。" + message
          if (manual) summary.textContent = "已使用人工控制点。" + message
          if (graph.warnings.length) summary.textContent += " 配准有风险，请核对下方提示。"
          output.append(
            make("h3", "去标靶预览 · 不改图纸"),
            summary,
            result.canvas,
            make(
              "p",
              `其他照片补齐 ${c.filled}/${c.pixels} 个靶纸区像素，含保护边，不代表整板覆盖。请按实际尺寸复核。`,
              "hint",
            ),
          )
          if (c.missing && result.paperMask) {
            const { canvas, paperMask } = result,
              { width, height } = canvas
            const overlay = make("canvas")
            overlay.width = width
            overlay.height = height
            overlay.id = "paperGapMap"
            overlay.style.background = canvas.style.background
            const ctx = context(overlay),
              image = context(canvas).getImageData(0, 0, width, height),
              bins = new Uint32Array(9)
            for (let n = 0; n < paperMask.length; n++) {
              const k = 4 * n
              if (!paperMask[n] || image.data[k + 3]) continue
              const x = n % width,
                y = Math.floor(n / width)
              bins[Math.floor((y * 3) / height) * 3 + Math.floor((x * 3) / width)]++
              image.data[k] = 255
              image.data[k + 1] = (x + y) % 16 < 8 ? 70 : 180
              image.data[k + 2] = 20
              image.data[k + 3] = 255
            }
            ctx.putImageData(image, 0, 0)
            const pos = ["左上", "上方", "右上", "左侧", "中间", "右侧", "左下", "下方", "右下"][
              bins.indexOf(Math.max(...bins))
            ]
            const hint = `优先补拍画面${pos}的橙色条纹区。移开挡住该处的靶纸，保留与原图重叠的板面纹理。不要用只露出一部分的图案中心量尺寸。`
            overlay.setAttribute("aria-label", hint)
            const tip = make("p", hint, "hint")
            tip.id = "paperGapHint"
            const toggle = button("隐藏补拍标记", "paperGapToggle", () => {
              const show = overlay.hidden
              overlay.hidden = !show
              canvas.hidden = show
              toggle.textContent = show ? "隐藏补拍标记" : "显示补拍标记"
              toggle.setAttribute("aria-pressed", String(show))
            })
            toggle.setAttribute("aria-pressed", "true")
            toggle.setAttribute("aria-controls", overlay.id)
            canvas.hidden = true
            canvas.before(tip, toggle, overlay)
          }
          const connections = graph.seams.map((s) => ({
            from: s.source + 1,
            to: s.other + 1,
            method: s.method,
            count: s.count,
            maxMm: s.maxMm,
            rmsMm: s.rmsMm,
          }))
          const relay = group
            .filter(
              (r) =>
                r !== ref &&
                !graph.seams.some(
                  (s) =>
                    (s.source === ref.index && s.other === r.index) ||
                    (s.source === r.index && s.other === ref.index),
                ),
            )
            .map((r) => r.index + 1)
          const evidence = make("details")
          evidence.id = "paperLinks"
          evidence.append(make("summary", `查看照片连接（${connections.length} 条）`))
          for (const s of graph.seams) evidence.append(make("p", seamText(s), "hint"))
          output.append(evidence)
          if (relay.length) summary.textContent += ` 照片 #${relay.join("、#")} 经其他照片接力，请复核接缝。`
          const { canvas, bounds, mmPerPx } = result
          const { width, height } = canvas
          const approximate = group.some((r) => r.res.printScale?.approximate)
          const warnings = [...graph.warnings]
          if (approximate) warnings.push("纸距为估算值，请实测后重新标定，不能作为加工依据。")
          const advisory = !!c.missing || !c.pixels || warnings.length > 0
          const base = `样板-${ref.group}-去标靶${c.missing ? "-有缺口" : ""}${advisory ? "-待复核" : ""}`
          const scale = {
            version: 1,
            image: base + ".png",
            width,
            height,
            mmPerPx,
            bounds,
            referencePhoto: ref.index + 1,
            coordinateSystem:
              "主图毫米坐标，X 向右、Y 向下。像素列行从 0 起，中心为 minX+(列+0.5)×mmPerPx、minY+(行+0.5)×mmPerPx。",
            method: summary.dataset.method,
            approximate,
            paperCoverage: c,
            coverageNote: "仅统计估算靶纸遮罩并集（含保护边）；透明为无来源像素，不代表整板覆盖。",
            warnings,
            maxRegistrationMm: graph.maxMm,
            connections,
            relay,
            notice: message,
          }
          const exportClean = (zip: boolean) =>
            task(async () => {
              const current = () =>
                token === epoch &&
                output.contains(canvas) &&
                canvas.isConnected &&
                confirm.checked &&
                canvas.width === width &&
                canvas.height === height
              if (!current()) return
              const image = await png(canvas)
              if (!current()) return
              const blob = zip
                ? await PlateProject.zip([
                    { name: scale.image, data: image },
                    { name: "scale.json", data: JSON.stringify(scale, null, 2) },
                  ])
                : image
              if (current()) download(blob, base + (zip ? ".zip" : ".png"))
            })
          for (const warning of warnings) output.append(make("p", warning, "hint"))
          if (c.pixels)
            output.append(
              make(
                "p",
                `${width} × ${height} 像素 · ${mmPerPx.toFixed(5)} 毫米/像素。全图透明 ${c.transparent} 像素（含画幅边缘），不含 CAD 线条。`,
                "hint",
              ),
              button(c.missing ? "下载去标靶 PNG（有缺口）" : "下载去标靶 PNG", "paperPng", () =>
                exportClean(false),
              ),
              button("含比例说明 ZIP", "paperZip", () => exportClean(true)),
            )
          if (c.pixels && !c.missing)
            output.append(
              paperDrawing(
                result,
                approximate,
                group,
                graph.transforms,
                () => token === epoch && confirm.checked && output.contains(canvas) && canvas.isConnected,
              ),
            )
          else output.append(make("p", "请补齐靶纸缺口后再提取 CAD，避免将透明边界识别为板边。", "hint"))
          const hdGrid = PlateMosaic.outputGrid(group, graph, { maxSide: 4096 })
          const hd = button(`从原片导出高清 ZIP · ${hdGrid.width} × ${hdGrid.height}`, "paperHdZip", () =>
            task(async () => {
              const current = () =>
                token === epoch &&
                output.contains(canvas) &&
                canvas.isConnected &&
                confirm.checked &&
                canvas.width === width &&
                canvas.height === height
              if (!current()) return
              const controller = (analysis = new AbortController()),
                unlock = lockAnalysis(),
                { signal } = controller
              let high: HTMLCanvasElement | undefined
              cancel.textContent = "取消高清导出"
              try {
                info("正在从原片重新生成去标靶底图…")
                const full = await PlateMosaic.render(group, graph, {
                  maxSide: 4096,
                  maskSheets: true,
                  signal,
                })
                high = full.canvas
                signal.throwIfAborted()
                if (!current()) return
                const cover = full.paperCoverage!
                if (!cover.pixels) throw Error("高清图中未定位到靶纸，请核对原片。")
                const name = `样板-${ref.group}-去标靶-高清${cover.missing ? "-有缺口" : ""}${cover.missing || warnings.length ? "-待复核" : ""}`
                const meta = {
                  ...scale,
                  image: name + ".png",
                  width: high.width,
                  height: high.height,
                  mmPerPx: full.mmPerPx,
                  bounds: full.bounds,
                  paperCoverage: cover,
                  sourceRender: true,
                  notice: cover.missing
                    ? `靶纸区缺 ${cover.missing} 像素，请补拍透明区域。`
                    : "请核对接缝和实际尺寸。",
                }
                const image = await png(high)
                releaseCanvas(high)
                high = undefined
                signal.throwIfAborted()
                if (!current()) return
                const blob = await PlateProject.zip([
                  { name: meta.image, data: image },
                  { name: "scale.json", data: JSON.stringify(meta, null, 2) },
                ])
                signal.throwIfAborted()
                if (!current()) return
                download(blob, name + ".zip")
                info(
                  `已生成 ${meta.width} × ${meta.height}，${meta.mmPerPx.toFixed(5)} 毫米/像素。${meta.notice}`,
                  !!cover.missing || !!warnings.length,
                )
              } catch (e) {
                if (token !== epoch) return
                if (signal.aborted) info("已取消高清导出，原预览保留。", true)
                else throw e
              } finally {
                if (high) releaseCanvas(high)
                if (analysis === controller) analysis = null
                cancel.textContent = "停止分析"
                unlock()
              }
            }),
          )
          if (c.pixels && hdGrid.mmPerPx < mmPerPx) output.append(hd)
          const tiles = PlateMosaic.tileGrid(group, graph)
          if (c.pixels && tiles.mmPerPx < hdGrid.mmPerPx) {
            const tileBtn = button(
              `分块高清 ZIP · ${tiles.width} × ${tiles.height}（${tiles.count} 块）`,
              "paperTileZip",
              () =>
                task(async () => {
                  const controller = (analysis = new AbortController()),
                    { signal } = controller,
                    unlock = lockAnalysis()
                  const ensure = () => {
                    signal.throwIfAborted()
                    if (
                      token !== epoch ||
                      !confirm.checked ||
                      !output.contains(canvas) ||
                      !canvas.isConnected
                    )
                      throw new DOMException("预览已变化", "AbortError")
                  }
                  const entries: { name: string; data: Blob | string }[] = [],
                    parts: {
                      image: string
                      x: number
                      y: number
                      width: number
                      height: number
                      minX: number
                      minY: number
                    }[] = []
                  cancel.textContent = "取消分块导出"
                  try {
                    ensure()
                    info(`正在生成图块 1/${tiles.count}…`)
                    const full = await PlateMosaic.renderTiles(
                      group,
                      graph,
                      { signal, maskSheets: true },
                      async ({ x, y, canvas: tile }) => {
                        ensure()
                        const image = `tiles/r${String(y / tiles.size + 1).padStart(3, "0")}-c${String(x / tiles.size + 1).padStart(3, "0")}.png`
                        const data = await png(tile)
                        ensure()
                        parts.push({
                          image,
                          x,
                          y,
                          width: tile.width,
                          height: tile.height,
                          minX: tiles.bounds.minX + x * tiles.mmPerPx,
                          minY: tiles.bounds.minY + y * tiles.mmPerPx,
                        })
                        entries.push({ name: image, data })
                        info(`已生成图块 ${parts.length}/${tiles.count}`)
                      },
                    )
                    ensure()
                    const cover = full.paperCoverage!
                    if (!cover.pixels || parts.length !== tiles.count)
                      throw Error("靶纸区或图块不完整，请重新核对。")
                    const meta = {
                      ...scale,
                      image: undefined,
                      version: 2,
                      ...full.grid,
                      paperCoverage: cover,
                      sourceRender: true,
                      tileSize: tiles.size,
                      tiles: parts,
                      placement:
                        "按 x、y 像素偏移原尺寸放置，不缩放、不重叠。minX、minY 为该块左上边界毫米坐标。",
                      notice: cover.missing
                        ? `仍缺 ${cover.missing} 个靶纸区像素，请补拍。`
                        : "请核对接缝与实测尺寸。",
                    }
                    entries.push({ name: "scale.json", data: JSON.stringify(meta, null, 2) })
                    info("正在打包去标靶图块…")
                    const blob = await PlateProject.zip(entries)
                    ensure()
                    download(
                      blob,
                      `样板-${ref.group}-去标靶-分块${cover.missing ? "-有缺口" : ""}${cover.missing || warnings.length ? "-待复核" : ""}.zip`,
                    )
                    info(
                      `已生成 ${parts.length} 块，${tiles.mmPerPx.toFixed(5)} 毫米/像素。${meta.notice}`,
                      !!cover.missing || !!warnings.length,
                    )
                  } catch (e) {
                    if (token !== epoch) return
                    if (signal.aborted) info("已取消分块导出，原预览保留。", true)
                    else throw e
                  } finally {
                    entries.length = 0
                    if (analysis === controller) analysis = null
                    cancel.textContent = "停止分析"
                    unlock()
                  }
                }),
            )
            output.append(tileBtn)
          }
          info(message, advisory)
        } catch (e) {
          if (token !== epoch) return
          if (control.signal.aborted) info("已取消去标靶预览。", true)
          else {
            if (copyMode) help.open = true
            throw e
          }
        } finally {
          if (analysis === control) analysis = null
          unlock()
        }
      }),
    )
    const go = button("联合优化并拼接", "fusionRun", () => task(solve))
    panel.hidden = false
    panel.inert = false
    const evidence = make("div")
    evidence.id = "fusionEvidence"
    evidence.setAttribute("role", "status")
    for (const note of reviewEvidence(group, PlatePrecision.target)) evidence.append(make("p", note, "hint"))
    const numeric = addNumeric(),
      advanced = make("details")
    if (copyMode) {
      help.id = "copyAssist"
      help.append(
        make("summary", "匹配不准？框选纹理或手动补点"),
        make("p", "先试框选共同纹理；若仍失败，取消框选，再选三对分散的板面细节。", "hint"),
        source,
        regionBox,
        boards,
        note,
        numeric,
      )
      const undoRow = make("div", null, "fusion-bar")
      undoRow.append(controls.children[0], controls.children[1])
      help.append(undoRow)
      advanced.id = "copyAdvanced"
      advanced.append(
        make("summary", "精测工具 · 边缘分析、替边和图纸融合"),
        partsLabel,
        alignment,
        diagnostics,
        controls,
        replaced,
        ideas,
        go,
      )
      const actions = make("div", null, "fusion-bar")
      actions.id = "copyActions"
      actions.append(box, clean, cancel)
      help.open = Object.values(plan.anchors).some((points) => points.length > 0)
      panel.replaceChildren(header, evidence, actions, help, advanced, output)
    } else
      panel.replaceChildren(
        header,
        evidence,
        partsLabel,
        alignment,
        diagnostics,
        regionBox,
        boards,
        note,
        numeric,
        controls,
        replaced,
        ideas,
        box,
        go,
        clean,
        output,
      )
    mode()
    function installRight(selected: Photo, right: Raster) {
      if (lb) releaseViews(lb.figure)
      other = selected
      otherEdge.replaceChildren(...labelEdges(other).map(([k, v]) => new Option(v, String(k))))
      pair = plan.anchors[other.index] ??= []
      lb = pairView(
        right,
        `补拍 #${other.index + 1} · ${other.file.name}`,
        (p) => {
          pending = p
          reset()
          update()
        },
        (p) => pickArea(other, p),
      )
      boards.replaceChildren(la.figure, lb.figure)
      update()
    }
    let prepared = false,
      loading = false
    const needed = () => !copyMode || help.open || advanced.open
    const support = make("div")
    const retry = button("重试加载双图", "retryPair", () => {
      if (token !== epoch || active || review.busy()) return
      if (copyMode && !needed()) help.open = true
      void task(prepare)
    })
    let recovering = false
    retry.hidden = true
    header.append(retry)
    async function prepare() {
      if (prepared || loading || token !== epoch || !needed()) return
      loading = true
      retry.hidden = true
      const controller = (analysis = new AbortController()),
        unlock = lockAnalysis()
      const close = el("fusionClose") as HTMLButtonElement
      close.disabled = false
      boards.textContent = "正在准备两张摊平预览…"
      let left: Raster | undefined, right: Raster | undefined
      try {
        const selected = group.find((r) => r.index === Number(source.value))
        if (!selected) throw Error("找不到补拍照片")
        left = await view(ref, controller.signal)
        if (token !== epoch || !needed()) return
        right = await view(selected, controller.signal)
        if (token !== epoch || !needed()) return
        controller.signal.throwIfAborted()
        la = pairView(
          left,
          `主图 #${ref.index + 1} · ${ref.file.name}`,
          (p) => {
            if (!pending) {
              info("先在右侧补拍图选点。", true)
              return
            }
            pair.push([pending, p])
            pending = null
            changeAlignment()
            update()
          },
          (p) => pickArea(ref, p),
        )

        installRight(selected, right)
        prepared = true
        if (recovering) info((copyMode ? "高清复制" : "精确测量") + "：双图已重新加载，可以继续操作。")
        left = right = undefined
        support.inert = false
        controls.inert = false
      } catch (e) {
        if (token !== epoch) return
        if (controller.signal.aborted && controller.signal.reason === "collapsed") return
        if (copyMode) help.open = advanced.open = false
        recovering = true
        retry.hidden = false
        info(
          controller.signal.aborted
            ? "已取消辅助预览。"
            : `双图加载失败：${errorText(e)}。可重试加载，不必重新导入照片。`,
          true,
        )
      } finally {
        if (left) releaseCanvas(left.canvas)
        if (right) releaseCanvas(right.canvas)
        if (!prepared) boards.replaceChildren()
        if (analysis === controller) analysis = null
        unlock()
        loading = false
      }
    }
    if (copyMode) {
      support.append(...Array.from(help.children).slice(1))
      help.append(support)
      support.inert = controls.inert = true
      const toggle = () => {
        if (token !== epoch || prepared) return
        if (!needed()) {
          if (loading) analysis?.abort("collapsed")
          return
        }
        if (!loading && !active && !review.busy()) void task(prepare)
      }
      help.ontoggle = advanced.ontoggle = toggle
      panel.addEventListener("plate-idle", toggle, { signal: panelEvents.signal })
    }
    if (needed()) await prepare()
    if (token !== epoch || !retry.hidden) return
    info(
      copyMode
        ? "高清复制：确认是同一样板后点「去标靶预览」。标靶移动过也可以，先试自动匹配。"
        : "精确测量：固定靶未移动时，核对同一样板后点「联合优化并拼接」。原始编辑不会被覆盖。",
    )
    if (copyMode) {
      clean.scrollIntoView({ block: "center" })
      confirm.focus({ preventScroll: true })
    }
  }
  function bareEditor(verify: StudioOptions["verifyBare"]) {
    const ref = all().find((r) => r.file === wb.sourceFile)
    if (!ref?.H || !ref.snapshot || !ref.sheets?.length || !ref.res.ok)
      throw Error("请先打开有标靶、已定标的主图。")
    invalidate()
    const token = epoch,
      file = ref.file,
      valid = () => epoch === token && file === wb.sourceFile
    const picker = make("input")
    picker.type = "file"
    picker.accept = "image/jpeg,image/png,image/webp"
    picker.id = "bareInput"
    picker.setAttribute("aria-label", "选择已移除标靶的照片")
    const out = make("div"),
      stop = button("取消补拍处理", "bareStop", () => analysis?.abort())
    stop.hidden = true
    panel.hidden = false
    panel.inert = false
    panel.replaceChildren(
      make("h3", "固定机位无靶补拍 · 实验"),
      make(
        "p",
        "固定手机和样板，只移走所有标靶，使用相同镜头和分辨率补拍。补图只填靶纸缺口，不改变测量、CAD 或项目。",
      ),
      picker,
      stop,
      button("关闭", "bareClose", invalidate),
      out,
    )
    picker.onchange = () => {
      const donor = picker.files?.[0]
      picker.value = ""
      if (!donor || !valid()) return
      task(async () => {
        releaseViews(out)
        out.replaceChildren()
        const controller = (analysis = new AbortController()),
          { signal } = controller
        picker.disabled = true
        stop.hidden = false
        const raster = async (source: File, maskSheets = false, maxSide = 1600, job = signal) =>
          PlateMosaic.render(
            [{ ...ref, file: source, primary: true, excluded: false }],
            {},
            { signal: job, maxSide, maskSheets, retainPaperMask: maskSheets },
          )
        const describe = async (source: File) => {
          const m = await raster(source)
          try {
            return await describeAsync(
              m,
              {
                index: ref.index,
                sheets: ref.sheets,
                snapshot: {
                  auto: { outer: ref.snapshot.auto.outer },
                  segments: { outer: ref.snapshot.segments.outer },
                },
              },
              signal,
            )
          } finally {
            releaseCanvas(m.canvas)
          }
        }
        const compose = async (maxSide: number, job: AbortSignal) => {
          const base = await raster(file, true, maxSide, job)
          let keep = false
          try {
            const fill = await raster(donor, false, maxSide, job)
            try {
              const { width, height } = base.canvas,
                ctx = context(base.canvas),
                orig = ctx.getImageData(0, 0, width, height),
                other = context(fill.canvas).getImageData(0, 0, width, height),
                mask = base.paperMask!
              // 沿纸边向外取可见样本，按局部分区检查，避免大面积静止背景稀释局部变动。
              const radius = Math.max(5, Math.min(48, Math.ceil(8 / base.mmPerPx))),
                bins = new Map<number, [number, number]>()
              let filled = 0,
                visible = 0
              for (let y = 0; y < height; y++)
                for (let x = 0; x < width; x++) {
                  const j = y * width + x,
                    i = j * 4
                  if (mask[j]) {
                    if (!orig.data[i + 3] && other.data[i + 3]) {
                      orig.data.set(other.data.subarray(i, i + 4), i)
                      filled++
                    }
                    continue
                  }
                  if (!orig.data[i + 3] || !other.data[i + 3]) continue
                  if (!(
                    (x >= radius && mask[j - radius]) ||
                    (x + radius < width && mask[j + radius]) ||
                    (y >= radius && mask[j - radius * width]) ||
                    (y + radius < height && mask[j + radius * width])
                  ))
                    continue
                  const key = Math.floor(y / (radius * 3)) * width + Math.floor(x / (radius * 3))
                  let bin = bins.get(key)
                  if (!bin) {
                    bin = [0, 0]
                    bins.set(key, bin)
                  }
                  bin[0]++
                  visible++
                  if (
                    Math.abs(orig.data[i] - other.data[i]) +
                      Math.abs(orig.data[i + 1] - other.data[i + 1]) +
                      Math.abs(orig.data[i + 2] - other.data[i + 2]) >
                    144
                  )
                    bin[1]++
                }
              if (!filled || filled !== base.paperCoverage?.missing)
                throw Error("补图未完整覆盖靶纸区域，请核对原片。")
              if (visible < 64 || [...bins.values()].some(([n, k]) => n >= 64 && k > n * 0.35))
                throw Error("靶纸周围可见内容不足或局部变化明显，请保持样板和光线稳定后重拍。")
              job.throwIfAborted()
              ctx.putImageData(orig, 0, 0)
              keep = true
              return {
                canvas: base.canvas,
                bounds: base.bounds,
                mmPerPx: base.mmPerPx,
                filled,
                visible,
                mask,
              }
            } finally {
              releaseCanvas(fill.canvas)
            }
          } finally {
            if (!keep) releaseCanvas(base.canvas)
          }
        }
        let preview: HTMLCanvasElement | undefined
        try {
          info("正在检查残留标靶和板面位置…")
          await verify(donor, ref.imgW, ref.imgH)
          signal.throwIfAborted()
          if (!valid()) return
          const a = await describe(file)
          if (!a.maskedBoard) throw Error("主图缺少闭合外框，请先核对并画出样板外框。")
          const b = await describe(donor),
            match = await matchAsync(a, b, Math.min(1, PlatePrecision.target), signal)
          if (!match.ok) throw Error(`板面纹理无法核对：${match.reason}。请保持机位不变，增加可辨识纹理。`)
          if (
            match.pairs.length < 12 ||
            match.pairs.some(
              ([p, q]) =>
                Math.hypot(p[0] - q[0], p[1] - q[1]) > Math.min(PlatePrecision.target, 1.5 * a.mmPerPx),
            )
          )
            throw Error("固定机位核验未通过，样板或镜头可能移动，请重新补拍。")
          const xs = match.pairs.map(([p]) => p[0]),
            ys = match.pairs.map(([p]) => p[1])
          if ([xs, ys].some((v) => Math.max(...v) - Math.min(...v) < 64 * a.mmPerPx))
            throw Error("板面匹配集中在局部，请增加分散的可辨识纹理。")
          const base = await compose(1600, signal),
            { filled } = base
          preview = base.canvas
          signal.throwIfAborted()
          if (!valid()) return
          const ready = preview
          ready.id = "bareCanvas"
          const current = () => valid() && out.contains(ready) && ready.isConnected
          out.append(
            ready,
            make(
              "p",
              `固定机位核对 ${match.pairs.length} 对，补齐 ${filled} 像素。请检查残影；仅用主图尺度，不作计量验收。`,
            ),
            button("下载补拍预览 PNG", "barePng", () =>
              task(async () => {
                const image = await png(ready)
                if (current()) download(image, "固定机位-去靶预览.png")
              }),
            ),
          )
          // 补图不进入项目列表。两个证据视角共享主图投影，按实际合成遮罩决定取样来源。
          const evidence = [
            { ...ref, index: 0, primary: true, excluded: false },
            { ...ref, index: 1, primary: false, excluded: false, file: donor, sheets: [] },
          ]
          out.append(
            paperDrawing(
              base,
              !!ref.res.printScale?.approximate,
              evidence,
              { 1: { cos: 1, sin: 0, tx: 0, ty: 0 } },
              current,
              {
                donor: 1,
                mask: base.mask,
                grid: {
                  bounds: base.bounds,
                  mmPerPx: base.mmPerPx,
                  width: ready.width,
                  height: ready.height,
                },
              },
            ),
          )
          const grid = PlateMosaic.outputGrid(
            [{ ...ref, primary: true, excluded: false }],
            {},
            { maxSide: 4096 },
          )
          if (grid.mmPerPx < base.mmPerPx)
            out.append(
              button(`补拍高清 ZIP · ${grid.width} × ${grid.height}`, "bareHd", () =>
                task(async () => {
                  if (!current()) return
                  const hd = (analysis = new AbortController())
                  let high: HTMLCanvasElement | undefined
                  picker.disabled = true
                  stop.hidden = false
                  stop.textContent = "取消高清导出"
                  try {
                    info("正在从两张原片重算补拍高清底图…")
                    const full = await compose(4096, hd.signal)
                    high = full.canvas
                    hd.signal.throwIfAborted()
                    if (!current()) return
                    const meta = {
                      version: 1,
                      method: "fixed-camera",
                      sourceRender: true,
                      image: "bare.png",
                      width: high.width,
                      height: high.height,
                      bounds: full.bounds,
                      mmPerPx: full.mmPerPx,
                      filled: full.filled,
                      checkedBorderPixels: full.visible,
                      matchedPairs: match.pairs.length,
                      approximate: !!ref.res.printScale?.approximate,
                      notice:
                        "仅沿用带靶主图的毫米坐标，左上边界为 minX/minY，X 向右、Y 向下。请检查纸边残影和实物尺寸。",
                    }
                    const image = await png(high)
                    releaseCanvas(high)
                    high = undefined
                    hd.signal.throwIfAborted()
                    if (!current()) return
                    const blob = await PlateProject.zip([
                      { name: meta.image, data: image },
                      { name: "scale.json", data: JSON.stringify(meta, null, 2) },
                    ])
                    hd.signal.throwIfAborted()
                    if (current()) {
                      download(blob, "固定机位-补拍高清.zip")
                      info(
                        `已生成 ${meta.width} × ${meta.height}，${meta.mmPerPx.toFixed(5)} 毫米/像素，请检查接缝。`,
                      )
                    }
                  } catch (e) {
                    if (!current()) return
                    if (hd.signal.aborted) info("已取消高清导出，保留补拍预览。", true)
                    else throw e
                  } finally {
                    if (high) releaseCanvas(high)
                    if (analysis === hd) analysis = null
                    picker.disabled = false
                    stop.hidden = true
                    stop.textContent = "取消补拍处理"
                  }
                }),
              ),
            )
          preview = undefined
          info("已补齐靶纸区，请检查接缝。")
        } catch (e) {
          if (!valid()) return
          if (signal.aborted) info("已取消补拍处理。", true)
          else throw e
        } finally {
          if (preview) releaseCanvas(preview)
          if (analysis === controller) analysis = null
          stop.hidden = true
          picker.disabled = false
        }
      })
    }
  }
  function init(args: StudioOptions) {
    ;({ wb, review, el } = args)
    panel = el("fusionPanel")
    status = make("alert", null, "feedback")
    status.id = "projectStatus"
    status.setAttribute("role", "status")
    el("projectTools").after(status)
    const picker = document.createElement("input")
    picker.type = "file"
    picker.accept = ".plate"
    picker.hidden = true
    picker.id = "projectInput"
    document.body.append(picker)
    picker.onchange = () => {
      const file = picker.files?.[0]
      picker.value = ""
      if (file) task(() => open(file))
    }
    for (const id of ["projectOpen", "projectOpenStart"]) el(id).onclick = () => picker.click()
    el("toleranceMm").addEventListener("plate-target-chosen", () => pendingSettings?.edited.add("target"))
    for (const key of Object.keys(switches) as (keyof Settings)[])
      el(switches[key]).addEventListener("click", (e) => {
        if (e.isTrusted) pendingSettings?.edited.add(key)
      })
    el("batchReview").addEventListener("plate-selected", (event) => {
      const index = (event as CustomEvent<number>).detail
      if (pendingSettings) pendingSettings.index = index
    })
    el("batchReview").addEventListener("plate-retried", (event) => {
      const members = (event as CustomEvent<Photo[]>).detail
      if (!members.length || !members.every((r) => r.res?.ok)) return
      const id = members[0].group
      const head = members.find((r) => {
        const prior = pendingPrimary.get(r.index)
        return prior?.group === id && prior.primary
      })
      if (!head) return
      for (const r of members) r.primary = r === head
      const stored = deferred.get(id)
      discardGroup(id)
      if (stored && stored.key === keyOf(members)) plans.set(id, stored)
    })
    el("projectSave").onclick = () => task(save)
    el("projectSave").title = "包含原始照片，请妥善保存"
    el("fusionOpen").onclick = () => task(editor)
    el("copyOpen").onclick = () => task(() => editor(true))
    el("bareOpen").onclick = () => task(async () => bareEditor(args.verifyBare))
    el("batchExport").onclick = () => task(batch)
    el("batchReview").addEventListener("plate-revised", (e) => {
      discardGroup((e as CustomEvent<number>).detail)
      invalidate()
    })
    el("batchReview").addEventListener("plate-reset", () => {
      history = undefined
      deferred.clear()
      pendingPrimary.clear()
      pendingSettings = undefined
      plans.clear()
      PlateAlign.clearCache()
      invalidate()
    })
    el("batchReview").addEventListener("plate-close", (event) => {
      const { detail } = event as CustomEvent<CloseInfo>
      invalidate()
      const index = new Map(detail.indices.map((old, i) => [old, i]))
      for (const id of detail.removed) discardGroup(id)
      if (pendingSettings) pendingSettings.index = index.get(pendingSettings.index) ?? 0
      pendingPrimary = new Map(
        detail.indices.flatMap((old, i) =>
          pendingPrimary.has(old) ? [[i, pendingPrimary.get(old)!] as const] : [],
        ),
      )
      for (const store of [plans, deferred])
        for (const [id, p] of store) {
          try {
            const key: [number, boolean, string][] = JSON.parse(p.key)
            if (key.some(([i]) => !index.has(i))) throw Error()
            p.key = JSON.stringify(key.map(([i, ...rest]) => [index.get(i), ...rest]))
            p.anchors = Object.fromEntries(
              Object.entries(p.anchors)
                .filter(([k]) => index.has(+k))
                .map(([k, v]) => [index.get(+k), v]),
            )
            p.replacements = p.replacements
              .filter((t) => index.has(t.source))
              .map((t) => ({ ...t, source: index.get(t.source)! }))
            p.confirmed = false
          } catch {
            store.delete(id)
          }
        }
    })
    el("batchReview").addEventListener("plate-regroup", (event) => {
      const ids = (event as CustomEvent<number[]>).detail
      for (const id of ids) discardGroup(id)
      invalidate()
    })
  }
  // 只读检查，不能调用会收段、覆盖行快照的 projectRows()。
  function projectionConflict() {
    if (active || review.busy()) return "请等待批次或项目操作完成。"
    if (pendingSettings) return "项目恢复尚未完成，请重新打开原项目。"
    const group = review.activeGroup()
    if (group == null) return review.hasRows() ? "请先打开已完成识别的照片。" : null
    if (deferred.has(group)) return "本组还有待恢复的融合方案。"
    const plan = plans.get(group)
    if (
      plan &&
      (plan.confirmed ||
        plan.parts ||
        plan.natural ||
        plan.replacements.length ||
        Object.values(plan.anchors).some((p) => p.length))
    )
      return "本组已有融合关系，不能直接沿用原控制点或替边。"
    return null
  }
  return { init, invalidate, projectionConflict, busy: () => active }
})()
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateStudio })
