import { bindOutline, type RowState } from "./outline.ts"
import { initCameraPanel, selectedCamera } from "./camera-panel.ts"
import { applyCamera, type CameraProfile, type Frame } from "./camera.ts"
import { outerModel } from "./outer-model.ts"
import { bindDimensions } from "./dimension-panel.ts"
import { changeLength, listLines, type Shape } from "./dimension-edit.ts"
import { beginPhase, endPhase } from "./timing.ts"
import { extractTemplate, cancelTemplate, templateStats, type Packet } from "./template-tasks.ts"
import { initScan, scanFrame, scanStats, templateModule } from "./scan.ts"
;(function () {
  "use strict"
  type Pt = [number, number]
  type Edge = [Pt, Pt]
  type Group = "inner" | "outer"
  type Layer = Group | "autoOuter" | "autoInner"
  type Segment = { points: Pt[]; closed: boolean }
  type SegmentSet = Record<Group, Segment[]>
  type Automatic = Record<Group, Edge[]> & { audit?: Audit; sizeMm: Pt | null; modified?: boolean }
  type Stroke = {
    kind: Group
    auto: boolean
    list: Edge[] | Segment[]
    index: number
    layer: Layer
    pts: Pt[]
    n: number
    closed: boolean
  }
  type Hit = { path: Stroke; i: number; edge: Edge; vertex?: Pt; point?: Pt }
  type DragEdit = { kind: "edit"; hit: Hit; vertex: Pt; cur?: Pt }
  type Drag = DragEdit | { kind: "crop"; start: Pt; cur: Pt } | { kind: "pan"; px: Pt; center: Pt }
  type Area = { x: number; y: number; w: number; h: number }
  type Bounds = { minX: number; minY: number; maxX: number; maxY: number }
  type Camera = { fx: number; fy: number; cx: number; cy: number }
  type Lens = { k1?: number; k2?: number; p1?: number; p2?: number }
  type Warp = import("./uncertainty.ts").Solution & {
    plane_to_image: number[][]
    rms_px: number
    reference_code: string
    mode: string
  }
  type Paper = {
    format: "A3" | "A4"
    a3_rms_px: number
    a4_rms_px: number
    sheets_used: number
    markers_used: number
    ambiguous: boolean
  }
  type Analysis = {
    ok: boolean
    paper: Paper
    marker_count: number
    layout?: { layout_id: string; expected_markers: number }
    layout_error?: string
    multitarget_error?: string
    multitarget: Warp
    selfcal_status?: string
    min_sheets?: number
    correction?: Pt
    markers: Frame["markers"]
    cameraProfile?: CameraProfile
    cameraFit?: { H: number[][]; rms: number }
    selfcal_error?: string
    selfcal?: {
      model: string
      solution: Warp
      camera: Camera
      coefficients: Lens
      rms_px: number
      rms_raw_px?: number
      noise_floor_px: number
      mismatch_suspected?: boolean
      mismatch_reasons?: string[]
      residual_warning?: boolean
    }
    accuracy?: {
      single_sheet: boolean
      suggest_multi_target?: boolean
      tight_margin?: boolean
      print_warning?: string
    }
    mismatch_assessment?: { block_mm_output: boolean; reason?: string }
    printScale?: import("./uncertainty.ts").Scale
    error?: { message: string }
  }
  type Engine = {
    analyze_rgba: (rgba: Uint8ClampedArray, w: number, h: number, f: number | null) => string
    analyze_gray: Function
    version: string
  }
  type BitmapSource = (ImageBitmap | HTMLImageElement) & {
    naturalWidth?: number
    naturalHeight?: number
    close?: () => void
  }
  type Result = {
    cached?: boolean
    packet?: Packet
    result: Analysis
    elapsedMs: number
    bitmap: BitmapSource
    width: number
    height: number
  }
  type CoordVersion = import("./batch-review.ts").CoordVersion
  type CoordState = {
    H: number[][] | null
    sheets: Pt[][]
    viewCenter: Pt
    hull: Pt[]
    imageHull: Pt[] | null
    coordVersion: CoordVersion | null
  }
  type Snapshot = {
    segments: SegmentSet
    auto: Automatic
    crop: [number, number, number, number] | null
    theta: number
    active: Pt[]
    activeLayer: Group
    coord?: CoordState | null
  }
  type Thickness =
    | { ok: true; value: number; level: string; text: string; heightErrMm: number; error?: string }
    | { ok: false; error: string; level?: undefined; value?: undefined }
  type Measure = {
    level: "none" | "medium" | "high" | "unknown"
    short: string
    text: string
    detail: string
    reasons: string[]
    over: boolean
    near: boolean
    caution: boolean
    estimate: number | null
    reference: number | null
  }
  type Summary = {
    res: Analysis
    rows: string[][]
    paper: ReturnType<typeof describePaper>
    measure: Measure
  }
  type Workbench = Snapshot & {
    ready: boolean
    gl: WebGL2RenderingContext | null
    prog: WebGLProgram | null
    tex: WebGLTexture | null
    buf: WebGLBuffer | null
    uni: Record<string, WebGLUniformLocation | null>
    glCanvas: HTMLCanvasElement | null
    overlay: HTMLCanvasElement | null
    ctx: CanvasRenderingContext2D | null
    dpr: number
    cssW: number
    cssH: number
    res: Analysis | null
    bitmap: BitmapSource | null
    imgW: number
    imgH: number
    fileName: string
    H: number[][] | null
    coordVersion: CoordVersion | null
    dist: Lens | null
    cam: Camera | null
    sheets: Pt[][]
    hull: Pt[]
    viewCenter: Pt
    scale: number
    cropOnly: boolean
    tool: string
    grid: boolean
    snap: boolean
    endpointSnap: boolean
    ortho: boolean
    autoClose: boolean
    loupePos: string
    loupeZoom: number
    loupeZoomOpts: number[]
    selection: Hit | null
    preview: Edge | null
    compare: boolean
    exporting: boolean
    sourceCanvas: HTMLCanvasElement | null
    sourceFile: File | null
    mousePx: Pt | null
    mousePlane: Pt | null
    mouseInside: boolean
    drag: Drag | null
    spaceDown: boolean
    layers: Record<Layer, boolean>
    showLengths: boolean
    history: Snapshot[]
    future: Snapshot[]
    hoverTimer?: ReturnType<typeof setTimeout>
    linePreview?: { edges: Edge[]; intersection?: Pt } | null
    lastSummary?: Summary | null
    lastSummaryArgs?: { res: Analysis; elapsed: number; selected: string; thickness: Thickness } | null
    showRisk?: boolean
    lastSnapKind?: string
    imageHull?: Pt[] | null
    imagePlaneBounds?: Bounds | null
    nominalView?: object | null
  }

  var FORMATS = globalThis.PlateTargets.formats
  var STORAGE_KEY = "plate.target-paper-v2"
  let wasmPromise: Promise<Engine> | null = null

  function fmtNum(v: unknown, digits?: number) {
    return typeof v === "number" && isFinite(v) ? v.toFixed(digits === undefined ? 3 : digits) : "—"
  }
  function validateThickness(raw: unknown): Thickness {
    var s = String(raw == null ? "" : raw).trim()
    if (s === "") return { ok: false, error: "请填写标靶厚度（0 < 厚度 < 1 mm）。" }
    var t = Number(s)
    if (!isFinite(t) || t <= 0 || t >= 1) return { ok: false, error: "厚度必须是大于 0 且小于 1 mm 的数字。" }
    var level = t <= 0.2 ? "ok" : t <= 0.44 ? "warn" : "over"
    var heightErr = 1.13 * t
    var text
    if (level === "ok") text = "符合推荐 ≤0.20 mm：整纸垫高误差约 " + heightErr.toFixed(2) + " mm。"
    else if (level === "warn")
      text = "高于推荐 0.20 mm：整纸垫高误差约 " + heightErr.toFixed(2) + " mm，纸翘余量下降，建议减薄。"
    else
      text =
        "超过 B3 硬上限 0.44 mm：整纸垫高误差约 " +
        heightErr.toFixed(2) +
        " mm，最坏线性叠加将超 2 mm 总预算，强烈建议改用薄纸/薄胶。"
    return { ok: true, value: t, level: level, heightErrMm: heightErr, text: text }
  }
  function validateFocal(
    raw: unknown,
  ): { ok: true; value: number | null } | { ok: false; error: string; value?: undefined } {
    var s = String(raw == null ? "" : raw).trim()
    if (s === "") return { ok: true, value: null }
    var f = Number(s)
    if (!isFinite(f) || f < 100 || f > 20000)
      return { ok: false, error: "焦距 f_px 须在 100–20000 之间，或留空。" }
    return { ok: true, value: f }
  }
  function describePaper(rep: Paper | null, selected?: string | null) {
    if (!rep) return { text: "未识别", level: "warn" }
    var fmt = rep.format || "?"
    var a3 = rep.a3_rms_px == null ? "—" : fmtNum(rep.a3_rms_px, 3) + " px"
    var a4 = rep.a4_rms_px == null ? "—" : fmtNum(rep.a4_rms_px, 3) + " px"
    var msg =
      "自动识别为 " +
      fmt +
      "（A3 拟合 " +
      a3 +
      " / A4 拟合 " +
      a4 +
      "，参与 " +
      rep.sheets_used +
      " 纸 " +
      rep.markers_used +
      " 角标）"
    var level = "ok"
    if (rep.ambiguous) {
      msg += "；证据不足或两版式接近，视为不确定（默认 A3）"
      level = "warn"
    }
    if (selected && fmt !== selected) {
      msg += "；与当前下载选择 " + selected + " 不一致，请核对打印规格"
      level = "warn"
    }
    return { text: msg, level: level, format: fmt, ambiguous: !!rep.ambiguous }
  }
  function formatResultSummary(res: Analysis, elapsedMs: number, selected: string, thickness: Thickness) {
    var paper = describePaper(res.paper, res.printScale?.approximate ? null : selected)
    if (res.printScale) paper.text += " · " + res.printScale.note
    var rows = [
      ["标靶规格", paper.text, paper.level === "ok" ? "" : "warn"],
      ["布靶布局", (res.layout && res.layout.layout_id) || "未识别", res.layout_error ? "err" : ""],
      [
        "检出角标",
        res.marker_count + " / " + ((res.layout && res.layout.expected_markers) || "—"),
        res.marker_count === (res.layout && res.layout.expected_markers) ? "" : "warn",
      ],
      [
        "联合求解像素 RMS",
        res.multitarget ? fmtNum(res.multitarget.rms_px, 3) + " px" : "—",
        res.multitarget ? "" : "err",
      ],
      [
        "参考纸 / 模式",
        res.multitarget ? res.multitarget.reference_code + " / " + res.multitarget.mode : "—",
        "",
      ],
      ["分析耗时", fmtNum(elapsedMs, 0) + " ms", ""],
      [
        "标靶厚度",
        thickness && thickness.ok
          ? thickness.value.toFixed(2) +
            " mm（垫高误差 ≈" +
            thickness.heightErrMm.toFixed(2) +
            " mm，" +
            thickness.level +
            "）"
          : "未填写",
        thickness && thickness.level === "over" ? "err" : "",
      ],
      ["畸变自标定", "未执行（未提供 f_px）", ""],
    ]
    if (res.selfcal) {
      var sc = res.selfcal
      var scTag = sc.mismatch_suspected
        ? " · 精度风险"
        : sc.residual_warning
          ? " · 噪声受限（建议复核）"
          : " · 通过"
      rows[7] = [
        "畸变自标定",
        sc.model +
          " · k1=" +
          fmtNum(sc.coefficients.k1, 5) +
          " · rms " +
          (sc.rms_raw_px == null ? "—" : fmtNum(sc.rms_raw_px, 3)) +
          "→" +
          fmtNum(sc.rms_px, 3) +
          " px（噪声下限 " +
          fmtNum(sc.noise_floor_px, 3) +
          " px）" +
          scTag,
        sc.mismatch_suspected || sc.residual_warning ? "warn" : "ok",
      ]
    } else if (res.cameraFit) {
      rows[7] = [
        "镜头校正",
        `已应用预标定配置 · 单靶重投影 RMS ${res.cameraFit.rms.toFixed(3)} px`,
        res.cameraFit.rms > 0.25 ? "warn" : "",
      ]
    } else if (res.selfcal_error) {
      rows[7] = ["畸变自标定", "未执行：" + res.selfcal_error, "warn"]
    }
    if (
      !res.cameraFit &&
      !res.selfcal &&
      !res.selfcal_error &&
      res.multitarget?.sheets.length < (res.min_sheets ?? 4)
    )
      rows[7] = [
        "镜头校正",
        `${res.multitarget.sheets.length === 1 ? "单靶" : "多靶"}透视标定完成；未校正镜头。畸变自标定需 ${res.min_sheets ?? 4} 张纸，或为单靶选择预标定配置。`,
        "info",
      ]
    const measure: Measure = window.PlatePrecision.assess(res, window.PlatePrecision.closed(wb), wb)
    rows.push(["用户精度目标", measure.text, measure.over ? "err" : ""])
    rows.push([
      "估值口径",
      measure.detail || "单靶模型来自合成标定，不含轮廓拟合、纸张变形和拼接误差；不是实际尺寸的保证区间。",
      "",
    ])
    if (wb.auto && (wb.auto.outer.length || wb.auto.inner.length)) {
      rows.push([
        "模板尺寸（自动）",
        wb.auto.sizeMm
          ? wb.auto.sizeMm[0].toFixed(1) +
            " × " +
            wb.auto.sizeMm[1].toFixed(1) +
            " mm（外框 " +
            wb.auto.outer.length +
            " 边）"
          : "外框已修改，请核对尺寸",
        wb.auto.sizeMm ? "ok" : "warn",
      ])
      rows.push(["模板内线（自动）", wb.auto.inner.length + " 条（参考纸局部 mm）", ""])
    }
    if (precisionRiskLevel(res) === "high") {
      var scR = res.selfcal
      var extra =
        scR && scR.rms_raw_px != null
          ? "（自标定已把残差从 " +
            fmtNum(scR.rms_raw_px, 3) +
            " px 降至 " +
            fmtNum(scR.rms_px, 3) +
            " px，仍高于噪声下限）"
          : ""
      rows.push(["当前精度风险", "高 · 当前条件下精度损失可能较大，mm 结果仅作参考" + extra, "warn"])
    }
    return { rows: rows, paper: paper, res: res, measure: measure }
  }

  const engineRevision = encodeURIComponent(
    document.querySelector<HTMLScriptElement>("script[data-engine]")?.dataset.engine ?? "dev",
  )
  var engineSource = ""
  function decodeWasm(text: string) {
    var raw = atob(text.trim()),
      bytes = new Uint8Array(raw.length)
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return bytes
  }
  function loadDataScript() {
    return new Promise<string>(function (resolve, reject) {
      var tag = document.createElement("script")
      tag.src = `assets/plate_wasm_data.js?v=${engineRevision}`
      tag.onerror = function () {
        tag.remove()
        reject(new Error("无法读取离线资源，请检查文件或手动选择 WASM。"))
      }
      tag.onload = function () {
        tag.remove()
        var data = window.PlateWasmBase64
        delete window.PlateWasmBase64
        if (typeof data === "string") resolve(data)
        else reject(new Error("离线资源格式错误"))
      }
      document.head.appendChild(tag)
    })
  }
  async function initEngine(init: typeof wasm_bindgen, file?: File) {
    var payload = document.getElementById("plate-wasm-bytes")
    if (file) {
      if (file.size > 32 * 1024 * 1024) throw new Error("WASM 超过 32 MB")
      await initScan(init, await file.arrayBuffer())
      return "manual"
    }
    if (payload) {
      await initScan(init, decodeWasm(payload.textContent))
      return "embedded"
    }
    var http = /^https?:/.test(location.protocol)
    if (http) {
      try {
        var url = new URL(`assets/plate_wasm_bg.wasm?v=${engineRevision}`, document.baseURI)
        var response = await fetch(
          url,
          typeof AbortSignal.timeout === "function" ? { signal: AbortSignal.timeout(12000) } : {},
        )
        if (!response.ok) throw new Error("HTTP " + response.status)
        await initScan(init, await response.arrayBuffer())
        return "binary"
      } catch (e) {
        console.warn("WASM 请求失败，改用独立脚本资源", e)
      }
    }
    await initScan(init, decodeWasm(await loadDataScript()))
    return http ? "fallback" : "script"
  }
  function ensureWasm(file?: File) {
    if (wasmPromise) return wasmPromise
    wasmPromise = (async function () {
      // 只从 window 命名空间读取，避免顶层 let 在隔离脚本环境不共享导致 "wasm_bindgen is not defined"
      var init = window.wasm_bindgen
      if (typeof init !== "function") {
        throw new Error("识别引擎脚本缺失，请打开 plate.html，或检查 assets/plate_wasm.js。")
      }
      engineSource = await initEngine(init, file)
      return {
        analyze_rgba: init.analyze_rgba,
        analyze_gray: init.analyze_gray,
        version: init.plate_wasm_version(),
      }
    })().catch(function (e) {
      wasmPromise = null
      throw e
    })
    return wasmPromise
  }
  function setPill(node: HTMLElement, tone: string) {
    if (node.classList.contains(tone) && node.classList.contains("pill")) return
    node.classList.remove("ok", "info", "err", "warn")
    node.classList.add("pill", tone)
  }
  function renderWasmReady(version: string) {
    var pill = el("wasmPill")
    setPill(pill, "ok")
    pill.dataset.source = engineSource
    pill.title =
      {
        binary: "独立 WASM",
        script: "本地脚本资源",
        fallback: "网络加载失败，已切换到脚本资源",
        manual: "手动选择",
        embedded: "单文件离线版",
      }[engineSource] || ""
    pill.textContent = "就绪 v" + version
    pill.title += " · WASM v" + version
  }
  function renderWasmLoading() {
    var pill = el("wasmPill")
    setPill(pill, "info")
    pill.textContent = "WASM：加载中…"
  }
  function renderWasmFailed(err: unknown) {
    var pill = el("wasmPill")
    setPill(pill, "err")
    pill.textContent = ""
    var span = document.createElement("span")
    span.textContent = "WASM：未加载"
    var btn = window.PlateUI.create("ghost")
    btn.type = "button"
    btn.classList.add("retry-btn")
    btn.id = "wasmRetryBtn"
    btn.textContent = "重试加载"
    btn.title = err ? String(err instanceof Error ? err.message : err) : "重新加载核心识别引擎"
    btn.addEventListener("click", function (e: Event) {
      e.stopPropagation()
      retryWasm()
    })
    pill.appendChild(span)
    pill.appendChild(btn)
    var select = document.createElement("input"),
      choose = window.PlateUI.create("ghost")
    select.type = "file"
    select.accept = ".wasm"
    select.hidden = true
    select.id = "wasmFile"
    choose.type = "button"
    choose.classList.add("retry-btn")
    choose.textContent = "选择 WASM"
    choose.title = "选择与当前识别引擎匹配的 plate_wasm_bg.wasm"
    choose.onclick = function () {
      select.click()
    }
    select.onchange = function () {
      if (select.files?.length) retryWasm(select.files[0])
    }
    pill.append(choose, select)
  }
  function loadWasmGlue() {
    if (typeof window.wasm_bindgen === "function") return Promise.resolve()
    return new Promise<void>(function (resolve, reject) {
      var s = document.createElement("script")
      s.src = "assets/plate_wasm.js?retry=" + Date.now()
      s.onload = function () {
        if (typeof window.wasm_bindgen === "function") resolve()
        else reject(new Error("核心引擎胶水已加载但未导出 wasm_bindgen"))
      }
      s.onerror = function () {
        reject(new Error("无法加载 plate_wasm.js"))
      }
      document.head.appendChild(s)
    })
  }
  async function retryWasm(file?: File) {
    wasmPromise = null
    renderWasmLoading()
    try {
      await loadWasmGlue()
      var m = await ensureWasm(file)
      renderWasmReady(m.version)
      setFeedback(el("photoFeedback"), "核心识别引擎已加载，可继续拖入照片。", "success")
    } catch (e) {
      renderWasmFailed(e)
      setFeedback(
        el("photoFeedback"),
        "重试加载失败：" + (e instanceof Error ? e.message : String(e)),
        "error",
      )
    }
  }

  const wb: Workbench = {
    ready: false,
    gl: null,
    prog: null,
    tex: null,
    buf: null,
    uni: {},
    res: null,
    bitmap: null,
    imgW: 0,
    imgH: 0,
    fileName: "",
    H: null,
    coordVersion: null,
    dist: null,
    cam: null,
    sheets: [],
    hull: [],
    viewCenter: [0, 0],
    scale: 1,
    theta: 0,
    crop: null,
    cropOnly: false,
    tool: "browse",
    grid: false,
    snap: false,
    endpointSnap: true,
    ortho: false,
    autoClose: false,
    loupePos: "br",
    loupeZoom: 2,
    loupeZoomOpts: [1.5, 2, 3, 4],
    selection: null,
    preview: null,
    compare: false,
    exporting: false,
    sourceCanvas: null,
    sourceFile: null,
    mousePx: null,
    mousePlane: null,
    mouseInside: false,
    drag: null,
    spaceDown: false,
    segments: { outer: [], inner: [] },
    active: [],
    activeLayer: "outer",
    layers: { autoOuter: true, autoInner: true, outer: true, inner: true },
    showLengths: false,
    auto: { outer: [], inner: [], sizeMm: null },
    history: [],
    future: [],
    glCanvas: null,
    overlay: null,
    ctx: null,
    dpr: 1,
    cssW: 0,
    cssH: 0,
  }

  if (typeof document === "undefined") {
    window.PlateTargetPage = {
      scanStats,
      FORMATS: FORMATS,
      validateThickness: validateThickness,
      validateFocal: validateFocal,
      describePaper: describePaper,
      formatResultSummary: formatResultSummary,
      ensureWasm: ensureWasm,
      retryWasm: retryWasm,
      analyzeBatch: analyzeBatch,
      decodeAndAnalyze: decodeAndAnalyze,
      parseExifFocal: parseExifFocal,
      prepareFocal: prepareFocal,
      workbench: function () {
        return wb
      },
      snapPoint: wbSnapPoint,
    }
    return
  }

  type Control<K extends string> = K extends
    "printedSpanY" | "focalPx" | "printedSpan" | "thicknessMm" | "photoInput" | "wbAutoClose" | "wbExtendMm"
    ? HTMLInputElement
    : K extends "wbGlCanvas" | "wbOverlayCanvas"
      ? HTMLCanvasElement
      : K extends "quickDownload" | "downloadSinglePdf" | "downloadPdf" | "downloadSvg"
        ? HTMLAnchorElement
        : K extends "advancedSection" | "paperSection" | "resultDetails" | "wbCalibration"
          ? HTMLDetailsElement
          : K extends "targetPreview" | "photoThumb"
            ? HTMLImageElement
            : K extends "printMode"
              ? HTMLSelectElement
              : K extends `${string}Btn`
                ? HTMLButtonElement
                : HTMLElement
  function el<K extends string>(id: K): Control<K> {
    return document.getElementById(id) as Control<K>
  }
  var state = {
    selected: "A4",
    thickness: null as Thickness | null,
    storageOk: true,
    firstVisit: true,
    userInteracted: false,
    focalManual: false,
  }

  function setFeedback(node: HTMLElement, text: string, kind?: string) {
    delete node.dataset.completed
    node.textContent = text || ""
    node.className = "feedback" + (kind ? " " + kind : "")
  }
  function addMessage(container: HTMLElement, text: string, kind?: string) {
    var d = document.createElement("div")
    d.className = "msg " + (kind || "info")
    d.textContent = text
    container.appendChild(d)
  }
  function loadSaved() {
    try {
      var v = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null")
      if (v && (v.selected === "A4" || v.selected === "A3")) {
        state.selected = v.selected
        state.firstVisit = false
      }
      if (
        v &&
        typeof v.thickness === "number" &&
        isFinite(v.thickness) &&
        v.thickness > 0 &&
        v.thickness < 1
      ) {
        el("thicknessMm").value = v.thickness.toFixed(2)
      }
    } catch (e) {
      state.storageOk = false
    }
  }
  function saveState() {
    if (!state.userInteracted) return // 首次打开且尚未操作时不要写入，避免下次误判为「非首次」
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ selected: state.selected, thickness: state.thickness && state.thickness.value }),
      )
    } catch (e) {
      state.storageOk = false
    }
  }
  function selectFormat(fmt: string, initial: boolean) {
    state.selected = fmt === "A3" ? "A3" : "A4"
    var g = FORMATS[state.selected]
    el("specBadge").textContent = state.selected === "A4" ? "默认 A4 单布靶（最常用）" : "A3 单布靶（大尺寸）"
    el("mPage").textContent = g.page_w_mm + " × " + g.page_h_mm + " mm"
    el("mMarker").textContent = g.marker_side_mm + " mm × 4（黑白）"
    el("mSpan").textContent = g.center_span_mm[0] + " × " + g.center_span_mm[1] + " mm"
    el("metaA4").textContent =
      "中心距 " +
      FORMATS.A4.center_span_mm[0] +
      " × " +
      FORMATS.A4.center_span_mm[1] +
      " mm · 页边距 " +
      FORMATS.A4.margin_mm[0] +
      " / " +
      FORMATS.A4.margin_mm[1] +
      " mm"
    el("metaA3").textContent =
      "中心距 " +
      FORMATS.A3.center_span_mm[0] +
      " × " +
      FORMATS.A3.center_span_mm[1] +
      " mm · 页边距 " +
      FORMATS.A3.margin_mm[0] +
      " / " +
      FORMATS.A3.margin_mm[1] +
      " mm"
    const preview = "data:image/svg+xml;base64," + btoa(PlateTargets.svg(state.selected))
    const single = "data:application/pdf;base64," + btoa(PlateTargets.pdf(state.selected))
    el("targetPreview").src = preview
    el("targetPreview").alt = state.selected + " 四角标整纸标靶黑白预览（TL 页）"
    el("previewCap").textContent = state.selected + " · TL 页（IDs 0–3）黑白预览"
    el("downloadSinglePdf").href = single
    el("downloadSinglePdf").download = "plate-target-" + state.selected + "-single.pdf"
    el("downloadSinglePdf").textContent = "下载 " + state.selected + " 单布靶 PDF（1 页 · 黑白）"
    el("downloadPdf").href = "#"
    el("downloadPdf").download = "plate-target-" + state.selected + ".pdf"
    el("downloadPdf").textContent = "下载多标靶套 PDF（4 页 · S4）"
    el("downloadSvg").href = preview
    el("downloadSvg").download = "plate-target-" + state.selected + "-TL.svg"
    el("quickDownload").href = single
    el("quickDownload").download = "plate-target-" + state.selected + "-single.pdf"
    el("quickDownload").textContent = "下载 " + state.selected + " 单布靶 PDF"
    el("currentSpecLine").textContent =
      state.selected +
      " · " +
      g.page_w_mm +
      " × " +
      g.page_h_mm +
      " mm · " +
      g.marker_side_mm +
      " mm 角标 · 中心距 " +
      g.center_span_mm[0] +
      " × " +
      g.center_span_mm[1] +
      " mm（优先单布靶）"
    saveState()
    if (!initial && state.firstVisit) {
      // 首次选择后自动折叠纸张规格区，后续打开不再重复操作；可随时手动展开
      state.firstVisit = false
      el("paperSection").open = false
    }
  }
  function updateThickness(showSuccess: boolean) {
    var v = validateThickness(el("thicknessMm").value)
    state.thickness = v
    el("thicknessMm").setAttribute("aria-invalid", v.ok ? "false" : "true")
    var pill = el("thicknessPill")
    setPill(pill, v.ok ? (v.level === "ok" ? "ok" : v.level === "warn" ? "warn" : "err") : "err")
    pill.textContent = !v.ok
      ? "输入无效"
      : v.level === "ok"
        ? "符合推荐 ≤0.20 mm"
        : v.level === "warn"
          ? "高于推荐 ≤0.20 mm"
          : "超过硬上限 0.44 mm"
    // 合法输入仅用状态徽标表达，不再输出「符合推荐 ≤0.20 mm：整纸垫高误差约 …」提示行；非法输入仍显示错误
    setFeedback(el("thicknessFeedback"), v.ok ? "" : v.error, v.ok ? "" : "error")
    if (v.ok) saveState()
    return v
  }
  function addGuideBox(
    container: HTMLElement,
    title: string,
    kind: string,
    metrics: string,
    reasons: string[],
    steps: string[],
    foot: string,
    collapsed: boolean,
  ) {
    var d = document.createElement("div")
    d.className = "guide " + (kind || "warn")
    var h = document.createElement("div")
    h.className = "guide-title"
    h.textContent = title
    d.appendChild(h)
    if (metrics) {
      var m = document.createElement("div")
      m.className = "guide-metrics"
      m.textContent = metrics
      d.appendChild(m)
    }
    let body: HTMLElement = d
    if (collapsed) {
      var det = document.createElement("details")
      det.className = "guide-more"
      var sum = document.createElement("summary")
      sum.textContent = "查看具体原因与精度改进建议"
      det.appendChild(sum)
      d.appendChild(det)
      body = det
    }
    if (reasons && reasons.length) {
      var ul = document.createElement("ul")
      ul.className = "guide-reasons"
      reasons.forEach(function (r) {
        var li = document.createElement("li")
        li.textContent = r
        ul.appendChild(li)
      })
      body.appendChild(ul)
    }
    if (steps && steps.length) {
      var ol = document.createElement("ol")
      ol.className = "guide-steps"
      steps.forEach(function (s) {
        var li = document.createElement("li")
        li.textContent = s
        ol.appendChild(li)
      })
      body.appendChild(ol)
    }
    if (foot) {
      var f = document.createElement("div")
      f.className = "guide-foot"
      f.textContent = foot
      body.appendChild(f)
    }
    container.appendChild(d)
    return d
  }
  // 精度风险分级：只影响提示强度，绝不阻断识别成功与 mm 参考结论
  function precisionRiskLevel(res: Analysis) {
    if (!res || res.layout_error || res.multitarget_error) return "none"
    var sc = res.selfcal
    if (
      (sc && (sc.mismatch_suspected || sc.residual_warning || sc.rms_px > 0.25)) ||
      (res.mismatch_assessment && res.mismatch_assessment.block_mm_output)
    )
      return "high"
    if (
      (res.accuracy && (res.accuracy.suggest_multi_target || res.accuracy.tight_margin)) ||
      res.selfcal_error ||
      (res.paper && res.paper.ambiguous)
    )
      return "medium"
    return "none"
  }
  let pairJob: AbortController | undefined
  function stopPair() {
    pairJob?.abort()
    pairJob = undefined
    el("pairView").hidden = true
    el("pairRevertBtn").onclick = null
    el("pairRevertBtn").textContent = "撤回右图预览"
    el("pairCaption").textContent = "实测纸距预览"
    const toggle = el("pairCadBtn")
    toggle.onclick = null
    toggle.hidden = true
    toggle.setAttribute("aria-pressed", "false")
    toggle.textContent = "叠加图纸"
    el("pairCadNote").textContent = ""
    el("pairState").textContent = ""
    for (const id of ["pairBefore", "pairAfter"]) {
      const canvas = el(id) as HTMLCanvasElement
      canvas.width = canvas.height = 0
    }
  }
  function setupPair(planes: number[][][]) {
    const panel = el("sheetPair") as HTMLDetailsElement
    panel.hidden = false
    panel.ontoggle = async () => {
      stopPair()
      const file = wb.sourceFile
      if (!panel.open || !file) return
      const job = new AbortController()
      pairJob = job
      const label = el("pairState")
      label.textContent = "正在生成对照图…"
      try {
        const { images, grid } = await PlateMosaic.compareSheet(file, wb.imgW, wb.imgH, planes, job.signal)
        if (job.signal.aborted || file !== wb.sourceFile || !panel.open) return
        for (const [i, id] of ["pairBefore", "pairAfter"].entries()) {
          const c = el(id) as HTMLCanvasElement
          c.width = grid.width
          c.height = grid.height
          c.getContext("2d")!.putImageData(images[i], 0, 0)
        }
        label.textContent = `每幅 ${grid.width} × ${grid.height} 像素，${grid.mmPerPx.toFixed(3)} 毫米/像素。`
        const toggle = el("pairCadBtn"),
          note = el("pairCadNote")
        const source = wb.H
        const unavailable = !!(wb.cam || wb.dist || wb.auto.audit?.applied || !source)
        toggle.hidden = unavailable
        if (unavailable) note.textContent = "当前图含镜头模型或额外校正，暂只显示底图。"
        const revert = el("pairRevertBtn"),
          caption = el("pairCaption")
        const epoch = editEpoch
        let snapshot: Snapshot | undefined
        function renderPair(candidate: boolean, overlay: boolean) {
          if (job.signal.aborted || file !== wb.sourceFile || wb.H !== source || epoch !== editEpoch) {
            clearSheetPreview()
            return
          }
          let pair: ReturnType<typeof PlateMosaic.projectDrawing>[] | undefined
          if (overlay && source && !unavailable) {
            try {
              // 快照只含图纸数据，不持有撤销栈或原片；重做始终从原快照投影。
              snapshot ??= wbSnapshot()
              const base = snapshot
              pair = planes.map((h) => PlateMosaic.projectDrawing(base, source, h))
            } catch (e) {
              note.textContent = e instanceof Error ? e.message : "无法投影图纸"
              return
            }
          }
          for (const [i, id] of ["pairBefore", "pairAfter"].entries()) {
            const index = candidate ? i : 0
            const ctx = (el(id) as HTMLCanvasElement).getContext("2d")!
            ctx.putImageData(images[index], 0, 0)
            if (!pair) continue
            const d = pair[index]
            function trace(points: Pt[], closed: boolean, color: string) {
              ctx.beginPath()
              ctx.lineWidth = 2
              ctx.strokeStyle = color
              for (const [j, [x, y]] of points.entries()) {
                const u = (x - grid.bounds.minX) / grid.mmPerPx,
                  v = (y - grid.bounds.minY) / grid.mmPerPx
                if (j) ctx.lineTo(u, v)
                else ctx.moveTo(u, v)
              }
              if (closed) ctx.closePath()
              ctx.stroke()
            }
            for (const k of ["outer", "inner"] as const) {
              for (const e of d.auto[k]) trace(e, false, "#006aff")
              for (const path of d.segments[k]) trace(path.points, path.closed, "#eb1752")
            }
          }

          if (!unavailable)
            note.textContent = overlay ? "蓝色：自动轮廓与内线；红色：已完成的手绘线。仅预览，未应用。" : ""
          toggle.setAttribute("aria-pressed", String(overlay))
          toggle.textContent = overlay ? "只看底图" : "叠加图纸"
          caption.textContent = candidate ? "实测纸距预览" : "标称纸距（已撤回预览）"
          revert.textContent = candidate ? "撤回右图预览" : "恢复右图预览"
          showing = candidate
          drawing = overlay
        }
        let showing = true,
          drawing = false
        revert.onclick = () => renderPair(!showing, drawing)
        if (!unavailable) toggle.onclick = () => renderPair(showing, !drawing)
        el("pairView").hidden = false
      } catch (error) {
        if (job.signal.aborted) return
        stopPair()
        label.textContent = error instanceof Error ? error.message : "无法生成预览，原图未变。"
      }
    }
  }
  function sheetCoordVersion(input: import("./batch-review.ts").SheetCopy, baseH: number[][]): CoordVersion {
    return {
      version: 1,
      kind: "sheet-measured",
      id: window.PlateMosaic.coordId(baseH, {
        width: wb.imgW,
        height: wb.imgH,
        draft: wb.sourceFile ? (review?.sheetDraft(wb.sourceFile) ?? null) : null,
        input,
      }),
    }
  }
  function installCoord(
    mapped: {
      H: number[][] | null
      auto: Pick<Automatic, "outer" | "inner">
      segments: SegmentSet
      sheets: Pt[][]
      viewCenter: Pt
      imageHull: Pt[] | null | undefined
    },
    version: CoordVersion,
  ) {
    Object.assign(wb, {
      H: mapped.H,
      sheets: mapped.sheets,
      viewCenter: mapped.viewCenter,
      imageHull: mapped.imageHull ?? null,
      hull: convexHull(mapped.sheets.flat()),
      auto: { ...wb.auto, ...mapped.auto, sizeMm: null },
      segments: mapped.segments,
      coordVersion: version,
    })
  }
  async function reapplySheetCoord(row: import("./batch-review.ts").BatchRow): Promise<boolean> {
    if (!row.coordVersion || !row.sheetCopy || !row.sheetDraft || !wb.res || !baseView || !wb.H) return false
    try {
      if (!window.wasm_bindgen.preview_sheet_xy) return false
      const result = JSON.parse(
        window.wasm_bindgen.preview_sheet_xy(
          JSON.stringify({
            format: row.sheetDraft.format,
            sheets: row.sheetDraft.sheets,
            markers: wb.res.markers,
            checks: row.sheetCopy.lines.map((l) => [l.a, l.b]),
            radii: row.sheetCopy.lines.map((l) => l.radii),
          }),
        ),
      )
      if (!result.ok || !result.planes?.[1]) return false
      const version = sheetCoordVersion(row.sheetCopy, baseView.H)
      if (version.id !== row.coordVersion.id) return false
      const mapped = window.PlateMosaic.projectTransaction(
        { ...wbSnapshot(), sheets: wb.sheets, viewCenter: wb.viewCenter },
        wb.H,
        result.planes[1],
        { width: wb.imgW, height: wb.imgH },
      ).after
      installCoord(mapped, version)
      wbRender()
      return true
    } catch {
      return false
    }
  }
  function updateCoordBar() {
    const bar = el("wbCoordBar"),
      label = el("wbCoordLabel")
    bar.hidden = !wb.coordVersion || !wb.ready
    if (wb.coordVersion)
      label.textContent = `已应用正式校正 · 版本 ${wb.coordVersion.id} · 保存与导出使用校正坐标`
  }
  function rollbackCoord() {
    if (!wb.coordVersion || !wb.H || !baseView) return
    const forward = wbSnapshot()
    let guard = 0
    while (wb.coordVersion && wb.history.length && guard++ <= wb.history.length) wbUndo()
    if (!wb.coordVersion) {
      setFeedback(el("wbFeedback"), "已回滚到标称坐标，历史与保存已同步。", "info")
      return
    }
    // 保存后重开不含安装前历史：按双向投影逆变换回标称坐标，不丢失后续编辑。
    try {
      const mapped = window.PlateMosaic.projectTransaction(
        { ...forward, sheets: wb.sheets, viewCenter: wb.viewCenter },
        wb.H,
        baseView.H,
        { width: wb.imgW, height: wb.imgH },
      ).after
      wbPush()
      Object.assign(wb, {
        H: mapped.H,
        sheets: mapped.sheets,
        viewCenter: mapped.viewCenter,
        imageHull: mapped.imageHull ?? null,
        hull: convexHull(mapped.sheets.flat()),
        auto: { ...wb.auto, ...mapped.auto, sizeMm: null },
        segments: mapped.segments,
        coordVersion: null,
      })
      wbSync()
      setFeedback(el("wbFeedback"), "已回滚到标称坐标，历史与保存已同步。", "info")
    } catch (e) {
      setFeedback(el("wbFeedback"), e instanceof Error ? e.message : "回滚失败", "error")
    }
  }
  let endSheetTrial: (() => void) | undefined
  function resetCopy() {
    if (endSheetTrial) wbRender()
    const copy = el("sheetCopyBtn"),
      exportBtn = el("sheetCopyDxfBtn")
    el("sheetCopyProjectBtn").hidden = true
    el("sheetCopyProjectBtn").onclick = null
    copy.onclick = exportBtn.onclick = null
    copy.textContent = "生成校正副本"
    exportBtn.hidden = true
    el("sheetCopy").hidden = true
    el("sheetCopy").querySelector("[data-sheet-trial]")?.remove()
    el("sheetCopy").querySelector("[data-sheet-apply]")?.remove()
    el("sheetCopyStatus").textContent = ""
  }
  function prepareCopy(
    res: Analysis,
    planes: number[][][],
    matches: () => boolean,
    input: import("./batch-review.ts").SheetCopy,
  ) {
    const epoch = editEpoch,
      file = wb.sourceFile,
      target = PlatePrecision.target,
      copy = el("sheetCopyBtn"),
      exportBtn = el("sheetCopyDxfBtn"),
      note = el("sheetCopyStatus")
    let rollback: (() => void) | undefined
    el("sheetCopy").hidden = false
    const valid = () => {
      if (
        !matches() ||
        epoch !== editEpoch ||
        target !== PlatePrecision.target ||
        file !== wb.sourceFile ||
        sheetConflict(res, planes)
      ) {
        clearSheetPreview()
        el("sheetStatus").textContent = "当前设置或图纸已变化，请重新预览。"
        return false
      }
      return true
    }
    copy.onclick = () => {
      if (!exportBtn.hidden) {
        exportBtn.hidden = true
        exportBtn.onclick = null
        copy.textContent = "生成校正副本"
        el("sheetCopyProjectBtn").hidden = true
        el("sheetCopyProjectBtn").onclick = null
        el("sheetCopy").querySelector("[data-sheet-trial]")?.remove()
        el("sheetCopy").querySelector("[data-sheet-apply]")?.remove()
        wbRender()
        rollback?.()
        rollback = undefined
        note.textContent = "副本已丢弃，原图未变。"
        return
      }
      if (!valid() || !wb.H) return
      try {
        const original = wbSnapshot(),
          mapped = PlateMosaic.projectTransaction(
            { ...original, sheets: wb.sheets, viewCenter: wb.viewCenter },
            wb.H,
            planes[1],
            { width: wb.imgW, height: wb.imgH },
          ).after
        const result = window.PlateDxf.build(mapped),
          base = window.PlateDxf.build(original)
        if (!result.entities || result.entities !== base.entities)
          throw Error("没有有效图元或图元数量变化，未生成副本。")
        const tryView = document.createElement("button")
        tryView.type = "button"
        tryView.textContent = "在主画布试看校正"
        tryView.dataset.sheetTrial = "true"
        let showing = false
        tryView.onclick = () => {
          if (!valid()) return
          const prior = {
            H: wb.H,
            sheets: wb.sheets,
            hull: wb.hull,
            viewCenter: wb.viewCenter,
            auto: wb.auto,
            segments: wb.segments,
            imageHull: wb.imageHull,
          }
          showing = !showing
          if (showing) {
            try {
              Object.assign(wb, {
                ...mapped,
                hull: convexHull(mapped.sheets.flat()),
                auto: { ...prior.auto, ...mapped.auto, sizeMm: null },
              })
              wbRender()
            } finally {
              Object.assign(wb, prior)
            }
            endSheetTrial = () => {
              showing = false
              tryView.textContent = "在主画布试看校正"
              note.textContent = "已返回原画布。"
            }
          } else wbRender()
          tryView.textContent = showing ? "返回原画布" : "在主画布试看校正"
          note.textContent = showing
            ? "仅显示校正结果。移动或编辑画布即回到原坐标；保存仍使用原坐标。"
            : "已返回原画布。"
        }
        note.before(tryView)
        const apply = document.createElement("button")
        apply.type = "button"
        apply.textContent = "正式应用校正"
        apply.dataset.sheetApply = "true"
        apply.onclick = () => {
          if (!valid() || !wb.H || !baseView) return
          try {
            const version = sheetCoordVersion(input, baseView.H)
            wbPush()
            installCoord(mapped, version)
            wbSync()
            setFeedback(
              el("wbFeedback"),
              `已正式应用校正 · 版本 ${version.id}。保存、导出与项目均使用校正坐标；可点「回滚正式校正」恢复。`,
              "info",
            )
          } catch (e) {
            setFeedback(el("wbFeedback"), e instanceof Error ? e.message : "正式应用失败", "error")
          }
        }
        note.before(apply)
        rollback = file ? review.updateCopy(file, input) : undefined
        copy.textContent = "丢弃副本"
        exportBtn.hidden = false
        note.textContent = `已生成 ${result.entities} 条线的独立副本。仅「导出校正 DXF」使用新坐标，原项目和常规导出不变。`
        if (rollback) note.textContent += " 已更新本图核对线，点「保存项目」保留；丢弃副本会撤回本次更新。"
        const project = el("sheetCopyProjectBtn")
        project.hidden = false
        project.disabled = false
        const store = async () => {
          if (!valid() || !file) return
          project.disabled = true
          try {
            const row = review.projectRows().find((r) => r.file === file)
            if (!row?.snapshot || !row.sheetDraft) throw Error("原图信息不完整，请重新预览。")
            const copyRow = {
              ...row,
              index: 0,
              group: 1,
              primary: true,
              excluded: false,
              saved: false,
              sheetCopy: input,
            }
            const blob = await PlateProject.pack([copyRow], { target, activeIndex: 0, plans: [] })
            if (project.onclick !== store || !valid()) return
            const link = document.createElement("a")
            link.href = URL.createObjectURL(blob)
            link.download = "plate-corrected-" + baseFileName() + ".plate"
            link.click()
            setTimeout(() => URL.revokeObjectURL(link.href), 30000)
            note.textContent = "已生成单图校正项目。重开后展开纸距核对，按原片重新预览并生成副本。"
          } catch (e) {
            if (project.onclick === store) note.textContent = e instanceof Error ? e.message : "副本另存失败"
          } finally {
            if (project.onclick === store) project.disabled = false
          }
        }
        project.onclick = store
        exportBtn.onclick = () => {
          if (valid())
            downloadDataUri(
              "data:application/dxf;charset=utf-8," + encodeURIComponent(result.content),
              "plate-corrected-" + baseFileName() + ".dxf",
            )
        }
      } catch (e) {
        note.textContent = e instanceof Error ? e.message : "副本生成失败"
      }
    }
  }
  function clearSheetPreview() {
    resetCopy()
    const pair = el("sheetPair") as HTMLDetailsElement
    pair.ontoggle = null
    pair.open = false
    pair.hidden = true
    stopPair()
    el("sheetPreview").hidden = true
    el("sheetVerdict").textContent = ""
    el("sheetNextBtn").onclick = null
    el("sheetNextBtn").hidden = true
    el("sheetNextBtn").textContent = ""
    const numbers = el("sheetNumbers") as HTMLDetailsElement
    numbers.open = false
    numbers.hidden = true
    el("sheetBreakdown").textContent = ""
  }
  function sheetConflict(res: Analysis, planes: number[][][]) {
    if (!wb.H || wb.res !== res || !wb.sourceFile || !planes?.[1]) return "照片已变化，请重新识别。"
    if (wb.cam || wb.dist || res.cameraFit || res.selfcal?.solution)
      return "当前使用镜头校正，两种坐标不能直接叠加。"
    if (res.printScale?.mode !== scaleMode()) return "用纸设置已变，请先重新标定。"
    if (wb.active.length || wb.drag || draftShape || previewScale) return "请先完成绘制或退出其他编辑预览。"
    if (wb.auto.audit?.applied || wb.auto.audit?.checks.length || res.correction?.some((k) => k !== 1))
      return "已有尺寸核对或整图校正，不能直接沿用旧坐标。"
    if (wb.crop) return "原图有裁剪范围，需先核对裁剪边界。"
    const project = window.PlateStudio.projectionConflict()
    if (project) return project
    try {
      const nominal = planes[0]
      if (
        nominal.length !== 3 ||
        wb.H.some((r, i) =>
          r.some(
            (v, j) =>
              !Number.isFinite(nominal[i]?.[j]) ||
              Math.abs(v - nominal[i][j]) > 1e-7 * Math.max(1, Math.abs(v)),
          ),
        )
      )
        return "工作台与标称坐标不一致。"
      PlateMosaic.projectDrawing(wb, wb.H, planes[1])
    } catch {
      return "图纸端点无法安全投影。"
    }
    return null
  }
  function resetSheetCheck(res?: Analysis) {
    const remember = el("rememberSheetBtn"),
      forget = el("forgetSheetBtn"),
      memory = el("memorySheetStatus")
    remember.disabled = true
    remember.onclick = null
    forget.hidden = true
    forget.onclick = null
    memory.textContent = ""
    const panel = el("sheetCheck") as HTMLDetailsElement,
      rows = el("sheetRows"),
      status = el("sheetStatus"),
      save = el("sheetDraftBtn"),
      preview = el("sheetPreviewBtn"),
      output = el("sheetPreview")
    const lines = el("checkLines") as HTMLDetailsElement,
      photo = el("linePhoto") as HTMLCanvasElement,
      undo = el("undoCheckBtn"),
      list = el("lineLengths"),
      prompt = el("linePrompt")
    const fine = el("lineFine") as HTMLDetailsElement,
      lens = el("fineCanvas") as HTMLCanvasElement,
      select = el("finePoint") as HTMLSelectElement,
      zoom = el("fineScale") as HTMLSelectElement,
      restore = el("fineRestoreBtn"),
      pos = el("finePosition")
    fine.open = false
    fine.hidden = true
    fine.ontoggle = null
    lens.width = 0
    lens.onclick = null
    lens.onkeydown = null
    select.onchange = null
    select.replaceChildren()
    zoom.onchange = null
    zoom.value = "8"
    restore.onclick = null
    pos.textContent = ""
    lines.open = false
    lines.ontoggle = null
    photo.onclick = null
    photo.width = 0
    undo.onclick = null
    list.replaceChildren()
    prompt.textContent = ""
    preview.disabled = true
    preview.onclick = null
    clearSheetPreview()
    panel.open = false
    panel.hidden = true
    rows.replaceChildren()
    status.textContent = ""
    save.disabled = true
    save.onclick = null
    panel.ontoggle = null
    const sheets = res?.multitarget?.sheets
    if (!sheets || sheets.length < 2) return
    panel.hidden = false
    const fmt = res?.paper?.format,
      roles = ["TL", "TR", "BL", "BR", "C"]
    const slots = sheets.map((s) => Math.floor(s.markers_used[0] / 4)).sort((a, b) => a - b)
    if (
      !fmt ||
      res.paper.ambiguous ||
      new Set(slots).size !== slots.length ||
      slots.some((i) => !roles[i]) ||
      sheets.some(
        (s) =>
          s.rotation_ambiguous ||
          s.markers_used.some((mid) => Math.floor(mid / 4) !== Math.floor(s.markers_used[0] / 4)),
      )
    ) {
      status.textContent = "无法确认每张标靶的编号或方向。请拍全各张纸的四个角标后重试。"
      return
    }
    const [width, height] = PlateTargets.formats[fmt].center_span_mm
    panel.ontoggle = () => {
      if (!panel.open || rows.childElementCount) return
      const fields = slots.map((slot) => {
        const role = roles[slot],
          box = document.createElement("fieldset"),
          legend = document.createElement("legend"),
          msg = document.createElement("p")
        box.className = "grid grid-cols-2 gap-2 rounded-lg border p-3 min-w-0"
        legend.textContent = `${role} · ${fmt} · 编号 ${slot * 4}–${slot * 4 + 3}`
        box.append(legend)
        const inputs = ["横向", "纵向"].map((label) => {
          const wrap = document.createElement("label"),
            input = document.createElement("input")
          wrap.textContent = label + " (mm)"
          input.type = "number"
          input.min = "1"
          input.max = "1000"
          input.step = "any"
          input.inputMode = "decimal"
          input.required = true
          input.setAttribute("aria-label", role + " " + label + "中心距（毫米）")
          input.className = "mt-1 w-full min-w-0 rounded-md border bg-background p-2"
          wrap.append(input)
          box.append(wrap)
          return input
        })
        msg.className = "col-span-2 text-xs"
        box.append(msg)
        rows.append(box)
        return { role, inputs, msg }
      })
      const points: Pt[] = [],
        lengths: HTMLInputElement[] = []
      const invalidate = clearSheetPreview
      photo.tabIndex = -1
      const draw = () => {
        const src = wb.sourceCanvas
        if (!src || !src.width || !src.height) return
        const k = Math.min(1, 1600 / Math.max(src.width, src.height))
        photo.width = Math.max(1, Math.round(src.width * k))
        photo.height = Math.max(1, Math.round(src.height * k))
        const ctx = photo.getContext("2d")!
        ctx.drawImage(src, 0, 0, photo.width, photo.height)
        const r = Math.max(3, photo.width / 110)
        points.forEach(([x, y], i) => {
          const u = (x * photo.width) / src.width,
            v = (y * photo.height) / src.height
          ctx.fillStyle = "#052638"
          ctx.strokeStyle = "#ffde55"
          ctx.lineWidth = r / 3
          if (i % 2) {
            const [a, b] = points[i - 1]
            ctx.beginPath()
            ctx.moveTo((a * photo.width) / src.width, (b * photo.height) / src.height)
            ctx.lineTo(u, v)
            ctx.stroke()
          }
          ctx.beginPath()
          ctx.arc(u, v, r, 0, Math.PI * 2)
          ctx.fill()
          ctx.stroke()
          ctx.fillStyle = "#fff"
          ctx.textAlign = "center"
          ctx.textBaseline = "middle"
          ctx.font = `bold ${r * 1.45}px sans-serif`
          ctx.fillText(String(Math.floor(i / 2) + 1), u, v)
        })
        undo.disabled = !points.length
        prompt.textContent =
          points.length === 8 ? "已选 4 条线" : points.length % 2 ? "请点另一端" : "点选下一条线的起点"
      }
      const originals: Pt[] = [],
        initialRadius: number[] = [],
        radius: number[] = []
      // 点击坐标每轴最多偏移一个 CSS 像素的情景；比原片像素更细的显示不等于更高测量精度。
      const clickRadius = (w: number, h: number, rect: DOMRect) =>
        Math.max(1, Math.hypot(w / rect.width, h / rect.height))
      function detail() {
        const src = wb.sourceCanvas,
          i = select.selectedIndex,
          p = points[i]
        if (!fine.open || !p || !src?.width) return
        const z = Number(zoom.value),
          size = 320,
          c = size / 2
        lens.width = lens.height = size
        const g = lens.getContext("2d")!
        g.imageSmoothingEnabled = false
        g.fillStyle = "#334155"
        g.fillRect(0, 0, size, size)
        g.drawImage(src, c - p[0] * z, c - p[1] * z, src.width * z, src.height * z)
        for (const [color, width] of [
          ["#111", 3],
          ["#ffde55", 1],
        ] as const) {
          g.strokeStyle = color
          g.lineWidth = width
          g.beginPath()
          for (const s of [-1, 1]) {
            g.moveTo(c + s * 4, c)
            g.lineTo(c + s * 35, c)
            g.moveTo(c, c + s * 4)
            g.lineTo(c, c + s * 35)
          }
          g.stroke()
        }
        pos.textContent = `原片 X ${p[0].toFixed(2)} · Y ${p[1].toFixed(2)} px · 核对半径 ${radius[i].toFixed(2)} px`
      }
      function syncPoints() {
        select.replaceChildren(
          ...points.map(
            (_, i) => new Option(`线 ${1 + Math.floor(i / 2)} · ${i % 2 ? "终点" : "起点"}`, String(i)),
          ),
        )
        select.selectedIndex = points.length - 1
        fine.hidden = !points.length
        if (!points.length) {
          fine.open = false
          lens.width = 0
          pos.textContent = ""
        }
        detail()
      }
      function move(q: Pt, nextRadius?: number) {
        const i = select.selectedIndex,
          other = points[i ^ 1]
        if (!points[i]) return
        if (q[0] < 0 || q[1] < 0 || q[0] >= wb.imgW || q[1] >= wb.imgH || !q.every(Number.isFinite)) {
          pos.textContent = "超出照片范围，端点未移动。"
          return
        }
        if (other && Math.hypot(q[0] - other[0], q[1] - other[1]) < 3) {
          pos.textContent = "两点太近，端点未移动。"
          return
        }
        points[i] = q
        if (nextRadius !== undefined) radius[i] = nextRadius
        invalidate()
        draw()
        detail()
      }
      fine.ontoggle = detail
      select.onchange = detail
      zoom.onchange = detail
      restore.onclick = () => move(originals[select.selectedIndex], initialRadius[select.selectedIndex])
      lens.onclick = (e) => {
        const rect = lens.getBoundingClientRect(),
          p = points[select.selectedIndex]
        if (!p || !rect.width || !rect.height) return
        const k = Number(zoom.value)
        move(
          [
            p[0] + (((e.clientX - rect.left) / rect.width - 0.5) * lens.width) / k,
            p[1] + (((e.clientY - rect.top) / rect.height - 0.5) * lens.height) / k,
          ],
          clickRadius(lens.width / k, lens.height / k, rect),
        )
        lens.focus({ preventScroll: true })
      }
      lens.onkeydown = (e) => {
        const dirs: Record<string, Pt> = {
          ArrowLeft: [-1, 0],
          ArrowRight: [1, 0],
          ArrowUp: [0, -1],
          ArrowDown: [0, 1],
        }
        const dir = dirs[e.key],
          p = points[select.selectedIndex]
        if (!dir || !p || e.ctrlKey || e.metaKey || e.altKey) return
        e.preventDefault()
        e.stopPropagation()
        const k = e.shiftKey ? 0.1 : 1
        move([p[0] + dir[0] * k, p[1] + dir[1] * k])
      }
      lines.ontoggle = () => {
        if (lines.open) draw()
      }
      photo.onclick = (e) => {
        const rect = photo.getBoundingClientRect()
        if (!rect.width || !rect.height || points.length >= 8) return
        const q: Pt = [
          ((e.clientX - rect.left) * wb.imgW) / rect.width,
          ((e.clientY - rect.top) * wb.imgH) / rect.height,
        ]
        const last = points.at(-1)
        if (points.length % 2 && last && Math.hypot(q[0] - last[0], q[1] - last[1]) < 3) {
          prompt.textContent = "两点太近，请点另一端"
          return
        }
        points.push(q)
        originals.push(q)
        const r = clickRadius(wb.imgW, wb.imgH, rect)
        initialRadius.push(r)
        radius.push(r)
        syncPoints()
        if (points.length % 2 === 0) appendLength()
        invalidate()
        draw()
      }
      function appendLength() {
        const label = document.createElement("label"),
          input = document.createElement("input")
        label.textContent = `线 ${points.length / 2} 实测长度（mm） `
        input.type = "number"
        input.inputMode = "decimal"
        input.min = "0.001"
        input.step = "any"
        input.required = true
        input.className = "w-32 rounded-md border bg-background p-2"
        input.oninput = invalidate
        label.append(input)
        list.append(label)
        lengths.push(input)
      }
      undo.onclick = () => {
        if (!points.length) return
        if (points.length % 2 === 0) {
          lengths.pop()
          list.lastElementChild?.remove()
        }
        points.pop()
        originals.pop()
        initialRadius.pop()
        radius.pop()
        syncPoints()
        invalidate()
        draw()
      }
      type Issue = { index: number; kind: "over" | "worse" | "near"; end: number }
      function advise(issues: Issue[], angles: number[], fitWorse: boolean) {
        const next = el("sheetNextBtn"),
          verdict = el("sheetVerdict")
        const go = (message: string, label: string, action: () => void) => {
          verdict.textContent = message + " 未应用到图纸。"
          next.hidden = false
          next.textContent = label
          next.onclick = action
        }
        const focus = (node: HTMLElement) => {
          node.focus({ preventScroll: true })
          node.scrollIntoView({ block: "center" })
        }
        const conflict = issues.find((v) => v.kind === "over") ?? issues.find((v) => v.kind === "worse")
        if (conflict || fitWorse) {
          const reason = conflict
            ? `线 ${conflict.index + 1} ${conflict.kind === "over" ? "预览超限" : "偏差变大"}，请检查纸张编号和实测值。`
            : "角点拟合偏差增大，请检查标靶方向和实测值。"
          go(reason, "检查标靶尺寸", () => focus(fields[0].inputs[0]))
          return
        }
        const near = issues.find((v) => v.kind === "near")
        if (near) {
          go(`线 ${near.index + 1} 接近容差边界，建议重新点选。`, "放大复点", () => {
            lines.open = true
            fine.open = true
            select.selectedIndex = near.end
            detail()
            focus(lens)
          })
          return
        }
        const independent = angles?.some((a) => angles.some((b) => Math.abs(Math.sin(a - b)) >= 0.5))
        if (!lengths.length || !independent) {
          const full = points.length >= 8
          go(
            !lengths.length
              ? "还没有独立尺量，无法判断实际尺寸。"
              : full
                ? "核对线方向太近，请撤回最后一条并换个方向。"
                : "还需核对另一方向，建议选一条近似垂直的长边。",
            full ? "查看已选线" : "选择核对线",
            () => {
              lines.open = true
              draw()
              focus(full ? undo : photo)
            },
          )
          return
        }
        verdict.textContent = "所选核对线的预览偏差在容差内。仅供核对，未应用到图纸。"
      }
      function compare(values: number[][], angles: number[], pick: number[][][], issues: Issue[]) {
        if (!lengths.length) return "未选独立核对线，不能判断实际尺寸是否改善。"
        if (values.length !== lengths.length) throw Error("核对结果缺失。")
        const target = PlatePrecision.target
        return [
          `允许误差 ${target} mm · 按点选时的显示比例估算，最小半径为 1 个原片像素。仅反映选点影响，不含标定和尺量误差。`,
          ...lengths.map((input, i) => {
            const [a, b] = values[i],
              v = input.valueAsNumber
            if (!Number.isFinite(a) || !Number.isFinite(b)) throw Error("核对距离无效。 ")
            const x = Math.abs(a - v),
              y = Math.abs(b - v)
            const limits = pick?.[i]
            if (
              !limits ||
              limits.length !== 2 ||
              limits.some((pair) => pair.length !== 2 || pair.some((k) => !Number.isFinite(k) || k <= 0))
            )
              throw Error("缺少选点影响数据，请重新加载工作台。")
            const [[a0, a1], [b0, b1]] = limits,
              dx = a0 + a1,
              dy = b0 + b1
            const classify = (err: number, r: number) =>
              err - r > target ? "over" : err + r <= target ? "within" : "near"
            const before = classify(x, dx),
              after = classify(y, dy)
            const outcome =
              after === "near"
                ? "接近容差边界，请放大复点"
                : after === "over"
                  ? before === "within"
                    ? "新增超限"
                    : before === "over"
                      ? "仍超限"
                      : "预览超限，原值临界，请放大复点"
                  : before === "near"
                    ? "预览在容差内，原值临界，请放大复点"
                    : "预览在容差内"
            const change =
              y - dy > x + dx
                ? "变差"
                : x - dx > y + dy
                  ? "改善"
                  : Math.abs(y - x) < 1e-6
                    ? "不变"
                    : "变化可能受选点影响"
            const end = 2 * i + Number((after === "near" ? b1 : a1) > (after === "near" ? b0 : a0))
            if (after === "over") issues.push({ index: i, kind: "over", end })
            else if (y - dy > x + dx) issues.push({ index: i, kind: "worse", end })
            else if (after === "near" || before === "near") issues.push({ index: i, kind: "near", end })
            const ceil = (z: number) => (Math.ceil(z * 1000) / 1000).toFixed(3)
            return `线 ${i + 1} 实测 ${v} mm：标称 ${a.toFixed(3)} → 预览 ${b.toFixed(3)} mm；绝对偏差 ${x.toFixed(3)} → ${y.toFixed(3)} mm，${change} · ${outcome}。预览选点影响上限 ±${ceil(dy)} mm（起点 ${ceil(b0)}、终点 ${ceil(b1)}）。`
          }),
          lengths.length === 1
            ? "只核对了一条线，请再核对另一方向。"
            : angles?.some((a) => angles.some((b) => Math.abs(Math.sin(a - b)) >= 0.5))
              ? "已选不同方向，仍需确认点位与尺量对应。"
              : "核对线方向太接近，请增加一条接近垂直的长边。",
        ].join("\n")
      }
      function check() {
        const entries = []
        for (const { role, inputs, msg } of fields) {
          const [x, y] = inputs.map((i) => i.valueAsNumber)
          const valid = inputs.every((i) => i.validity.valid)
          const kx = x / width,
            ky = y / height
          const conflict = valid && Math.abs(ky / kx - 1) > 0.1
          const ok = valid && !conflict
          msg.textContent = ok
            ? `横向 ×${kx.toFixed(5)} · 纵向 ×${ky.toFixed(5)}`
            : conflict
              ? "横纵比例相差超过 10%，请检查方向和单位。"
              : inputs.some(
                    (i) => i.validity.badInput || i.validity.rangeOverflow || i.validity.rangeUnderflow,
                  )
                ? "请输入 1–1000 毫米之间的数值。"
                : "请填全横向和纵向中心距。"
          if (ok) entries.push({ role, xMm: x, yMm: y })
        }
        save.disabled = entries.length !== fields.length
        preview.disabled = save.disabled
        remember.disabled = save.disabled
        status.textContent = `已核对 ${entries.length}/${fields.length} 张 · 未应用到图纸`
        return entries
      }
      for (const f of fields)
        for (const input of f.inputs)
          input.oninput = () => {
            invalidate()
            memory.textContent = forget.hidden
              ? "尚未记住本次输入。"
              : "修改尚未记住，保存项目仍保留上次记录。"
            check()
          }
      check()
      preview.onclick = () => {
        const sheets = check()
        if (preview.disabled) return
        invalidate()
        output.hidden = false
        try {
          if (points.length % 2 || lengths.some((i) => !i.validity.valid)) {
            lines.open = true
            throw Error("请选完两个端点并填写正数长度，或撤回未完成的点。 ")
          }
          const checks = lengths.map((_, i) => points.slice(i * 2, i * 2 + 2))
          if (!window.wasm_bindgen.preview_sheet_xy) throw Error("当前引擎不支持预览，请重新打开新版工作台。")
          const result = JSON.parse(
            window.wasm_bindgen.preview_sheet_xy(
              JSON.stringify({
                format: fmt,
                sheets,
                markers: res.markers,
                checks,
                radii: lengths.map((_, i) => radius.slice(i * 2, i * 2 + 2)),
              }),
            ),
          )
          if (!result.ok) throw Error(result.error || "预览失败，请核对标靶。")
          if (![result.x, result.y, result.before, result.after].every(Number.isFinite))
            throw Error("预览数据无效。")
          const issues: Issue[] = []
          el("sheetBreakdown").textContent =
            `参考纸 ${result.reference} 附近，原标称 100 mm：横向变为 ${result.x.toFixed(3)} mm，纵向变为 ${result.y.toFixed(3)} mm。角点拟合偏差 ${result.before.toFixed(3)} → ${result.after.toFixed(3)} px。${result.after > result.before + 0.001 ? "偏差增大，请复核输入。" : ""}仅比较纸距，不含镜头校正，不是样板尺寸或精度验收。未应用。\n${compare(result.checks ?? [], result.directions, result.pick, issues)}`
          const conflict = sheetConflict(res, result.planes)
          if (result.planes) setupPair(result.planes)
          el("sheetNumbers").hidden = false
          advise(issues, result.directions, result.after > result.before + 0.001)
          const directions: number[] = result.directions ?? []
          if (
            !conflict &&
            !issues.length &&
            result.after <= result.before + 0.001 &&
            directions.length === lengths.length &&
            directions.some((a) => directions.some((b) => Math.abs(Math.sin(a - b)) >= 0.5))
          ) {
            const remembered = () => {
              if (!file) return false
              const draft = review.sheetDraft(file)
              return (
                draft?.format === fmt &&
                draft.sheets.length === sheets.length &&
                sheets.every((s) =>
                  draft.sheets.some((d) => d.role === s.role && s.xMm === d.xMm && s.yMm === d.yMm),
                )
              )
            }
            if (remembered())
              prepareCopy(res, result.planes, remembered, {
                version: 1,
                width: wb.imgW,
                height: wb.imgH,
                lines: lengths.map((field, i) => ({
                  a: points[2 * i],
                  b: points[2 * i + 1],
                  radii: [radius[2 * i], radius[2 * i + 1]],
                  mm: field.valueAsNumber,
                })),
              })
            else el("sheetVerdict").textContent += " 要生成独立副本，请记住本图纸距后再预览。"
          }
          if (conflict) {
            const verdict = el("sheetVerdict")
            verdict.textContent = `仅供对照：${conflict} ${verdict.textContent}`
          }
        } catch (e) {
          el("sheetVerdict").textContent = (e instanceof Error ? e.message : "无法预览。") + " 原图未变。"
        }
      }
      const file = wb.sourceFile
      if (!file) return
      const stored = review.sheetDraft(file)
      const write = (draft?: import("./batch-review.ts").SheetDraft) => {
        if (wb.res !== res || window.PlateStudio.busy() || !review.rememberSheet(file, draft)) {
          memory.textContent = "照片或任务已变化，请稍后重试。"
          return
        }
        invalidate()
        forget.hidden = !draft
        memory.textContent = draft
          ? "已记住，保存项目后可恢复。未应用到图纸。"
          : "已移除，重新保存项目后生效。"
      }
      remember.onclick = () => {
        const entries = check()
        if (!remember.disabled) write({ version: 1, applied: false, format: fmt, sheets: entries })
      }
      forget.onclick = () => write()
      if (stored) {
        forget.hidden = false
        if (
          stored.format !== fmt ||
          stored.sheets.length !== fields.length ||
          fields.some((f) => !stored.sheets.some((s) => s.role === f.role))
        )
          memory.textContent = "记录与当前版式或编号不同，未填入。请按原片重新核对。"
        else {
          for (const f of fields) {
            const s = stored.sheets.find((s) => s.role === f.role)!
            f.inputs[0].value = String(s.xMm)
            f.inputs[1].value = String(s.yMm)
          }
          memory.textContent = "已恢复本图纸距，按原片角标重新预览。未应用到图纸。"
          const savedCopy = review.copyInput(file)
          if (savedCopy && savedCopy.width === wb.imgW && savedCopy.height === wb.imgH) {
            for (const line of savedCopy.lines) {
              for (const [i, p] of [line.a, line.b].entries()) {
                points.push([...p])
                originals.push([...p])
                radius.push(line.radii[i])
                initialRadius.push(line.radii[i])
              }
              appendLength()
              lengths.at(-1)!.value = String(line.mm)
            }
            syncPoints()
            memory.textContent = "已从副本恢复核对线和纸距。请检查重算结果后生成校正副本；常规导出仍为原图。"
          }
          check()
          preview.click()
        }
      }
      save.onclick = () => {
        const sheets = check()
        if (save.disabled) return
        const a = document.createElement("a")
        a.download = "plate-sheet-check.json"
        a.href = URL.createObjectURL(
          new Blob([JSON.stringify({ version: 1, applied: false, format: fmt, sheets }, null, 2)], {
            type: "application/json",
          }),
        )
        a.click()
        setTimeout(() => URL.revokeObjectURL(a.href), 30000)
      }
    }
  }
  function quickGuide(res: Analysis) {
    const btn = el("quickReviewBtn"),
      guide = el("quickGuide"),
      scale = res.printScale
    const multi = res.multitarget?.sheets?.length !== 1
    const stale = !!scale && scale.mode !== scaleMode()
    const needsScale = !multi && (stale || scale?.approximate || scale?.classification === "ambiguous")
    const incomplete = !PlatePrecision.closed(wb)
    const uncorrected = multi && scale?.mode.startsWith("measured:")
    const action = stale ? "重新标定" : needsScale ? "核对打印比例" : incomplete ? "点选样板" : "核对尺寸"
    btn.textContent = action
    guide.textContent = stale
      ? "设置已更改，当前图仍使用原比例。"
      : needsScale
        ? "打印比例不确定。请量一下标靶横、纵中心距，再重新标定。"
        : (uncorrected ? "多靶未应用单纸实测比例。" : "") +
          (incomplete
            ? "外框还没闭合。点选样板内部，或手动画出缺边。"
            : "已摊平。先核对一条横边和一条纵边，再导出图纸。")
    btn.onclick = () => {
      if (stale) {
        el("wbRedetectTopBtn").click()
        return
      }
      if (needsScale) {
        const pane = el("wbCalibration")
        pane.open = true
        const field = el("printMode")
        field.focus()
        pane.scrollIntoView({ block: "center" })
        return
      }
      if (incomplete) {
        document.querySelector<HTMLButtonElement>("[data-tool=template]")?.click()
        el("wbStage").scrollIntoView({ block: "center" })
        return
      }
      const details = document.getElementById("dimensionCheck") as HTMLDetailsElement
      details.open = true
      details.querySelector("summary")?.focus()
      details.scrollIntoView({ block: "center" })
    }
  }
  function showCompleted(res: Analysis, elapsed: number, measure: Measure) {
    quickGuide(res)
    const risk = precisionRiskLevel(res)
    const warning =
      risk === "high"
        ? " · 精度损失可能较大"
        : measure.caution
          ? " · 参考风险超过目标"
          : measure.over
            ? " · 超过要求"
            : measure.near
              ? " · 达到上限"
              : measure.reasons.length || measure.estimate === null || risk === "medium"
                ? " · 请复核"
                : ""
    const kind = { none: "success", medium: "warn", high: "error", unknown: "info" }[measure.level]
    const node = el("photoFeedback")
    setFeedback(
      node,
      `${elapsed === 0 ? "已恢复本批次结果" : `识别完成 · 已摊平至工作台 · ${Math.round(elapsed)} ms`}${warning} · ${measure.short}`,
      kind,
    )
    node.dataset.completed = "true"
  }
  function renderPhotoMessages(summary: Summary) {
    var res = summary.res
    var box = el("photoMessages")
    box.innerHTML = ""
    var card = el("resultCard")
    card.hidden = false
    var badge = el("resultBadge")
    var grid = el("resultGrid")
    const fields = document.createDocumentFragment()
    summary.rows.forEach(function (r) {
      var d = document.createElement("div")
      var k = document.createElement("div")
      k.className = "result-k"
      k.textContent = r[0]
      var v = document.createElement("div")
      v.className = "result-v"
      v.textContent = r[1]
      if (r[2])
        v.style.color = r[2] === "err" ? "var(--err-ink)" : r[2] === "warn" ? "var(--warn-ink)" : "inherit"
      d.appendChild(k)
      d.appendChild(v)
      fields.appendChild(d)
    })
    grid.replaceChildren(fields)
    var notes = []
    var level = "ok"
    if (res.layout_error || res.multitarget_error) {
      level = "err"
      if (res.layout_error) notes.push("布局/角标识别失败：" + res.layout_error)
      if (res.multitarget_error) notes.push("联合求解失败：" + res.multitarget_error)
    } else if (!res.paper || summary.paper.ambiguous) {
      level = "warn"
    }
    var risk = precisionRiskLevel(res)
    if (risk === "high") {
      level = "warn"
      var sc = res.selfcal
      var reasons = [
        "自动识别已成功，标靶规格、角标与摊平结果均正常输出；但当前条件下几何残差偏高，精度损失可能比较大，mm 结果仅作参考，不宜直接作为 2 mm 计量验收结论。",
      ]
      if (sc && sc.mismatch_reasons && sc.mismatch_reasons.length) {
        reasons = reasons.concat(sc.mismatch_reasons)
      } else if (res.mismatch_assessment && res.mismatch_assessment.reason) {
        reasons.push(res.mismatch_assessment.reason)
      }
      var fdesc0 = el("focalSource") ? el("focalSource").textContent : "自动焦距先验"
      var metrics =
        "原始 RMS " +
        (sc && sc.rms_raw_px != null ? fmtNum(sc.rms_raw_px, 3) : "—") +
        " px → 校正 " +
        (sc ? fmtNum(sc.rms_px, 3) : "—") +
        " px · 角点噪声下限 " +
        (sc && sc.noise_floor_px != null ? fmtNum(sc.noise_floor_px, 3) : "—") +
        " px · " +
        (sc ? sc.model : "未自标定") +
        " · " +
        fdesc0
      var steps = [
        "① 校准焦距先验：展开「高级参数」，按照片 EXIF 的 35mm 等效焦距换算 f_px = f35 ÷ 36 × 图宽（例如 24 mm、4096 px 宽 → 2731）；无 EXIF 时先用 0.77 × 图宽，可调整后点「重绘识别」对比。k1 触及搜索边界时优先核对此项。",
        "② 检查标靶共面：使用整张黑白标靶平整贴在同一硬平面上，纸+胶总厚度推荐 ≤0.20 mm（上限 0.44 mm），四角压实无翘边；被测外框/内线必须与标靶同面，避免跨板厚视差。",
        "③ 改善拍摄条件：用手机主摄 1×（勿用超广角/数码变焦），光线均匀无反光、对焦清晰无运动模糊，避免滚动快门（关闭运动模式/连拍）；让 16 个角标全部入镜且角标边长 ≥36 px。",
        "④ 已知镜头配置可核对：若已标定该镜头，检查 k1/k2/p 系数是否合理（手机主摄 k1 通常 −0.05～−0.20）；改善后点「重绘识别」或重新拖入照片即可刷新精度评估。",
      ]
      if (res.selfcal_error) {
        steps.push(
          "⑤ 自标定未执行：" +
            res.selfcal_error +
            "；畸变自标定需 S4 四角 4 页标靶整套完整入镜，可在「标靶纸张规格」主按钮右侧下拉下载「下载多标靶套 PDF（4 页 · S4）」。",
        )
      }
      addGuideBox(
        box,
        "识别成功 · 当前条件下精度损失可能较大",
        "warn",
        metrics,
        reasons,
        steps,
        "当前识别与摊平结果可继续使用；若要满足 2 mm 计量验收，请按上述建议改善条件后复测。",
        true,
      )
    }
    if (res.selfcal_error && risk !== "high") notes.push("自标定提示：" + res.selfcal_error)
    var measure = summary.measure
    el("precisionSummary").textContent = measure.text
    renderOutline()
    if (el("photoFeedback").dataset.completed && wb.lastSummaryArgs?.res === res)
      showCompleted(res, wb.lastSummaryArgs.elapsed, measure)
    if (res.printScale)
      el("scaleNote").textContent = PlatePrintScale.describe(res.printScale) + "。修改后点重新标定。"
    notes.push.apply(notes, measure.reasons)
    if (!res.printScale?.approximate && summary.paper.format && summary.paper.format !== state.selected) {
      notes.push(
        "照片识别为 " +
          summary.paper.format +
          "，当前下载选择为 " +
          state.selected +
          "；请按实际打印规格下载标靶。",
      )
      if (level === "ok") level = "warn"
    }
    var brief = el("resultBrief")
    function manualCount(k: Group) {
      return wb.segments[k].reduce(function (n, s) {
        return n + Math.max(0, s.points.length - 1) + (s.closed ? 1 : 0)
      }, 0)
    }
    var severity = { high: "high", medium: "warn", unknown: "unknown", none: "ok" }[measure.level]
    if (brief) {
      brief.dataset.risk = severity
      const size = currentModel.complete
        ? `外框已闭合 · ${currentModel.sorted.length} 个轮廓` +
          (wb.auto.sizeMm && currentModel.sorted.length === 1 && !manualCount("outer")
            ? " · " + wb.auto.sizeMm.map((x) => x.toFixed(1)).join(" × ") + " mm"
            : "")
        : currentModel.graph.issues.join("；") || "未绘制外框 · 可单独调整线段"
      brief.textContent =
        size +
        " · 外框 " +
        (wb.auto.outer.length + manualCount("outer")) +
        " 边 · 内线 " +
        (wb.auto.inner.length + manualCount("inner")) +
        " 条"
    }
    setPill(badge, { high: "err", warn: "warn", unknown: "info", ok: "ok" }[severity] || "info")
    badge.textContent =
      "识别完成 · " +
      (measure.over
        ? "超过要求"
        : {
            high: "高风险",
            warn: "达到上限",
            unknown: measure.reference !== null ? "参考值待核对" : "需补充信息",
            ok: "估值在目标内",
          }[severity] || "info")
    el("resultNote").textContent = "用户目标仅用于复核；工程验收仍按最大绝对误差 2 mm，需独立实测。"
    notes.forEach(function (n) {
      addMessage(box, n, level === "err" ? "err" : "warn")
    })
  }

  // ===== 性能：复用解码 canvas，避免批量识别时反复分配 48MB 缓冲 =====
  let frameCanvas: HTMLCanvasElement | null = null,
    frameCtx: CanvasRenderingContext2D | null = null
  function getFrameCtx(w: number, h: number) {
    if (!frameCanvas) {
      frameCanvas = document.createElement("canvas")
      frameCtx = frameCanvas.getContext("2d", { willReadFrequently: true })
    }
    if (frameCanvas.width !== w || frameCanvas.height !== h) {
      frameCanvas.width = w
      frameCanvas.height = h
    }
    if (!frameCtx) throw Error("无法初始化图像解码画布")
    return frameCtx
  }
  async function loadBitmap(file: File): Promise<BitmapSource> {
    if (typeof createImageBitmap === "function") return createImageBitmap(file)
    var url = URL.createObjectURL(file)
    try {
      return await new Promise<HTMLImageElement>(function (resolve, reject) {
        var im = new Image()
        im.onload = function () {
          resolve(im)
        }
        im.onerror = function () {
          reject(new Error("图片解码失败，请换一张照片"))
        }
        im.src = url
      })
    } finally {
      setTimeout(function () {
        URL.revokeObjectURL(url)
      }, 15000)
    }
  }
  // 纯 JS JPEG EXIF 解析：读取 FocalLengthIn35mmFilm（0xA405）换算 f_px；无外部依赖
  async function parseExifFocal(file: File, width: number) {
    if (!file || typeof DataView === "undefined") return null
    try {
      var buf = await file.slice(0, 256 * 1024).arrayBuffer()
      var dv = new DataView(buf)
      if (dv.byteLength < 12 || dv.getUint16(0, false) !== 0xffd8) return null
      var off = 2
      while (off + 4 < dv.byteLength) {
        if (dv.getUint8(off) !== 0xff) {
          off++
          continue
        }
        var marker = dv.getUint8(off + 1)
        if (marker === 0xda || marker === 0xd9) break // SOS / EOI
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2
          continue
        }
        var len = dv.getUint16(off + 2, false)
        if (len < 2 || off + 2 + len > dv.byteLength) break
        if (marker === 0xe1 && off + 12 < dv.byteLength) {
          if (dv.getUint32(off + 4, false) !== 0x45786966 || dv.getUint16(off + 8, false) !== 0x0000) {
            off += 2 + len
            continue
          }
          var tiff = off + 10
          var le = dv.getUint16(tiff, false) === 0x4949
          if (dv.getUint16(tiff + 2, le) !== 0x002a) return null
          var ifd0 = tiff + dv.getUint32(tiff + 4, le)
          var exifIfd = null
          function readIfdEntries(pos: number) {
            const n = dv.getUint16(pos, le),
              out: Record<number, { type: number; count: number; off: number }> = {}
            for (var i = 0; i < n; i++) {
              var e = pos + 2 + i * 12
              if (e + 12 > dv.byteLength) break
              out[dv.getUint16(e, le)] = {
                type: dv.getUint16(e + 2, le),
                count: dv.getUint32(e + 4, le),
                off: e + 8,
              }
            }
            return out
          }
          var e0 = readIfdEntries(ifd0)
          if (e0[0x8769]) exifIfd = tiff + dv.getUint32(e0[0x8769].off, le)
          if (exifIfd == null || exifIfd + 2 > dv.byteLength) return null
          var ee = readIfdEntries(exifIfd)
          var f35 = null
          if (ee[0xa405]) {
            var t = ee[0xa405].type,
              p = ee[0xa405].off
            f35 = t === 3 ? dv.getUint16(p, le) : t === 4 ? dv.getUint32(p, le) : null
          }
          if (f35 && f35 >= 10 && f35 <= 300) {
            return { f_px: Math.round((f35 / 36.0) * width), f35: f35, source: "EXIF " + f35 + "mm 等效" }
          }
          return null
        }
        off += 2 + len
      }
    } catch (e) {
      return null
    }
    return null
  }
  async function prepareFocal(file: File) {
    var src = await loadBitmap(file)
    var w = src.width || src.naturalWidth || 0,
      h = src.height || src.naturalHeight || 0
    var focal = validateFocal(el("focalPx") ? el("focalPx").value : "")
    var source = "手动填写"
    if (!state.focalManual) {
      var ex = await parseExifFocal(file, w)
      var f = ex ? ex.f_px : Math.round((0.77 * w) / 10) * 10
      focal = { ok: true, value: f }
      source = ex ? ex.source : "默认主摄先验 0.77×W"
      if (el("focalPx")) {
        el("focalPx").value = String(f)
        el("focalSource").textContent = source + " → f_px=" + f
      }
    } else if (el("focalSource")) {
      el("focalSource").textContent = "手动填写 → f_px=" + (focal.value == null ? "未填" : focal.value)
    }
    return {
      bitmap: src,
      width: w,
      height: h,
      focalValue: focal.ok ? focal.value : null,
      focalError: focal.ok ? null : focal.error,
      source: source,
    }
  }
  function scaleMode() {
    var mode = el("printMode").value
    return mode === "measured"
      ? "measured:" +
          Number(el("printedSpan").value) +
          (el("printedSpanY").value ? ":" + Number(el("printedSpanY").value) : "")
      : mode
  }
  function setScaleMode(value: string) {
    var parts = String(value || "auto").split(":")
    el("printMode").value = parts[0]
    if (parts[0] === "measured" && el("printedSpanY").value !== (parts[2] || ""))
      el("printedSpanY").value = parts[2] || ""
    el("spanField").hidden = parts[0] !== "measured"
    if (parts[1] && Number(parts[1]) > 0 && Number(el("printedSpan").value) !== Number(parts[1]))
      el("printedSpan").value = parts[1]
  }
  function finishDraft() {
    if (wb.active.length) wbEndSegment(true, false)
  }
  function calibrationFrame(res: Analysis, width: number, height: number): Frame {
    const sheets = res.multitarget?.sheets
    if (
      !res.ok ||
      sheets?.length !== 1 ||
      res.paper?.ambiguous ||
      !res.paper?.format ||
      sheets[0].rotation_ambiguous ||
      res.markers?.length !== 4
    )
      throw Error("预标定需要同一张纸的四枚完整角标和明确纸型")
    return {
      width,
      height,
      markers: res.markers,
      format: res.paper.format,
      shift: sheets[0].cyclic_shift ?? 0,
    }
  }
  async function analyzeBoard(file: File): Promise<Frame> {
    if (file.size > 80 * 1024 * 1024) throw Error("单张照片超过 80 MiB")
    const engine = await ensureWasm(),
      bitmap = await loadBitmap(file)
    const width = bitmap.width,
      height = bitmap.height
    if (width * height > 50000000) {
      bitmap.close?.()
      throw Error("标定图像过大")
    }
    const out = await decodeAndAnalyze(file, engine, null, bitmap, null, true)
    try {
      return calibrationFrame(out.result, width, height)
    } finally {
      out.bitmap.close?.()
    }
  }
  async function decodeAndAnalyze(
    file: File,
    wasm: Engine,
    focalValue: number | null,
    preBitmap?: BitmapSource,
    profile: CameraProfile | null = selectedCamera(),
    boardOnly = false,
    ticket?: number,
  ): Promise<Result> {
    var src = preBitmap || (await loadBitmap(file))
    var w = src.width || src.naturalWidth || 0,
      h = src.height || src.naturalHeight || 0
    var ctx = getFrameCtx(w, h)
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(src, 0, 0)
    var rgba = ctx.getImageData(0, 0, w, h).data
    const mode = typeof document === "undefined" ? "native" : scaleMode()
    // Worker 传输像素后原缓冲会脱离；失败时从本次源图重建，禁止借用下一张图的像素。
    const restore = () => {
      const buffer = getFrameCtx(w, h)
      buffer.clearRect(0, 0, w, h)
      buffer.drawImage(src, 0, 0)
      return buffer.getImageData(0, 0, w, h).data
    }
    const t0 = performance.now()
    let frame
    try {
      frame = await scanFrame(
        rgba,
        w,
        h,
        focalValue,
        (data) => wasm.analyze_rgba(data, w, h, focalValue),
        restore,
        ticket === undefined ? undefined : ticket === photoTicket ? photoScan.signal : AbortSignal.abort(),
      )
    } catch (e) {
      src.close?.()
      throw e
    }
    const res: Analysis = JSON.parse(frame.json)
    if (!boardOnly && res.ok && res.multitarget && !res.multitarget_error) {
      try {
        if (profile && res.multitarget.sheets.length === 1) {
          res.cameraFit = applyCamera(calibrationFrame(res, w, h), profile)
          res.cameraProfile = profile
        }
        res.printScale = PlatePrintScale.calibrate(res, mode, (bounds?: Bounds) =>
          PlateTemplateExtract.rectify({
            sourceCanvas: ctx.canvas,
            data: frame.rgba,
            H: res.cameraFit?.H || res.selfcal?.solution?.plane_to_image || res.multitarget.plane_to_image,
            cam: res.cameraProfile ?? res.selfcal?.camera,
            dist: res.cameraProfile ?? res.selfcal?.coefficients,
            bounds: bounds || { minX: -45, minY: -45, maxX: 345, maxY: 465 },
            mmPerPx: 1,
            maxSide: 540,
          }),
        )
        if (
          res.accuracy &&
          res.printScale &&
          (res.printScale.factor !== 1 || (res.printScale.factorY ?? 1) !== 1 || res.printScale.approximate)
        ) {
          // 保留 WASM 在名义坐标系中的估值，按实际比例换算为单独的几何参考。
          res.accuracy.print_warning = res.printScale.approximate
            ? "纸边推算比例，请实测中心距复核"
            : "实测比例已用于几何估计，请另行复核真实尺寸"
        }
      } catch (e) {
        src.close?.()
        throw e
      }
    }
    var elapsed = performance.now() - t0

    const output: Result = { result: res, elapsedMs: elapsed, bitmap: src, width: w, height: h }
    if (
      ticket !== undefined &&
      ticket === photoTicket &&
      res.ok &&
      !res.layout_error &&
      !res.multitarget_error &&
      res.multitarget?.plane_to_image &&
      !(wb.sourceFile === file && wb.auto.modified)
    ) {
      const H = res.cameraFit?.H ?? res.selfcal?.solution?.plane_to_image ?? res.multitarget.plane_to_image,
        cam = res.cameraProfile ?? res.selfcal?.camera,
        dist = res.cameraProfile ?? res.selfcal?.coefficients
      const start = beginPhase()
      output.packet = await extractTemplate(
        {
          width: w,
          height: h,
          rgba: frame.rgba,
          H,
          cam,
          dist,
          res: { markers: res.markers },
          sheets: buildSheets(res),
          imagePlaneBounds: imageFootprint(H, w, h, cam, dist).imagePlaneBounds,
        },
        start !== undefined,
        file.type === "image/jpeg",
        templateModule(),
      )
      if (output.packet) endPhase("extractWorker", start)
    }
    return output
  }
  function setBatchBar(show: boolean, text?: string, pct?: number) {
    var bar = el("wbBatchBar")
    bar.hidden = !show
    if (text) el("wbBatchText").textContent = text
    if (typeof pct === "number") el("wbBatchProgress").style.width = pct.toFixed(1) + "%"
  }
  let review: ReturnType<typeof createPlateReview>,
    batchAbort: AbortController | null = null
  async function analyzeBatch(
    files: ArrayLike<File>,
    opts?: {
      focalValue?: number | null
      onResult?: (out: Result, i: number) => void | Promise<void>
      onError?: (e: unknown, file: File, i: number) => void
    },
  ) {
    opts = opts || {}
    const list = Array.from(files)
    var ac = new AbortController()
    batchAbort = ac
    var okCount = 0,
      failCount = 0
    var wasm: Engine | undefined = await ensureWasm()
    for (var i = 0; i < list.length; i++) {
      if (ac.signal.aborted) break
      setBatchBar(
        true,
        "批量识别 " + (i + 1) + " / " + list.length + "：" + list[i].name,
        (i / list.length) * 100,
      )
      var prep = null
      try {
        prep = await prepareFocal(list[i])
        if (prep.focalError) throw new Error(prep.focalError)
        var fv = opts.focalValue === undefined ? prep.focalValue : opts.focalValue
        var out = await decodeAndAnalyze(list[i], wasm, fv, prep.bitmap)
        okCount++
        if (opts.onResult) await opts.onResult(out, i)
      } catch (e) {
        if (prep && prep.bitmap && prep.bitmap.close) prep.bitmap.close()
        failCount++
        if (opts.onError) opts.onError(e, list[i], i)
      }
      await new Promise(function (r) {
        setTimeout(r, 0)
      })
    }
    setBatchBar(
      true,
      "批量完成：" + okCount + " 成功 / " + failCount + " 失败（共 " + list.length + " 张）",
      100,
    )
    setTimeout(function () {
      if (batchAbort === ac) setBatchBar(false)
    }, 4000)
    batchAbort = null
    return { total: list.length, ok: okCount, failed: failCount }
  }

  // ===== 摊平工作台：WebGL2 实时透视矫正 + D1 同源去畸变 =====
  var VS =
    "#version 300 es\nlayout(location=0) in vec2 a_unit;\nuniform vec2 u_canvas,u_rect,u_size;\nout vec2 v_px;\nvoid main(){v_px=u_rect+a_unit*u_size;vec2 ndc=(v_px/u_canvas)*2.0-1.0;gl_Position=vec4(ndc.x,-ndc.y,0.0,1.0);}"
  var FS = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_px;",
    "out vec4 outColor;",
    "uniform sampler2D u_tex;",
    "uniform vec2 u_center,u_view_center,u_img;",
    "uniform float u_scale,u_theta;",
    "uniform mat3 u_h;",
    "uniform int u_use_dist;",
    "uniform vec4 u_cam,u_dist,u_crop;",
    "uniform int u_crop_only;",
    "vec3 bg(vec2 p){float c=mod(floor(p.x/14.0)+floor(p.y/14.0),2.0);return mix(vec3(0.902,0.916,0.933),vec3(0.945,0.955,0.965),c);}",
    "void main(){",
    "  vec2 d=(v_px-u_center)/u_scale;",
    "  float c=cos(u_theta),s=sin(u_theta);",
    "  vec2 plane=u_view_center+vec2(c*d.x+s*d.y,-s*d.x+c*d.y);",
    "  vec3 ph=u_h*vec3(plane,1.0);",
    "  bool bad=ph.z<=1e-9;",
    "  vec2 uv=ph.xy/max(ph.z,1e-9);",
    "  if(u_use_dist==1){",
    "    vec2 n=(uv-u_cam.zw)/u_cam.xy;",
    "    float r2=dot(n,n);",
    "    float radial=1.0+u_dist.x*r2+u_dist.y*r2*r2;",
    "    vec2 nd=n*radial+vec2(2.0*u_dist.z*n.x*n.y+u_dist.w*(r2+2.0*n.x*n.x),u_dist.z*(r2+2.0*n.y*n.y)+2.0*u_dist.w*n.x*n.y);",
    "    uv=u_cam.xy*nd+u_cam.zw;",
    "  }",
    "  vec2 t=uv/u_img;",
    "  if(bad||t.x<0.0||t.x>1.0||t.y<0.0||t.y>1.0){outColor=vec4(bg(v_px),1.0);return;}",
    "  vec4 col=texture(u_tex,t);",
    "  bool hasCrop=u_crop.z>u_crop.x&&u_crop.w>u_crop.y;",
    "  bool inCrop=!hasCrop||(plane.x>=u_crop.x&&plane.x<=u_crop.z&&plane.y>=u_crop.y&&plane.y<=u_crop.w);",
    "  if(!inCrop){",
    "    if(u_crop_only==1){outColor=vec4(0.15,0.18,0.23,1.0);return;}",
    "    col.rgb=mix(col.rgb,vec3(0.82,0.86,0.91),0.84);",
    "  }",
    "  outColor=col;",
    "}",
  ].join("\n")

  function wbInitGL() {
    if (wb.ready) return true
    var canvas = el("wbGlCanvas"),
      overlay = el("wbOverlayCanvas")
    const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true })
    if (!gl) {
      setFeedback(el("wbFeedback"), "当前浏览器不支持 WebGL2，无法启用实时摊平工作台。", "error")
      return false
    }
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)
      if (!sh) throw Error("着色器创建失败")
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS))
        throw new Error(gl.getShaderInfoLog(sh) ?? "顶点着色器错误")
      return sh
    }
    const prog = gl.createProgram()
    if (!prog) throw Error("WebGL 初始化失败")
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS))
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS))
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(prog) ?? "GL 链接失败")
    gl.useProgram(prog)
    var buf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    var tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    ;[
      "u_canvas",
      "u_rect",
      "u_size",
      "u_center",
      "u_view_center",
      "u_img",
      "u_scale",
      "u_theta",
      "u_h",
      "u_use_dist",
      "u_cam",
      "u_dist",
      "u_crop",
      "u_crop_only",
    ].forEach(function (k) {
      wb.uni[k] = gl.getUniformLocation(prog, k)
    })
    wb.gl = gl
    wb.prog = prog
    wb.buf = buf
    wb.tex = tex
    wb.glCanvas = canvas
    wb.overlay = overlay
    wb.ctx = overlay.getContext("2d")!
    wb.ready = true
    wbResize()
    return true
  }
  function wbResize() {
    if (!wb.ready || !wb.glCanvas || !wb.overlay) return
    var stage = el("wbStage")
    wb.cssW = Math.max(200, stage.clientWidth)
    wb.cssH = Math.max(200, stage.clientHeight)
    wb.dpr = Math.min(window.devicePixelRatio || 1, 2)
    var pw = Math.round(wb.cssW * wb.dpr),
      ph = Math.round(wb.cssH * wb.dpr)
    if (wb.glCanvas.width !== pw || wb.glCanvas.height !== ph) {
      wb.glCanvas.width = pw
      wb.glCanvas.height = ph
      wb.overlay.width = pw
      wb.overlay.height = ph
    }
    wbRender()
  }
  // 与 plate-core::distortion::undistort_px 同源的不动点逆畸变（供原图足迹计算）
  function wbUndistortPx(u: number, v: number, cam?: Camera | null, d?: Lens | null): Pt {
    if (!cam || !d) return [u, v]
    var xd = (u - cam.cx) / cam.fx,
      yd = (v - cam.cy) / cam.fy
    var xu = xd,
      yu = yd
    for (var it = 0; it < 14; it++) {
      var r2 = xu * xu + yu * yu
      var rad = 1 + (d.k1 || 0) * r2 + (d.k2 || 0) * r2 * r2
      if (!isFinite(rad) || Math.abs(rad) < 1e-9) break
      var dx = 2 * (d.p1 || 0) * xu * yu + (d.p2 || 0) * (r2 + 2 * xu * xu)
      var dy = (d.p1 || 0) * (r2 + 2 * yu * yu) + 2 * (d.p2 || 0) * xu * yu
      xu = (xd - dx) / rad
      yu = (yd - dy) / rad
    }
    return [xu * cam.fx + cam.cx, yu * cam.fy + cam.cy]
  }
  function inv3(m: number[][]) {
    var a = m[0][0],
      b = m[0][1],
      c = m[0][2],
      d = m[1][0],
      e = m[1][1],
      f = m[1][2],
      g = m[2][0],
      h = m[2][1],
      i = m[2][2]
    var A = e * i - f * h,
      B = f * g - d * i,
      C = d * h - e * g
    var det = a * A + b * B + c * C
    if (!isFinite(det) || Math.abs(det) < 1e-12) return null
    return [
      [A / det, (c * h - b * i) / det, (b * f - c * e) / det],
      [B / det, (a * i - c * g) / det, (c * d - a * f) / det],
      [C / det, (b * g - a * h) / det, (a * e - b * d) / det],
    ]
  }
  function loupeView(lr: Area) {
    // 以当前视图重新反投影鼠标，不为填满镜框而偏移采样中心。
    var center = wb.mouseInside && wb.mousePx ? screenToPlane(wb.mousePx) : wb.mousePlane || wb.viewCenter
    return { center: center, zoom: wb.loupeZoom, clamped: false, safe: wb.imageHull || null }
  }
  function imageFootprint(
    H: number[][] | null,
    w: number,
    h: number,
    cam?: Camera | null,
    dist?: Lens | null,
  ) {
    let imageHull: Pt[] | null = null,
      imagePlaneBounds: Bounds | null = null
    if (H) {
      const Hi = inv3(H)
      if (Hi) {
        // 原图边界在平面中的精确足迹：先逆畸变（若有 D1），再经 H⁻¹ 映射；
        // 每边取 5 点以覆盖桶形/枕形畸变导致的弯曲边界，供放大镜安全区收缩使用
        var border = []
        for (var bi = 0; bi < 5; bi++) {
          var t = bi / 4
          border.push([t * w, 0], [w, t * h], [(1 - t) * w, h], [0, (1 - t) * h])
        }
        var cs = border
          .map(function (pt): Pt {
            var u = wbUndistortPx(pt[0], pt[1], cam, dist)
            var z = Hi[2][0] * u[0] + Hi[2][1] * u[1] + Hi[2][2]
            return [
              (Hi[0][0] * u[0] + Hi[0][1] * u[1] + Hi[0][2]) / z,
              (Hi[1][0] * u[0] + Hi[1][1] * u[1] + Hi[1][2]) / z,
            ]
          })
          .filter(function (p) {
            return isFinite(p[0]) && isFinite(p[1])
          })
        if (cs.length >= 3) {
          imageHull = convexHull(cs)
          imagePlaneBounds = {
            minX: Math.min.apply(
              null,
              cs.map(function (p) {
                return p[0]
              }),
            ),
            maxX: Math.max.apply(
              null,
              cs.map(function (p) {
                return p[0]
              }),
            ),
            minY: Math.min.apply(
              null,
              cs.map(function (p) {
                return p[1]
              }),
            ),
            maxY: Math.max.apply(
              null,
              cs.map(function (p) {
                return p[1]
              }),
            ),
          }
        }
      }
    }
    return { imageHull, imagePlaneBounds }
  }
  function planeH() {
    if (wb.res?.cameraFit) return wb.res.cameraFit.H
    if (wb.res && wb.res.selfcal && wb.res.selfcal.solution && wb.res.selfcal.solution.plane_to_image)
      return wb.res.selfcal.solution.plane_to_image
    return wb.res && wb.res.multitarget ? wb.res.multitarget.plane_to_image : null
  }
  function buildSheets(res: Analysis) {
    var fmt = (res.paper && res.paper.format) || "A4"
    var g = FORMATS[fmt] || FORMATS.A4
    const w = g.page_w_mm,
      h = g.page_h_mm,
      out: Pt[][] = []
    var sol = res.multitarget
    if (sol && sol.sheets)
      sol.sheets.forEach(function (s) {
        var th = s.rotation_rad || 0,
          tx = (s.translation_mm || [0, 0])[0],
          ty = (s.translation_mm || [0, 0])[1]
        var c = Math.cos(th),
          sn = Math.sin(th)
        out.push(
          [
            [0, 0],
            [w, 0],
            [w, h],
            [0, h],
          ].map(function (p) {
            return [tx + c * p[0] - sn * p[1], ty + sn * p[0] + c * p[1]]
          }),
        )
      })
    return out
  }
  function convexHull(pts: Pt[]) {
    var p = pts.slice().sort(function (a, b) {
      return a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]
    })
    if (p.length < 3) return p
    function cross(o: Pt, a: Pt, b: Pt) {
      return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    }
    var lo = [],
      up = []
    for (var i = 0; i < p.length; i++) {
      while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p[i]) <= 0) lo.pop()
      lo.push(p[i])
    }
    for (var j = p.length - 1; j >= 0; j--) {
      while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p[j]) <= 0) up.pop()
      up.push(p[j])
    }
    lo.pop()
    up.pop()
    return lo.concat(up)
  }
  function pointInHull(p: Pt, poly: Pt[]) {
    if (!poly || poly.length < 3) return false
    var inside = false
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var a = poly[i],
        b = poly[j]
      if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0])
        inside = !inside
    }
    return inside
  }
  function planeToScreen(p: Pt): Pt {
    var c = Math.cos(wb.theta),
      s = Math.sin(wb.theta)
    var dx = p[0] - wb.viewCenter[0],
      dy = p[1] - wb.viewCenter[1]
    return [wb.cssW / 2 + (c * dx - s * dy) * wb.scale, wb.cssH / 2 + (s * dx + c * dy) * wb.scale]
  }
  function screenToPlane(p: Pt): Pt {
    var c = Math.cos(wb.theta),
      s = Math.sin(wb.theta)
    var dx = (p[0] - wb.cssW / 2) / wb.scale,
      dy = (p[1] - wb.cssH / 2) / wb.scale
    return [wb.viewCenter[0] + c * dx + s * dy, wb.viewCenter[1] - s * dx + c * dy]
  }
  function loupeRect() {
    if (wb.loupePos === "off") return null
    var m = 10,
      size = Math.min(176, Math.floor(Math.min(wb.cssW, wb.cssH) * 0.46))
    var x = wb.loupePos.charAt(1) === "l" ? m : wb.cssW - size - m
    var y = wb.loupePos.charAt(0) === "t" ? m : wb.cssH - size - m
    var p = wb.mouseInside && wb.mousePx
    if (p && p[0] >= x - 6 && p[0] <= x + size + 6 && p[1] >= y - 6 && p[1] <= y + size + 6) {
      x = wb.cssW - size - x
      y = wb.cssH - size - y
    }
    return { x: x, y: y, w: size, h: size }
  }
  function drawGLViewport(rect: Area, viewCenter: Pt, scale: number, isLoupe: number) {
    var gl = wb.gl,
      u = wb.uni
    if (!gl || !wb.glCanvas) return
    // 视口必须固定为整块画布：着色器按整块画布把 v_px 映射到 NDC；
    // 放大镜区域只用 gl.scissor 裁剪，若再缩小 gl.viewport 会造成二次缩放错位
    gl.viewport(0, 0, wb.glCanvas.width, wb.glCanvas.height)
    gl.uniform2f(u.u_rect, rect.x, rect.y)
    gl.uniform2f(u.u_size, rect.w, rect.h)
    gl.uniform2f(u.u_center, rect.x + rect.w / 2, rect.y + rect.h / 2)
    gl.uniform2f(u.u_view_center, viewCenter[0], viewCenter[1])
    gl.uniform1f(u.u_scale, scale)
    gl.uniform1f(u.u_theta, wb.theta)
    var H = wb.H || [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]
    gl.uniformMatrix3fv(
      u.u_h,
      false,
      new Float32Array([H[0][0], H[1][0], H[2][0], H[0][1], H[1][1], H[2][1], H[0][2], H[1][2], H[2][2]]),
    )
    gl.uniform1i(u.u_use_dist, wb.dist && wb.cam ? 1 : 0)
    if (wb.cam) gl.uniform4f(u.u_cam, wb.cam.fx, wb.cam.fy, wb.cam.cx, wb.cam.cy)
    if (wb.dist) gl.uniform4f(u.u_dist, wb.dist.k1 || 0, wb.dist.k2 || 0, wb.dist.p1 || 0, wb.dist.p2 || 0)
    var cr = (!isLoupe && (!wb.compare || wb.exporting) && wb.crop) || [-1, -1, -1, -1]
    gl.uniform4f(u.u_crop, cr[0], cr[1], cr[2], cr[3])
    gl.uniform1i(u.u_crop_only, !isLoupe && wb.cropOnly ? 1 : 0)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }
  function gridStep(scale: number) {
    var c = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]
    for (var i = 0; i < c.length; i++) if (c[i] * scale >= 44) return c[i]
    return 1000
  }
  // 指针事件可远高于屏幕刷新率。首个事件立即响应，同一帧内只追加一次最新视图。
  // 导出、切图和编辑提交仍走同步渲染，防止后台帧覆盖导出画面。
  let pointerFrame = 0,
    pointerDirty = false
  function renderPointer() {
    if (pointerFrame) {
      pointerDirty = true
      return
    }
    wbRender()
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0
      if (pointerDirty) {
        pointerDirty = false
        wbRender()
      }
    })
  }
  function wbRender() {
    const end = endSheetTrial
    endSheetTrial = undefined
    end?.()
    pointerDirty = false
    if (!wb.ready || !wb.H || !wb.overlay || !wb.glCanvas) return
    var gl = wb.gl,
      u = wb.uni
    if (!gl || !wb.glCanvas) return
    const renderStart = beginPhase()
    gl.viewport(0, 0, wb.glCanvas.width, wb.glCanvas.height)
    gl.disable(gl.SCISSOR_TEST)
    gl.clearColor(0.91, 0.93, 0.95, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(wb.prog)
    gl.bindTexture(gl.TEXTURE_2D, wb.tex)
    gl.uniform2f(u.u_canvas, wb.cssW, wb.cssH)
    gl.uniform2f(u.u_img, wb.imgW, wb.imgH)
    drawGLViewport({ x: 0, y: 0, w: wb.cssW, h: wb.cssH }, wb.viewCenter, wb.scale, 0)
    var lr = wb.compare || wb.exporting ? null : loupeRect()
    if (lr && wb.mousePlane && wb.mouseInside) {
      var lv: ReturnType<typeof loupeView> | undefined = loupeView(lr)
      gl.enable(gl.SCISSOR_TEST)
      var sx = wb.glCanvas.width / wb.cssW,
        sy = wb.glCanvas.height / wb.cssH
      var left = Math.floor(lr.x * sx),
        bottom = Math.floor((wb.cssH - lr.y - lr.h) * sy)
      gl.scissor(
        left,
        bottom,
        Math.ceil((lr.x + lr.w) * sx) - left,
        Math.ceil((wb.cssH - lr.y) * sy) - bottom,
      )
      drawGLViewport(lr, lv.center, wb.scale * lv.zoom, 1)
      gl.disable(gl.SCISSOR_TEST)
    }
    wbRenderOverlay(lr, lv)
    endPhase("render", renderStart)
  }
  function drawSceneOverlay(
    ctx: CanvasRenderingContext2D,
    rect: Area,
    center: Pt,
    scale: number,
    toScreen: (p: Pt) => Pt,
    isLoupe: boolean,
    screenToPlaneLocal: (p: Pt) => Pt,
  ) {
    ctx.font = "11px ui-monospace, Menlo, Consolas, monospace"
    if (!isLoupe && wb.showRisk && !wb.exporting && !wb.compare) {
      window.PlateRiskMap.draw(ctx, wb, toScreen)
      var advice = window.PlateRiskMap.describe(wb)
      var cursor =
        wb.mouseInside && wb.mousePx
          ? window.PlateRiskMap.describe(wb, screenToPlane(wb.mousePx))
          : "青绿：较低 · 黄：复核 · 红：较高 · 灰：未知"
      if (el("riskAdvice").textContent !== advice) el("riskAdvice").textContent = advice
      if (el("riskCursor").textContent !== cursor) el("riskCursor").textContent = cursor
    }
    if (wb.grid && !wb.exporting) {
      var step = gridStep(scale),
        major = step * 5
      // 先由视口四角反算真实平面毫米范围，再按毫米步长画格栅（旧实现把屏幕矩形当 mm 坐标，导致格栅错位）
      var corners = [
        screenToPlaneLocal([rect.x, rect.y]),
        screenToPlaneLocal([rect.x + rect.w, rect.y]),
        screenToPlaneLocal([rect.x + rect.w, rect.y + rect.h]),
        screenToPlaneLocal([rect.x, rect.y + rect.h]),
      ]
      var minX = Math.min.apply(
          null,
          corners.map(function (p) {
            return p[0]
          }),
        ),
        maxX = Math.max.apply(
          null,
          corners.map(function (p) {
            return p[0]
          }),
        )
      var minY = Math.min.apply(
          null,
          corners.map(function (p) {
            return p[1]
          }),
        ),
        maxY = Math.max.apply(
          null,
          corners.map(function (p) {
            return p[1]
          }),
        )
      function gridLines(s: number, isMajor: boolean) {
        ctx.lineWidth = isMajor ? 1.2 : 0.7
        ctx.strokeStyle = isMajor ? "rgba(15,118,110,.42)" : "rgba(71,85,105,.22)"
        ctx.fillStyle = isMajor ? "rgba(15,118,110,.9)" : "rgba(71,85,105,.7)"
        ctx.beginPath()
        for (var x = Math.floor(minX / s) * s; x <= maxX; x += s) {
          if (!isMajor && Math.abs(x % major) < 1e-6) continue
          var a = toScreen([x, minY]),
            b = toScreen([x, maxY])
          ctx.moveTo(a[0], a[1])
          ctx.lineTo(b[0], b[1])
          if (isMajor && !isLoupe) ctx.fillText(Math.round(x) + " mm", a[0] + 3, rect.y + 14)
        }
        for (var y = Math.floor(minY / s) * s; y <= maxY; y += s) {
          if (!isMajor && Math.abs(y % major) < 1e-6) continue
          var c = toScreen([minX, y]),
            d = toScreen([maxX, y])
          ctx.moveTo(c[0], c[1])
          ctx.lineTo(d[0], d[1])
          if (isMajor && !isLoupe) ctx.fillText(String(Math.round(y)), rect.x + 4, c[1] - 3)
        }
        ctx.stroke()
      }
      gridLines(step, false)
      gridLines(major, true)
      ctx.strokeStyle = "rgba(220,60,60,.55)"
      ctx.lineWidth = 1.5
      ctx.beginPath()
      var ax1 = toScreen([0, minY]),
        ax2 = toScreen([0, maxY])
      var ay1 = toScreen([minX, 0]),
        ay2 = toScreen([maxX, 0])
      ctx.moveTo(ax1[0], ax1[1])
      ctx.lineTo(ax2[0], ax2[1])
      ctx.moveTo(ay1[0], ay1[1])
      ctx.lineTo(ay2[0], ay2[1])
      ctx.stroke()
    }
    if (!wb.exporting && !isLoupe && wb.crop && wb.crop[2] > wb.crop[0] && wb.crop[3] > wb.crop[1]) {
      drawCropBox(ctx, toScreen([wb.crop[0], wb.crop[1]]), toScreen([wb.crop[2], wb.crop[3]]), false)
    }
    // 手绘折线和识别线共用画笔；只有交互层绘制端点和预览。
    function stroke(points: Pt[], color: string, width: number, closed?: boolean) {
      if (points.length < 2) return
      ctx.save()
      ctx.lineCap = ctx.lineJoin = "round"
      ctx.beginPath()
      points.forEach(function (p, i) {
        var q = toScreen(p)
        if (i) ctx.lineTo(q[0], q[1])
        else ctx.moveTo(q[0], q[1])
      })
      if (closed && points.length > 2) ctx.closePath()
      ctx.lineWidth = width + 1.5
      ctx.strokeStyle = "rgba(255,255,255,.76)"
      ctx.stroke()
      ctx.lineWidth = width
      ctx.strokeStyle = color
      ctx.stroke()
      ctx.restore()
    }
    function node(p: Pt) {
      var q = toScreen(p)
      ctx.save()
      ctx.beginPath()
      ctx.arc(q[0], q[1], 4.8, 0, Math.PI * 2)
      ctx.fillStyle = "white"
      ctx.fill()
      ctx.strokeStyle = "#334155"
      ctx.lineWidth = 1.6
      ctx.stroke()
      ctx.restore()
    }
    wbEachPath(function (path) {
      var outer = path.kind === "outer"
      stroke(path.pts, outer ? "#ef4444" : "#2563eb", outer ? 2.6 : 1.9, path.closed)
    })
    // 线段长度标注（自动与手工分层同显，毫米坐标，白底彩框）
    if (wb.showLengths) {
      function drawLengthLabels(list: Edge[] | Segment[], color: string, layer: string, show: boolean) {
        if (!show || !list || !list.length) return
        ctx.save()
        ctx.font = "bold 10.5px ui-monospace, Menlo, Consolas, monospace"
        ctx.textAlign = "center"
        ctx.textBaseline = "middle"
        list.forEach(function (s) {
          var pts = Array.isArray(s) ? s : s.points
          if (!pts || pts.length < 2) return
          var n = !Array.isArray(s) && s.closed && pts.length > 2 ? pts.length : pts.length - 1
          for (var i = 0; i < n; i++) {
            var p0 = pts[i],
              p1 = pts[(i + 1) % pts.length]
            var len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            if (len < 0.5) continue
            var q0 = toScreen(p0),
              q1 = toScreen(p1)
            if (Math.hypot(q1[0] - q0[0], q1[1] - q0[1]) < 44) continue
            var txt = len.toFixed(1) + " mm"
            var tw = ctx.measureText(txt).width + 10,
              th = 17
            var x = (q0[0] + q1[0]) / 2 - tw / 2,
              y = (q0[1] + q1[1]) / 2 - th / 2
            ctx.fillStyle = "rgba(255,255,255,.95)"
            ctx.strokeStyle = color
            ctx.lineWidth = 1.2
            ctx.beginPath()
            ctx.roundRect(x, y, tw, th, 5)
            ctx.fill()
            ctx.stroke()
            ctx.fillStyle = color
            ctx.fillText(txt, x + tw / 2, y + th / 2 + 0.5)
          }
        })
        ctx.restore()
      }
      drawLengthLabels(wb.auto && wb.auto.outer, "#ef4444", "autoOuter", wb.layers.autoOuter)
      drawLengthLabels(wb.auto && wb.auto.inner, "#2563eb", "autoInner", wb.layers.autoInner)
      drawLengthLabels(wb.segments.outer, "#ef4444", "outer", wb.layers.outer)
      drawLengthLabels(wb.segments.inner, "#2563eb", "inner", wb.layers.inner)
    }
    if (wb.exporting) return
    if (!isLoupe) drawChecks(ctx, toScreen)
    if (wb.active.length) {
      var draft = wb.active.slice()
      if (wb.mouseInside && wb.mousePx) draft.push(wbSnapPoint(screenToPlane(wb.mousePx)))
      stroke(draft, wb.activeLayer === "outer" ? "#ef4444" : "#2563eb", 2)
      wb.active.forEach(node)
    }
    if (wb.selection) {
      stroke(wb.selection.edge, "#f59e0b", 3)
      wb.selection.edge.forEach(node)
    }
    if (wb.linePreview) {
      for (const edge of wb.linePreview.edges) stroke(edge, "#16a34a", 3)
      if (wb.linePreview.intersection) node(wb.linePreview.intersection)
    }
    if (wb.preview) stroke(wb.preview, wb.tool === "delete" ? "#be123c" : "#16a34a", 3)
    if (!isLoupe && wb.drag && wb.drag.kind === "crop" && wb.drag.cur) {
      drawCropBox(ctx, toScreen(wb.drag.start), toScreen(wb.drag.cur), true)
    }
  }
  function drawCropBox(ctx: CanvasRenderingContext2D, ca: Pt, cb: Pt, dragging: boolean) {
    var x = Math.min(ca[0], cb[0]),
      y = Math.min(ca[1], cb[1])
    var w = Math.abs(cb[0] - ca[0]),
      h = Math.abs(cb[1] - ca[1])
    if (w < 2 || h < 2) return
    ctx.save()
    // 白色描边底 + 高饱和橙实线 + 内层虚线，任何背景上都清晰可辨
    ctx.strokeStyle = "rgba(255,255,255,.96)"
    ctx.lineWidth = 7
    ctx.strokeRect(x, y, w, h)
    ctx.strokeStyle = "#f59e0b"
    ctx.lineWidth = 3.2
    ctx.strokeRect(x, y, w, h)
    ctx.setLineDash([5, 4])
    ctx.strokeStyle = "rgba(255,255,255,.9)"
    ctx.lineWidth = 1.2
    ctx.strokeRect(x + 4, y + 4, Math.max(0, w - 8), Math.max(0, h - 8))
    ctx.setLineDash([])
    // 四角 L 形抓手
    var k = Math.min(14, w / 3, h / 3)
    ctx.strokeStyle = "#fff"
    ctx.lineWidth = 5
    ctx.beginPath()
    ;[
      [x, y, 1, 1],
      [x + w, y, -1, 1],
      [x + w, y + h, -1, -1],
      [x, y + h, 1, -1],
    ].forEach(function (c) {
      ctx.moveTo(c[0] + c[2] * k, c[1])
      ctx.lineTo(c[0], c[1])
      ctx.lineTo(c[0], c[1] + c[3] * k)
    })
    ctx.stroke()
    ctx.strokeStyle = "#d97706"
    ctx.lineWidth = 2.2
    ctx.stroke()
    var label =
      (dragging ? "拖出裁剪 ROI" : "裁剪 ROI") +
      (wb.crop
        ? " · " + Math.round(wb.crop[2] - wb.crop[0]) + "×" + Math.round(wb.crop[3] - wb.crop[1]) + " mm"
        : "") +
      (wb.cropOnly ? " · 仅显示裁剪" : "")
    ctx.font = "bold 11px ui-monospace, Menlo, Consolas, monospace"
    var tw = ctx.measureText(label).width + 12
    var lx = Math.max(4, Math.min(x, wb.cssW - tw - 4)),
      ly = Math.max(26, y - 22)
    ctx.fillStyle = "rgba(180,83,9,.94)"
    ctx.fillRect(lx, ly, tw, 19)
    ctx.fillStyle = "#fff"
    ctx.fillText(label, lx + 6, ly + 13)
    ctx.restore()
  }
  function wbRenderOverlay(lr: Area | null, lv?: ReturnType<typeof loupeView>) {
    var ctx = wb.ctx
    if (!ctx) return
    ctx.setTransform(ctx.canvas.width / wb.cssW, 0, 0, ctx.canvas.height / wb.cssH, 0, 0)
    ctx.clearRect(0, 0, wb.cssW, wb.cssH)
    if (!wb.compare || wb.exporting)
      drawSceneOverlay(
        ctx,
        { x: 0, y: 0, w: wb.cssW, h: wb.cssH },
        wb.viewCenter,
        wb.scale,
        planeToScreen,
        false,
        screenToPlane,
      )
    if (lr && lv && wb.mousePlane && wb.mouseInside) {
      var lscale = wb.scale * lv.zoom
      const planeToLoupe = (p: Pt): Pt => {
        var c = Math.cos(wb.theta),
          s = Math.sin(wb.theta)
        var dx = p[0] - lv.center[0],
          dy = p[1] - lv.center[1]
        return [lr.x + lr.w / 2 + (c * dx - s * dy) * lscale, lr.y + lr.h / 2 + (s * dx + c * dy) * lscale]
      }
      const screenToLoupe = (p: Pt): Pt => {
        var c = Math.cos(wb.theta),
          s = Math.sin(wb.theta)
        var dx = (p[0] - (lr.x + lr.w / 2)) / lscale,
          dy = (p[1] - (lr.y + lr.h / 2)) / lscale
        return [lv.center[0] + c * dx + s * dy, lv.center[1] - s * dx + c * dy]
      }
      ctx.save()
      ctx.beginPath()
      ctx.rect(lr.x, lr.y, lr.w, lr.h)
      ctx.clip()
      // 主视图标注不能穿透到镜内；裁剪框单独投影，框外不加遮罩。
      ctx.clearRect(lr.x, lr.y, lr.w, lr.h)
      if (!wb.compare) drawSceneOverlay(ctx, lr, lv.center, lscale, planeToLoupe, true, screenToLoupe)
      var crop =
        wb.drag && wb.drag.kind === "crop" && wb.drag.cur ? wb.drag.start.concat(wb.drag.cur) : wb.crop
      if (crop) {
        var corners = (
          [
            [crop[0], crop[1]],
            [crop[2], crop[1]],
            [crop[2], crop[3]],
            [crop[0], crop[3]],
          ] as Pt[]
        ).map(planeToLoupe)
        ctx.beginPath()
        ctx.moveTo(corners[0][0], corners[0][1])
        for (var i = 1; i < 4; i++) ctx.lineTo(corners[i][0], corners[i][1])
        ctx.closePath()
        ctx.lineWidth = 1.5
        ctx.strokeStyle = "#f59e0b"
        ctx.stroke()
      }
      ctx.restore()
      // 固定角落放大镜：阴影边框 + 标题栏 + 十字准星（不跟随鼠标，绝不遮挡光标）
      ctx.save()
      ctx.shadowColor = "rgba(15,23,42,.35)"
      ctx.shadowBlur = 12
      ctx.shadowOffsetY = 4
      ctx.strokeStyle = "#1554a0"
      ctx.lineWidth = 2.5
      ctx.strokeRect(lr.x, lr.y, lr.w, lr.h)
      ctx.restore()
      ctx.fillStyle = "rgba(21,84,160,.94)"
      ctx.fillRect(lr.x + 1, lr.y + 1, lr.w - 2, 22)
      ctx.fillStyle = "#fff"
      ctx.font = "bold 11px ui-monospace, Menlo, Consolas, monospace"
      ctx.fillText(
        lv.zoom + "×  " + lv.center[0].toFixed(1) + ", " + lv.center[1].toFixed(1) + " mm",
        lr.x + 7,
        lr.y + 15,
        lr.w - 14,
      )
      var cx = lr.x + lr.w / 2,
        cy = lr.y + lr.h / 2
      ctx.strokeStyle = "rgba(225,29,72,.9)"
      ctx.lineWidth = 1.2
      ctx.beginPath()
      ctx.moveTo(cx - 12, cy)
      ctx.lineTo(cx + 12, cy)
      ctx.moveTo(cx, cy - 12)
      ctx.lineTo(cx, cy + 12)
      ctx.stroke()
    }
  }
  type Audit = RowState & { sx: number; sy: number; applied?: boolean }
  type BaseView = {
    H: number[][]
    sheets: Pt[][]
    imageHull?: Pt[] | null
    bounds?: Bounds | null
    nominal?: object | null
  }
  let baseView: BaseView | null = null,
    selectedPair: Pt | null = null,
    previewScale: Pt | null = null
  let tolerance = 0.1,
    selectedLine = 0,
    selectedGroup = -1,
    gapIndex = 0
  let currentModel = outerModel({}),
    lineList: ReturnType<typeof listLines> = [],
    draftShape: Shape | null = null,
    markedGap: Edge | null = null,
    activePhoto: File | null = null
  function pointsOf() {
    return currentModel.points
  }
  function outlineKey(points: Pt[]) {
    return JSON.stringify(
      currentModel.sorted.length === 1 && currentModel.complete ? points : [currentModel.pairs, points],
    )
  }
  function refreshDimensions() {
    if (activePhoto !== wb.sourceFile) {
      activePhoto = wb.sourceFile
      selectedLine = gapIndex = 0
      selectedGroup = -1
    }
    draftShape = null
    markedGap = null
    lineList = listLines(wb)
    currentModel = outerModel(wb, tolerance)
    if (!currentModel.edges.length) lineList.forEach((l, i) => currentModel.append(l.edge, i))
    if (!lineList[selectedLine]) selectedLine = 0
    if (!currentModel.sorted[selectedGroup]) selectedGroup = -1
  }
  function renderEditor() {
    const host = el("dimensionPanel"),
      src = wb.sourceCanvas,
      model = currentModel
    const check = () => {
      if (
        src !== wb.sourceCanvas ||
        model !== currentModel ||
        wb.drag ||
        wb.active.length ||
        review?.busy() ||
        window.PlateStudio.busy()
      )
        throw Error("请先结束当前操作，再重新预览。")
    }
    const applyDraft = () => {
      check()
      if (!draftShape) throw Error("请重新预览。")
      wbPush()
      wbResetFocus()
      wb.auto.outer = draftShape.auto.outer
      wb.auto.inner = draftShape.auto.inner
      for (const k of ["outer", "inner"] as const)
        wb.segments[k] = draftShape.segments[k].map((s) => ({ points: s.points, closed: !!s.closed }))
      wb.auto.modified = true
      wb.auto.sizeMm = null
      draftShape = null
      wbSync()
    }
    bindDimensions(host, lineList, selectedLine, {
      select(i) {
        selectedLine = i
        selectedPair = null
        markedGap = null
        wbRender()
      },
      preview(i, mm, anchor, linked, mode, ref) {
        check()
        if (previewScale || draftShape) throw Error("请先取消其他预览。")
        draftShape = changeLength(wb, i, mm, anchor, linked, mode, ref)
        markedGap = null
        wbRender()
      },
      apply: applyDraft,
      cancel() {
        draftShape = null
        wbRender()
      },
    })
    for (const sel of ["dimensionLine", "dimensionRef"]) {
      const control = document.getElementById(sel) as HTMLSelectElement | null
      if (control)
        currentModel.slots.forEach((slot, i) => {
          const opt = control.options[slot]
          if (opt) opt.text = `边 ${i + 1} · ${opt.text.replace(/^[0-9]+ · /, "")}`
        })
    }
    const panel = document.createElement("section")
    panel.className = "dim-editor"
    panel.id = "outlineTools"
    host.prepend(panel)
    const report = document.createElement("p")
    report.setAttribute("role", "status")
    report.id = "outlineReport"
    const { graph, sorted, complete, edges } = model
    const hint = complete
      ? `已闭合 · ${sorted.length} 个轮廓，${edges.length} 条外框边`
      : edges.length
        ? `闭合 ${sorted.length} 个 · ${graph.issues.join("；") || "外框未闭合"}`
        : "没有外框，仍可编辑内线"
    report.textContent =
      hint + (graph.gaps.length ? ` · 最近缺口 ${wbDistance(...graph.gaps[0]).toFixed(4)} mm` : "")
    panel.append(report)
    const actions = document.createElement("div")
    actions.className = "outline-actions"
    panel.append(actions)
    function action(id: string, title: string, run: () => void) {
      const btn = PlateUI.create("ghost")
      btn.id = id
      btn.textContent = title
      btn.onclick = () => {
        try {
          run()
        } catch (e) {
          report.textContent = String(e)
        }
      }
      actions.append(btn)
      return btn
    }
    action("outlineRebuild", "重建外框", () => {
      check()
      selectedGroup = -1
      renderOutline()
      wbRender()
      el("outlineReport").textContent = "已重新连接与排序（未改坐标） · " + el("outlineReport").textContent
    })
    if (sorted.length > 1) {
      const choice = document.createElement("select")
      choice.id = "outlineGroup"
      choice.setAttribute("aria-label", "选择轮廓")
      choice.add(new Option("全部轮廓", "-1"))
      sorted.forEach((r, i) => choice.add(new Option(`轮廓 ${i + 1} · ${r.length} 边`, String(i))))
      choice.value = String(selectedGroup)
      choice.onchange = () => {
        selectedGroup = Number(choice.value)
        selectedLine = model.slots[Math.max(0, model.groups.indexOf(selectedGroup))] ?? 0
        renderOutline()
        wbRender()
      }
      actions.append(choice)
    }
    if (graph.gaps.length) {
      action("outlineLocate", "定位缺口", () => {
        const idx = gapIndex++ % graph.gaps.length
        markedGap = graph.gaps[idx]
        const [a, b] = markedGap
        wb.viewCenter = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
        wb.scale = Math.max(
          0.05,
          Math.min(40, Math.min(wb.cssW, wb.cssH) / Math.max(10, wbDistance(a, b) * 2)),
        )
        report.textContent = `候选缺口 ${idx + 1}/${graph.gaps.length} · ${wbDistance(a, b).toFixed(4)} mm`
        wbRender()
      })
      const label = document.createElement("label"),
        input = PlateUI.create("input") as HTMLInputElement
      input.id = "outlineTolerance"
      input.type = "number"
      input.min = "0"
      input.max = "5"
      input.step = "any"
      input.value = String(tolerance)
      input.style.width = "6rem"
      label.append("修复容差 (mm) ", input)
      panel.append(label)
      const preview = action("outlineRepair", "预览修复", () => {
        check()
        if (previewScale || draftShape) throw Error("请先取消其他预览。")
        const t = input.valueAsNumber
        if (!Number.isFinite(t) || t < 0 || t > 5) throw Error("请输入 0–5 mm 的修复容差")
        tolerance = t
        const copy = structuredClone({ auto: wb.auto, segments: wb.segments }),
          m = outerModel(copy, t)
        if (!m.graph.repairs.length) throw Error("容差内无唯一可连接的端点对，请定位缺口后手动补线。")
        for (const [a, b] of m.graph.repairs) {
          const x = (a[0] + b[0]) / 2,
            y = (a[1] + b[1]) / 2
          a[0] = b[0] = x
          a[1] = b[1] = y
        }
        const after = outerModel(copy, t)
        if (
          after.graph.loose.length >= graph.loose.length ||
          after.graph.issues.some((s) => !s.includes("未闭合"))
        )
          throw Error("修复可能造成重叠、分支或退化，请手动调整。")
        draftShape = copy
        markedGap = null
        report.textContent = `将 ${m.graph.repairs.length} 对端点移至各自中点，剩余 ${after.graph.loose.length} 个未连接端点。尚未应用。`
        commit.hidden = cancel.hidden = false
        preview.disabled = true
        wbRender()
      })
      const commit = action("outlineRepairApply", "确认修复", applyDraft),
        cancel = action("outlineRepairCancel", "取消修复", () => {
          draftShape = null
          commit.hidden = cancel.hidden = true
          preview.disabled = false
          report.textContent = hint
          wbRender()
        })
      commit.hidden = cancel.hidden = true
      input.oninput = () => {
        if (!cancel.hidden) cancel.click()
      }
    }
  }
  function syncProjection() {
    if (!baseView || !wb.H || !wb.res || wb.coordVersion) return
    const { sx = 1, sy = 1 } = wb.auto.audit || {}
    if (wb.res.correction?.[0] === sx && wb.res.correction[1] === sy) return
    wb.res.correction = [sx, sy]
    const project = ([x, y]: Pt): Pt => [x * sx, y * sy]
    wb.H = sx === 1 && sy === 1 ? baseView.H : baseView.H.map(([a, b, c]) => [a / sx, b / sy, c])
    wb.sheets = baseView.sheets.map((s) => s.map(project))
    wb.hull = convexHull(wb.sheets.flat())
    wb.imageHull = baseView.imageHull?.map(project) ?? null
    const b = baseView.bounds
    wb.imagePlaneBounds = b
      ? { minX: b.minX * sx, minY: b.minY * sy, maxX: b.maxX * sx, maxY: b.maxY * sy }
      : null
    wb.nominalView = sx === 1 && sy === 1 ? baseView.nominal : null
  }
  function renderOutline() {
    if (wb.H && wb.res) quickGuide(wb.res)
    refreshDimensions()
    const host = el("dimensionCheck") as HTMLDetailsElement,
      points = pointsOf()
    host.ontoggle = null
    selectedPair = previewScale = null
    host.hidden = !wb.sourceFile || !lineList.length
    if (!host.hidden) renderEditor()
    if (host.hidden) {
      el("dimensionPanel").replaceChildren()
      el("outlineMount").replaceChildren()
      return
    }
    if (points.length > 512) {
      el("outlineMount").textContent = "核对表最多支持 512 个顶点，仍可单独编辑线段。"
      return
    }
    const key = outlineKey(points),
      prior = wb.auto.audit
    const audit: Audit =
      prior?.key === key
        ? prior
        : {
            key,
            checks: [],
            sx: prior?.sx ?? 1,
            sy: prior?.sy ?? 1,
            applied: prior?.applied,
            locked: prior?.locked,
          }
    if (prior && prior.key !== key) {
      wb.auto.audit = audit
      if (prior.checks.length) setFeedback(el("wbFeedback"), "外框已改变，请重新关联实测边。", "warn")
    }
    const source = wb.sourceCanvas,
      model = currentModel
    const valid = () =>
      source === wb.sourceCanvas &&
      currentModel === model &&
      outlineKey(pointsOf()) === key &&
      !review?.busy() &&
      !window.PlateStudio.busy()
    bindOutline(
      host,
      points,
      audit,
      PlatePrecision.target,
      {
        change(checks) {
          if (!valid()) return
          editEpoch++
          wb.auto.audit = { ...audit, checks: structuredClone(checks) }
          previewScale = null
          review.save()
          window.PlateStudio.invalidate()
          wbRender()
        },
        highlight(a, b) {
          const slot =
            currentModel.slots[
              currentModel.pairs.findIndex(([i, j]) => (i === a && j === b) || (i === b && j === a))
            ]
          if (slot != null && slot !== selectedLine && !draftShape) {
            selectedLine = slot
            renderEditor()
          }
          selectedPair = points[a] && points[b] ? [a, b] : null
          wbRender()
        },
        preview(x, y) {
          if (draftShape && (x !== 1 || y !== 1)) throw Error("请先取消局部编辑或缺口修复预览。")
          previewScale = x === 1 && y === 1 ? null : [x, y]
          wbRender()
        },
        apply(x, y) {
          if (
            draftShape ||
            !valid() ||
            wb.active.length ||
            wb.drag ||
            !wb.res ||
            wb.res.printScale?.mode !== scaleMode()
          ) {
            setFeedback(el("wbFeedback"), "请结束绘制并确认当前标定后再校正。", "warn")
            return
          }
          const sx = audit.sx * x,
            sy = audit.sy * y
          if (![sx, sy].every((n) => Number.isFinite(n) && n >= 0.5 && n <= 2)) {
            setFeedback(el("wbFeedback"), "累计尺度超出安全范围，请检查单位与标定。", "error")
            return
          }
          wbPush()
          wbResetFocus()
          const seen = new Set<Pt>()
          wbEachPath((path) => {
            for (const p of path.pts)
              if (!seen.has(p)) {
                seen.add(p)
                p[0] *= x
                p[1] *= y
              }
          }, true)
          if (wb.crop) {
            wb.crop[0] *= x
            wb.crop[2] *= x
            wb.crop[1] *= y
            wb.crop[3] *= y
          }
          wb.viewCenter = [wb.viewCenter[0] * x, wb.viewCenter[1] * y]
          wb.auto.audit = {
            key: outlineKey(pointsOf()),
            checks: structuredClone(wb.auto.audit?.checks || audit.checks),
            sx,
            sy,
            applied: true,
            locked: [
              ...new Set([
                ...(audit.locked || []),
                ...(wb.auto.audit?.checks || audit.checks)
                  .filter((c) => c.use === "fit")
                  .map((c) => `${Math.min(c.a, c.b)}:${Math.max(c.a, c.b)}`),
              ]),
            ],
          }
          wb.auto.modified = true
          wb.auto.sizeMm = wb.auto.outer.length
            ? PlateTemplateExtract.spans(wb.auto.outer.map((e) => e[0]))
            : null
          wbSync()
          setFeedback(
            el("wbFeedback"),
            `已应用外框校正 X ×${sx.toFixed(6)}，Y ×${sy.toFixed(6)}。Ctrl+Z 可撤销，校准边不计为验证。`,
            "info",
          )
        },
      },
      currentModel.pairs,
    )
    if (selectedGroup >= 0) {
      const note = document.createElement("p")
      note.textContent = "仅过滤显示；校准、统计仍涵盖全部已录入的距离。"
      el("outlineMount").prepend(note)
    }
    if (selectedGroup >= 0)
      host.querySelectorAll<HTMLElement>("tr[data-edge]").forEach((row) => {
        row.hidden = currentModel.groups[Number(row.dataset.edge)] !== selectedGroup
      })
    if (audit.applied) {
      const reset = PlateUI.create("ghost")
      reset.textContent = "重置外框尺度校正"
      reset.onclick = () => {
        if (!valid() || wb.drag || wb.active.length || draftShape || previewScale) {
          setFeedback(el("wbFeedback"), "请先结束操作或取消预览。", "warn")
          return
        }
        wbPush()
        wbResetFocus()
        const seen = new Set<Pt>()
        wbEachPath((path) => {
          for (const p of path.pts)
            if (!seen.has(p)) {
              seen.add(p)
              p[0] /= audit.sx
              p[1] /= audit.sy
            }
        }, true)
        if (wb.crop)
          wb.crop = [
            wb.crop[0] / audit.sx,
            wb.crop[1] / audit.sy,
            wb.crop[2] / audit.sx,
            wb.crop[3] / audit.sy,
          ]
        wb.viewCenter = [wb.viewCenter[0] / audit.sx, wb.viewCenter[1] / audit.sy]
        wb.auto.audit = { key: outlineKey(pointsOf()), checks: wb.auto.audit?.checks ?? [], sx: 1, sy: 1 }
        wb.auto.sizeMm = wb.auto.outer.length
          ? PlateTemplateExtract.spans(wb.auto.outer.map((e) => e[0]))
          : null
        wbSync()
      }
      el("outlineMount").append(reset)
    }
  }
  function drawChecks(ctx: CanvasRenderingContext2D, toScreen: (p: Pt) => Pt) {
    if (!(el("dimensionCheck") as HTMLDetailsElement).open || el("dimensionCheck").hidden) return
    const pts = pointsOf()
    if (!pts.length) return
    ctx.save()
    ctx.font = "bold 12px sans-serif"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    if (previewScale) {
      const [sx, sy] = previewScale
      ctx.setLineDash([7, 4])
      ctx.strokeStyle = "#9333ea"
      ctx.lineWidth = 2
      ctx.beginPath()
      wbEachPath((path) => {
        path.pts.forEach(([x, y], i) => {
          const p = toScreen([x * sx, y * sy])
          if (!i) ctx.moveTo(...p)
          else ctx.lineTo(...p)
        })
        if (path.closed) ctx.closePath()
      })
      ctx.stroke()
      ctx.setLineDash([])
    }
    const stroke = (edge: Edge, color: string) => {
      ctx.strokeStyle = color
      ctx.lineWidth = 3
      ctx.beginPath()
      ctx.moveTo(...toScreen(edge[0]))
      ctx.lineTo(...toScreen(edge[1]))
      ctx.stroke()
    }
    const chosen = lineList[selectedLine]
    if (chosen && !selectedPair) stroke(chosen.edge, "#f97316")
    if (draftShape) {
      ctx.setLineDash([6, 3])
      listLines(draftShape).forEach(({ edge }, i) => {
        if (edge.some((p, k) => !lineList[i] || wbDistance(p, lineList[i].edge[k]) > 1e-8))
          stroke(edge, "#a855f7")
      })
      ctx.setLineDash([])
    }
    if (markedGap) stroke(markedGap, "#e11d48")
    for (const p of currentModel.graph.loose) {
      ctx.strokeStyle = "#e11d48"
      ctx.lineWidth = 3
      ctx.beginPath()
      ctx.arc(...toScreen(p), 7, 0, 2 * Math.PI)
      ctx.stroke()
    }
    const labelled = new Set<number>()
    currentModel.pairs.forEach(([i, j], index) => {
      if (selectedGroup >= 0 && currentModel.groups[index] !== selectedGroup) return
      const p = pts[i],
        a = toScreen(p),
        b = toScreen(pts[j]),
        x = (a[0] + b[0]) / 2,
        y = (a[1] + b[1]) / 2
      const row = wb.auto.audit?.checks.find((c) => (c.a === i && c.b === j) || (c.a === j && c.b === i))
      const d = row ? Math.abs(wbDistance(p, pts[j]) - row.mm) - PlatePrecision.target : 0
      ctx.fillStyle = !row
        ? "#475569"
        : row.use === "fit"
          ? "#1d4ed8"
          : d > 1e-7
            ? "#be123c"
            : d < -1e-7
              ? "#047857"
              : "#a16207"
      ctx.beginPath()
      ctx.arc(x, y, 12, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = "white"
      ctx.fillText(String(index + 1), x, y)
      ctx.strokeStyle = "white"
      ctx.lineWidth = 3
      for (const id of [i, j]) {
        if (labelled.has(id)) continue
        labelled.add(id)
        const [u, v] = toScreen(pts[id])
        ctx.strokeText(`P${id + 1}`, u, v - 12)
        ctx.fillStyle = "#172554"
        ctx.fillText(`P${id + 1}`, u, v - 12)
      }
    })
    if (
      chosen &&
      (!selectedPair ||
        currentModel.slots[
          currentModel.pairs.findIndex(([i, j]) => i === selectedPair?.[0] && j === selectedPair?.[1])
        ] === selectedLine)
    ) {
      chosen.edge.forEach((p, i) => {
        const [x, y] = toScreen(p)
        ctx.fillStyle = "#9a3412"
        ctx.strokeStyle = "white"
        ctx.lineWidth = 3
        const text = i ? "终" : "起"
        ctx.strokeText(text, x, y + 15)
        ctx.fillText(text, x, y + 15)
      })
    }
    if (selectedPair) {
      const [a, b] = selectedPair
      if (pts[a] && pts[b]) {
        ctx.strokeStyle = "#f97316"
        ctx.lineWidth = 4
        ctx.beginPath()
        ctx.moveTo(...toScreen(pts[a]))
        ctx.lineTo(...toScreen(pts[b]))
        ctx.stroke()
      }
    }
    ctx.restore()
  }
  function focusEdge(p: Pt) {
    const host = el("dimensionCheck") as HTMLDetailsElement
    if (!host.open || host.hidden) return false
    let best = 12 / wb.scale,
      hit = -1
    lineList.forEach(({ edge: [a, b], manual, kind }, i) => {
      if (!wb.layers[manual ? kind : kind === "outer" ? "autoOuter" : "autoInner"]) return
      const d = wbDistance(p, closestOnSegment(p, a, b))
      if (d < best) {
        best = d
        hit = i
      }
    })
    if (hit < 0) return false
    const index = currentModel.slots.indexOf(hit)
    if (selectedGroup >= 0 && currentModel.groups[index] !== selectedGroup) {
      selectedGroup = -1
      renderOutline()
    }
    selectedLine = hit
    selectedPair = null
    draftShape = null
    markedGap = null
    renderEditor()
    const input =
      host.querySelector<HTMLInputElement>(`[data-edge="${index}"] input[type=number]`) ??
      host.querySelector<HTMLInputElement>("#dimensionTarget")
    input?.focus()
    input?.select()
    wbRender()
    return true
  }
  function wbSnapshot(): Snapshot {
    return structuredClone({
      segments: wb.segments,
      auto: wb.auto,
      crop: wb.crop,
      theta: wb.theta,
      active: wb.active,
      activeLayer: wb.activeLayer,
      coord: {
        H: wb.H,
        sheets: wb.sheets,
        viewCenter: wb.viewCenter,
        hull: wb.hull,
        imageHull: wb.imageHull ?? null,
        coordVersion: wb.coordVersion,
      },
    })
  }
  function wbRestore(s: Snapshot) {
    const { coord, ...geometry } = s
    Object.assign(wb, geometry)
    if (coord) Object.assign(wb, structuredClone(coord))
    syncProjection()
    wbResetFocus()
    if (wb.active.length) wbSetTool(wb.activeLayer)
    wbSync()
  }
  function wbSync() {
    if (pairJob || !el("sheetPreview").hidden) clearSheetPreview()
    editEpoch++
    syncProjection()
    var a = wb.lastSummaryArgs
    if (a) {
      wb.lastSummary = formatResultSummary(a.res, a.elapsed, a.selected, a.thickness)
      renderPhotoMessages(wb.lastSummary)
    }
    wbUpdateCounts()
    wbUpdateLayerButtons()
    updateCoordBar()
    wbRender()
    if (review) {
      review.save()
      window.PlateStudio.invalidate()
    }
  }
  function wbPush() {
    editEpoch++
    wb.history.push(wbSnapshot())
    if (wb.history.length > 80) wb.history.shift()
    wb.future = []
    wbUpdateCounts()
  }
  function wbUndo() {
    if (!wb.history.length) return
    wb.future.push(wbSnapshot())
    wbRestore(wb.history.pop()!)
  }
  function wbRedo() {
    if (!wb.future.length) return
    wb.history.push(wbSnapshot())
    wbRestore(wb.future.pop()!)
  }
  function wbUpdateCounts() {
    var count = { outer: 0, inner: 0 }
    wbEachPath(function (path) {
      count[path.kind] += path.n
    }, true)
    el("wbCounts").textContent =
      "外框 " +
      count.outer +
      " 段 / 内线 " +
      count.inner +
      " 段" +
      (wb.active.length ? " · 当前 " + wb.active.length + " 点" : "")
    el("wbUndoBtn").disabled = !wb.history.length
    el("wbRedoBtn").disabled = !wb.future.length
  }
  function wbUpdateLayerButtons() {
    ;[
      ["autoOuter", "wbLayerAutoOuterBtn", "自动外框"],
      ["autoInner", "wbLayerAutoInnerBtn", "自动内线"],
      ["outer", "wbLayerOuterBtn", "手绘外框"],
      ["inner", "wbLayerInnerBtn", "手绘内线"],
    ].forEach(function (x) {
      var btn = el(x[1])
      if (!btn) return
      var on = !!wb.layers[x[0] as Layer]
      btn.textContent = ""
      var dot = document.createElement("i")
      dot.className =
        "layer-dot " + (x[0] === "autoOuter" ? "auto-outer" : x[0] === "autoInner" ? "auto-inner" : x[0])
      btn.appendChild(dot)
      btn.appendChild(document.createTextNode(x[2] + "：" + (on ? "显示" : "隐藏")))
      btn.classList.toggle("is-off", !on)
      btn.setAttribute("aria-pressed", on ? "true" : "false")
    })
  }
  function wbToggleLayer(layer: Layer) {
    wbResetFocus()
    wb.layers[layer] = !wb.layers[layer]
    wbUpdateLayerButtons()
    wbRender()
  }
  function wbSetTool(t: string) {
    if ((t === "outer" || t === "inner") && !wb.layers[t]) {
      wb.layers[t] = true
      wbUpdateLayerButtons()
    }
    if (wb.active.length && wb.activeLayer !== t) wbEndSegment(true)
    wbResetFocus()
    wb.tool = t
    document.querySelectorAll(".tool[data-tool]").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-tool") === t)
      b.setAttribute("aria-pressed", String(b.getAttribute("data-tool") === t))
    })
    var hints: Record<string, string> = {
      browse: "浏览：中键或左键拖动平移，滚轮缩放；空格+左键也可平移。",
      outer: "外框：点击加点，右键、双击或 Enter 完成。点回起点闭合，Esc 保留开放线段。",
      inner: "内线：点击加点，右键、双击或 Enter 完成。Esc 保留开放线段。",
      pick: "点选线段：悬停预览，点击选择已有线或补入新线。按 Delete 删除，Ctrl+Z 撤销。",
      edit: "编辑：点击线段查看长度，拖动端点修正；共享角点同步移动，Esc 取消。",
      delete: "删除：单击要删除的一段，Ctrl+Z 撤销。",
      crop: "裁剪 ROI：按住左键拖出矩形，橙白高对比边框标出范围；可开启「仅显示裁剪」只保留 ROI 内容；标注坐标仍保持原始参考纸 mm。",
      template:
        "点选模板：点击摊平图中需要识别的模板区域，以点击位置为基准自动识别其外框尺寸与内部线条（整张标靶纸已屏蔽）。",
    }
    el("wbStageHint").textContent = lineHints[t] || hints[t] || ""
    el("wbGlCanvas").style.cursor = t === "browse" ? "grab" : "crosshair"
    wbRender()
  }
  function closestOnSegment(p: Pt, a: Pt, b: Pt): Pt {
    var vx = b[0] - a[0],
      vy = b[1] - a[1],
      l2 = vx * vx + vy * vy
    if (l2 < 1e-9) return [...a]
    var t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / l2))
    return [a[0] + t * vx, a[1] + t * vy]
  }
  function wbSnapPoint(p: Pt): Pt {
    // 绘图相对上个顶点，编辑相对拖动起点。正交锁住一个轴，吸附不能改写该轴。
    var drag = wb.drag && wb.drag.kind === "edit" ? wb.drag : null
    var anchor = drag ? drag.vertex : wb.active[wb.active.length - 1]
    var lock = wb.ortho && anchor ? (Math.abs(p[0] - anchor[0]) >= Math.abs(p[1] - anchor[1]) ? 1 : 0) : -1
    wb.lastSnapKind = lock < 0 ? "无" : lock ? "正交水平" : "正交垂直"
    if (lock >= 0) {
      p = [...p]
      p[lock] = anchor[lock]
    }
    if (!wb.snap && !wb.endpointSnap) return p
    var node: Pt | null = null,
      line: Pt | null = null,
      nd = 11 / wb.scale,
      ld = 9 / wb.scale
    function moving(v: Pt) {
      return drag && wbDistance(v, drag.vertex) < 0.001
    }
    function consider(path: Pick<Stroke, "pts" | "n">) {
      var pts = path.pts
      if (wb.endpointSnap)
        pts.forEach(function (v) {
          if (moving(v) || (lock >= 0 && Math.abs(v[lock] - p[lock]) > 1e-7)) return
          var d = wbDistance(v, p)
          if (d < nd) {
            nd = d
            node = [...v]
          }
        })
      if (!wb.snap) return
      for (var i = 0; i < path.n; i++) {
        var a = pts[i],
          b = pts[(i + 1) % pts.length]
        if (moving(a) || moving(b)) continue
        var q: Pt
        if (lock < 0 || a[lock] === b[lock]) {
          if (lock >= 0 && a[lock] !== p[lock]) continue
          q = closestOnSegment(p, a, b)
          if (!wb.endpointSnap && (!wbDistance(a, q) || !wbDistance(b, q))) continue
        } else {
          var t = (p[lock] - a[lock]) / (b[lock] - a[lock])
          if (t <= 0 || t >= 1) continue
          q = [...p]
          q[1 - lock] = a[1 - lock] + t * (b[1 - lock] - a[1 - lock])
        }
        var d = wbDistance(p, q)
        if (d < ld) {
          ld = d
          line = q
        }
      }
    }
    wbEachPath(consider)
    if (wb.active.length >= 2) consider({ pts: wb.active, n: wb.active.length - 1 })
    if (node) {
      wb.lastSnapKind = "线段端点"
      return node
    }
    if (line) {
      wb.lastSnapKind = "线段点"
      return line
    }
    if (wb.snap) {
      var step = gridStep(wb.scale)
      var grid = p.map(function (v, i) {
        return i === lock ? v : Math.round(v / step) * step
      }) as Pt
      if (wbDistance(grid, p) <= 12 / wb.scale) {
        wb.lastSnapKind = "网格"
        return grid
      }
    }
    return p
  }
  function wbAddPoint(plane: Pt) {
    var p = wbSnapPoint(plane)
    if (wb.active.length) {
      var last = wb.active[wb.active.length - 1]
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 4 / wb.scale) return // 双击去重
    }
    if (
      wb.endpointSnap &&
      wb.active.length >= 3 &&
      (!wb.ortho || p[0] === wb.active[0][0] || p[1] === wb.active[0][1]) &&
      wbDistance(p, wb.active[0]) < 6 / wb.scale
    ) {
      wbEndSegment(true, true)
      return
    }
    wbPush()
    wb.active.push(p)
    wb.activeLayer = wb.tool as Group
    wbUpdateCounts()
    wbRender()
  }
  function wbEndSegment(pushHist?: boolean, close?: boolean) {
    if (!wb.active.length) return
    if (pushHist === false) {
      wb.active = []
      wbUpdateCounts()
      wbRender()
      return
    }
    if (wb.active.length < 2) {
      wb.active = []
      wbUpdateCounts()
      wbRender()
      return
    }
    wbPush()
    wb.segments[wb.activeLayer].push({
      points: wb.active.slice(),
      closed: wb.active.length > 2 && (close === true || (close !== false && wb.autoClose)),
    })
    wb.active = []
    wbSync()
  }
  function wbDeleteNode(plane: Pt) {
    var tol = 10 / wb.scale,
      layer: Group = wb.tool === "inner" ? "inner" : "outer"
    var list = wb.segments[layer]
    for (var i = 0; i < list.length; i++) {
      for (var j = 0; j < list[i].points.length; j++) {
        if (Math.hypot(list[i].points[j][0] - plane[0], list[i].points[j][1] - plane[1]) <= tol) {
          wbPush()
          list[i].points.splice(j, 1)
          if (list[i].points.length < 2) list.splice(i, 1)
          wbSync()
          return true
        }
      }
    }
    return false
  }
  function wbFit(keepCrop?: boolean) {
    var pts: Pt[] = []
    wbEachPath(function (path) {
      pts.push.apply(pts, path.pts)
    }, true)
    if (!pts.length && wb.imageHull) pts = wb.imageHull.slice()
    if (!pts.length)
      wb.sheets.forEach(function (s) {
        pts.push.apply(pts, s)
      })
    if (!pts.length)
      pts = [
        [0, 0],
        [200, 300],
      ]
    var xs = pts.map(function (p) {
        return p[0]
      }),
      ys = pts.map(function (p) {
        return p[1]
      })
    var minX = Math.min.apply(null, xs),
      maxX = Math.max.apply(null, xs)
    var minY = Math.min.apply(null, ys),
      maxY = Math.max.apply(null, ys)
    if (maxX - minX < 1) maxX = minX + 1
    if (maxY - minY < 1) maxY = minY + 1
    wb.viewCenter = [(minX + maxX) / 2, (minY + maxY) / 2]
    wb.scale = Math.min((wb.cssW - 80) / (maxX - minX), (wb.cssH - 80) / (maxY - minY))
    wb.theta = 0
    if (!keepCrop) wb.crop = null
    wbRender()
  }
  function wbZoomAt(px: Pt, factor: number) {
    var before = screenToPlane(px)
    wb.scale = Math.max(0.05, Math.min(40, wb.scale * factor))
    var c = Math.cos(wb.theta),
      s = Math.sin(wb.theta)
    var dx = (px[0] - wb.cssW / 2) / wb.scale,
      dy = (px[1] - wb.cssH / 2) / wb.scale
    wb.viewCenter = [before[0] - (c * dx + s * dy), before[1] - (-s * dx + c * dy)]
    wbRender()
  }
  function downloadDataUri(uri: string, name: string) {
    var a = document.createElement("a")
    a.href = uri
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
  }
  function scalePending() {
    if (!wb.res?.printScale || wb.res.printScale.mode === scaleMode()) return false
    setFeedback(el("wbFeedback"), "用纸设置已变化，请先重新标定后再导出。", "warn")
    return true
  }
  function wbExportPNG() {
    if (scalePending()) return
    if (!wb.ready || !wb.H || !wb.overlay || !wb.glCanvas) return
    var canvas = document.createElement("canvas")
    canvas.width = wb.glCanvas.width
    canvas.height = wb.glCanvas.height
    var ctx = canvas.getContext("2d")!
    try {
      wb.exporting = true
      wbRender()
      ctx.drawImage(wb.glCanvas, 0, 0)
      ctx.drawImage(wb.overlay, 0, 0)
    } finally {
      wb.exporting = false
      wbRender()
    }
    downloadDataUri(canvas.toDataURL("image/png"), "plate-rectified-" + baseFileName() + ".png")
    setFeedback(el("wbFeedback"), "已导出摊平视图 PNG，包含可见标注。", "success")
  }
  function baseFileName() {
    return (wb.fileName || "photo").replace(/\.[^.]+$/, "")
  }
  function wbExportDXF() {
    if (scalePending()) return null
    if (!window.PlateDxf || !wb.H) {
      setFeedback(el("wbFeedback"), "当前无可导出的摊平几何。", "warn")
      return null
    }
    var out = window.PlateDxf.build(wb)
    if (!out.entities) {
      setFeedback(el("wbFeedback"), "尚无可导出的模板线段。", "warn")
      return null
    }
    downloadDataUri(
      "data:application/dxf;charset=utf-8," + encodeURIComponent(out.content),
      "plate-measure-" + baseFileName() + ".dxf",
    )
    setFeedback(
      el("wbFeedback"),
      "已导出 DXF（毫米单位，按 AUTO_OUTER / AUTO_INNER / OUTER / INNER 分层，共 " +
        out.entities +
        " 条线段）。",
      "success",
    )
    return out
  }
  function wbExportAll() {
    var out = wbExportDXF()
    wbExportPNG()
    if (out) setFeedback(el("wbFeedback"), "已请求下载 DXF 和 PNG。", "success")
  }
  function wbDistance(a: Pt, b: Pt) {
    return Math.hypot(a[0] - b[0], a[1] - b[1])
  }
  function wbValidEdge(edge: Edge) {
    return (
      Array.isArray(edge) &&
      edge.length === 2 &&
      edge.every(function (p) {
        return Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
      }) &&
      wbDistance(edge[0], edge[1]) > 1e-4
    )
  }
  // 将手绘折线和自动识别的独立边映射为相同的编辑记录。
  function wbEachPath(fn: (path: Stroke) => void, includeHidden?: boolean) {
    ;(["outer", "inner"] as const).forEach(function (kind) {
      ;[false, true].forEach(function (auto) {
        var layer: Layer = auto ? (kind === "outer" ? "autoOuter" : "autoInner") : kind
        if (!includeHidden && !wb.layers[layer]) return
        var list = (auto ? wb.auto : wb.segments)[kind]
        list.forEach(function (s, index) {
          var pts = Array.isArray(s) ? s : s.points,
            closed = !Array.isArray(s) && !!s.closed && pts.length > 2
          fn({
            pts: pts,
            closed: closed,
            n: closed ? pts.length : pts.length - 1,
            kind: kind,
            auto: auto,
            list: list,
            index: index,
            layer: layer,
          })
        })
      })
    })
  }
  function wbResetFocus() {
    clearTimeout(wb.hoverTimer)
    wb.linePreview = wb.preview = wb.selection = wb.drag = null
    if (lineHints[wb.tool]) el("wbStageHint").textContent = lineHints[wb.tool]
    if (el("wbPickState")) el("wbPickState").hidden = true
  }
  const lineHints: Record<string, string> = {
    extend: "定长延长：设置增加量，点击靠近要延长的一端。",
    meet: "两线交接：依次点击两条线要移动的端部。",
    reach: "延至边界：先选边界，再点要延长的一端。",
    trim: "修剪：先选边界，再点击要切除的一侧。",
  }
  function lineAction(p: Pt, commit: boolean) {
    wb.preview = null
    wb.linePreview = null
    const hit = wbHit(p, false),
      first = wb.selection,
      mode = wb.tool
    const warn = (text: string) => {
      if (commit) {
        setFeedback(el("wbFeedback"), text, "warn")
        wbRender()
      }
    }
    if (!hit) return warn("请点在可见线段上")
    hit.point = p
    if (mode !== "extend" && !first) {
      if (commit) {
        wbSelect(hit)
        el("wbStageHint").textContent =
          { meet: "点第二条线要移动的一端", reach: "点击要延伸的一端", trim: "点击交点一侧要切掉的部分" }[
            mode
          ] + " · Esc 取消"
      } else wb.preview = hit.edge
      return
    }
    if (
      first &&
      first.path.list === hit.path.list &&
      first.path.index === hit.path.index &&
      first.i === hit.i
    )
      return warn("请选另一条线，Esc 取消")
    const hits = mode === "extend" ? [hit] : [first!, hit]
    const result = PlateLineEdit.plan(
      mode,
      { edge: hits[0].edge, point: hits[0].point! },
      hits[1] && { edge: hits[1].edge, point: p },
      el("wbExtendMm").valueAsNumber,
    )
    if (!result.ok) return warn(result.reason)
    if (!commit) {
      wb.linePreview = result
      return
    }
    wbPush()
    wbResetFocus()
    PlateLineEdit.apply(hits as import("./geometry.ts").LineHit[], result.edges)
    hits.forEach(({ path, edge }, i) => {
      if (path.auto && edge.some((v, k) => wbDistance(v, result.edges[i][k]) > 1e-6)) {
        wb.auto.modified = true
        if (path.kind === "outer") wb.auto.sizeMm = null
      }
    })
    wbSync()
    setFeedback(
      el("wbFeedback"),
      "线段已更新 · 可用 Ctrl+Z 撤销。" + (wb.auto.modified && !wb.auto.sizeMm ? "请检查外框闭合情况。" : ""),
      "success",
    )
  }
  function wbHit(p: Pt, endpoints: boolean): Hit | null {
    var best = null,
      limit = 10 / wb.scale,
      node = null,
      radius = 10 / wb.scale
    wbEachPath(function (path) {
      for (var i = 0; i < path.n; i++) {
        var a = path.pts[i],
          b = path.pts[(i + 1) % path.pts.length]
        var hit: Hit = { path: path, i: i, edge: [a, b] }
        var d = wbDistance(p, closestOnSegment(p, a, b))
        if (d < limit) {
          limit = d
          best = hit
        }
        if (!endpoints) continue
        ;[a, b].forEach(function (v) {
          var dist = wbDistance(v, p)
          if (dist < radius) {
            radius = dist
            node = hit
            node.vertex = v
          }
        })
      }
    })
    return node || best
  }
  function wbSelect(hit: Hit | null) {
    wb.selection = hit
    wb.preview = null
    var pill = el("wbPickState")
    if (pill) {
      pill.hidden = !hit
      if (hit)
        pill.textContent =
          (hit.path.kind === "outer" ? "外框 " : "内线 ") +
          wbDistance(hit.edge[0], hit.edge[1]).toFixed(2) +
          " mm"
    }
    wbRender()
  }
  function wbRemove(hit: Hit) {
    if (!hit) return
    var path = hit.path,
      i = hit.i,
      pts = path.pts
    wbPush()
    wbResetFocus()
    // 删除折线中的一条边不能把相邻的两个端点重新连接起来。
    var pieces = path.closed
      ? [pts.slice(i + 1).concat(pts.slice(0, i + 1))]
      : [pts.slice(0, i + 1), pts.slice(i + 1)]
    path.list.splice(path.index, 1)
    pieces.forEach(function (p) {
      if (p.length > 1) (path.list as Segment[]).push({ points: p, closed: false })
    })
    if (path.auto) {
      wb.auto.modified = true
      if (path.kind === "outer") wb.auto.sizeMm = null
    }
    wbSync()
    setFeedback(el("wbFeedback"), "已删除一条线段，可撤销。", "info")
  }
  function wbMoveVertex(drag: DragEdit) {
    if (!drag.cur || wbDistance(drag.vertex, drag.cur) < 0.01) return
    const paths: { p: Pt; path: Stroke }[] = []
    let collapse = false
    wbEachPath(function (path) {
      if (path.layer !== drag.hit.path.layer) return
      path.pts.forEach(function (p, i) {
        if (wbDistance(p, drag.vertex) > 0.001) return
        if (
          path.pts.some(function (q, j) {
            return j !== i && wbDistance(q, drag.cur!) < 0.01
          })
        )
          collapse = true
        paths.push({ p: p, path: path })
      })
    })
    if (collapse) {
      setFeedback(el("wbFeedback"), "端点不能重合。", "warn")
      return
    }
    wbPush()
    paths.forEach(function (v) {
      v.p[0] = drag.cur![0]
      v.p[1] = drag.cur![1]
      if (v.path.auto) {
        wb.auto.modified = true
        if (v.path.kind === "outer") wb.auto.sizeMm = null
      }
    })
    wbSync()
    wbSelect(drag.hit)
  }
  function wbFindLine(p: Pt) {
    var api = window.PlateTemplateExtract
    if (!api || !api.pickLine) return null
    var edge = api.pickLine(wb as Parameters<typeof api.pickLine>[0], p, 10 / wb.scale)
    return edge && wbValidEdge(edge) ? edge : null
  }
  function wbPickAt(plane: Pt) {
    wbResetFocus()
    var hit = wbHit(plane, false)
    if (hit) {
      wbSelect(hit)
      setFeedback(el("wbFeedback"), "已选中已有线段，可切换编辑或按 Delete 删除。", "info")
      return hit.edge
    }
    var edge
    try {
      edge = wbFindLine(plane)
    } catch (e) {
      setFeedback(el("wbFeedback"), e instanceof Error ? e.message : String(e), "error")
      wbRender()
      return null
    }
    if (!edge) {
      setFeedback(el("wbFeedback"), "附近未找到可信线段，请放大后点在线上。", "warn")
      wbRender()
      return null
    }
    wbPush()
    wb.layers.inner = true
    wb.segments.inner.push({ points: structuredClone(edge), closed: false })
    wbSync()
    wbSelect(wbHit(closestOnSegment(plane, edge[0], edge[1]), false))
    setFeedback(el("wbFeedback"), "已补入一条内线，可撤销或编辑端点。", "success")
    return edge
  }
  function wbHover(p: Pt) {
    clearTimeout(wb.hoverTimer)
    wb.preview = null
    if (lineHints[wb.tool]) return lineAction(p, false)
    if (!["pick", "edit", "delete"].includes(wb.tool)) return
    var hit = wbHit(p, wb.tool === "edit")
    if (hit) {
      wb.preview = hit.edge
      return
    }
    if (wb.tool !== "pick") return
    wb.hoverTimer = setTimeout(function () {
      try {
        wb.preview = wbFindLine(p)
        wbRender()
      } catch (_) {
        wb.preview = null
      }
    }, 120)
  }
  async function requestExtraction() {
    const source = wb.sourceCanvas,
      H = wb.H,
      res = wb.res,
      fb = el("wbFeedback")
    if (!source || !H || !res) return wbAutoExtract()
    if (review.busy() || PlateStudio.busy() || wb.drag || wb.active.length || wb.auto.audit?.applied) {
      setFeedback(fb, "请结束当前任务或绘制，并先撤销外框校正。", "warn")
      return
    }
    if (importing) {
      setFeedback(fb, "正在加载或重新标定，请稍后再提取。", "warn")
      return
    }
    const ticket = nextPhotoTicket(),
      revision = editEpoch
    setFeedback(fb, "正在后台重新提取外框与内线…", "info")
    try {
      const { width, height } = source,
        ctx = source.getContext("2d", { willReadFrequently: true })
      if (!ctx) throw Error("无法读取照片")
      const view = wb.nominalView as { H: number[][]; sheets: Pt[][]; imagePlaneBounds: Bounds | null } | null
      const packet = await extractTemplate(
        {
          width,
          height,
          rgba: ctx.getImageData(0, 0, width, height).data,
          H: view?.H ?? H,
          sheets: view?.sheets ?? wb.sheets,
          cam: wb.cam,
          dist: wb.dist,
          res: { markers: res.markers },
          imagePlaneBounds: view ? view.imagePlaneBounds : (wb.imagePlaneBounds ?? null),
        },
        beginPhase() !== undefined,
        false,
        templateModule(),
      )
      if (ticket !== photoTicket || source !== wb.sourceCanvas) return
      if (
        revision !== editEpoch ||
        wb.H !== H ||
        wb.active.length ||
        wb.drag ||
        review.busy() ||
        PlateStudio.busy()
      ) {
        setFeedback(fb, "工作台状态已变化，未覆盖当前编辑。", "warn")
        return
      }
      return wbRecognize(null, packet)
    } catch (e) {
      if (ticket === photoTicket) setFeedback(fb, "重新提取失败：" + String(e), "error")
    }
  }
  function wbAutoExtract() {
    return wbRecognize(null)
  }
  function wbTemplatePickAt(plane: Pt) {
    return wbRecognize(plane)
  }
  function wbRecognize(plane: Pt | null, packet?: Packet) {
    var fb = el("wbFeedback"),
      api = window.PlateTemplateExtract
    if (!wb.H || !wb.sourceCanvas || !api) {
      setFeedback(fb, "请先加载照片和模板识别模块。", "warn")
      return null
    }
    try {
      const extraction = beginPhase()
      const out = packet
        ? api.restoreWorker(wb as Parameters<typeof api.autoDetect>[0], packet)
        : api.autoDetect(wb as Parameters<typeof api.autoDetect>[0], plane ? { clickPlane: plane } : {})
      endPhase(packet ? "restoreTemplate" : "extract", extraction)
      const edges = out?.outer
      if (
        !out ||
        !Array.isArray(edges) ||
        edges.length < 3 ||
        !edges.every(wbValidEdge) ||
        (out.sizeMm &&
          (!Array.isArray(out.sizeMm) ||
            out.sizeMm.length !== 2 ||
            !out.sizeMm.every(function (m: number) {
              return Number.isFinite(m) && m > 0
            }))) ||
        !edges.every(function (e, i) {
          return wbDistance(e[1], edges[(i + 1) % edges.length][0]) < 0.1
        }) ||
        (plane &&
          !pointInHull(
            plane,
            edges.map(function (e) {
              return e[0]
            }),
          ))
      ) {
        setFeedback(
          fb,
          plane ? "点击处未找到可信闭合模板，未更改已有线段。" : "未找到可信闭合外框，请点选模板或手动绘制。",
          "warn",
        )
        return null
      }
      var next = structuredClone({
        outer: edges,
        inner: (out.inner || []).filter(wbValidEdge),
        sizeMm: out.sizeMm || null,
      })
      if (wb.auto.audit?.applied) {
        setFeedback(fb, "请先撤销外框校正，再重新提取模板。", "warn")
        return null
      }
      if (wb.auto.modified && !window.confirm("替换手工修改过的自动线段？手绘线会保留，替换后可撤销。"))
        return null
      wbResetFocus()
      wbPush()
      wb.auto = next
      wb.layers.autoOuter = wb.layers.autoInner = true
      wbSync()
      setFeedback(
        fb,
        (plane ? "已选中模板" : "自动识别完成") +
          "：外框 " +
          edges.length +
          " 边，内线 " +
          next.inner.length +
          " 条。按住 B 对比底图。",
        "success",
      )
      return out
    } catch (e) {
      setFeedback(fb, "模板提取失败：" + (e instanceof Error ? e.message : String(e)), "error")
      return null
    }
  }
  async function wbRedetect() {
    if (!wb.sourceFile) {
      setFeedback(el("wbFeedback"), "当前无可重绘的源图，请重新拖入照片。", "warn")
      return
    }
    const ticket = nextPhotoTicket()
    importing = ticket
    try {
      var file = wb.sourceFile,
        revision = editEpoch
      setFeedback(el("wbFeedback"), "正在重新标定…", "info")
      var wasm: Engine | undefined = await ensureWasm()
      var prep = await prepareFocal(file)
      if (prep.focalError) {
        prep.bitmap?.close?.()
        throw new Error(prep.focalError)
      }
      var out = await decodeAndAnalyze(file, wasm, prep.focalValue, prep.bitmap, undefined, false, ticket)
      if (
        ticket !== photoTicket ||
        file !== wb.sourceFile ||
        revision !== editEpoch ||
        wb.active.length ||
        wb.drag
      ) {
        if (ticket === photoTicket)
          setFeedback(el("wbFeedback"), "编辑已变化，保留当前线段，请结束编辑后重新标定。", "warn")
        out.bitmap?.close?.()
        return
      }
      var thickness = updateThickness(false)
      var focal = { value: prep.focalValue, source: prep.source }
      if (!renderAnalysis(out, file, thickness, focal))
        setFeedback(el("wbFeedback"), "重新标定失败，保留原结果。", "warn")
    } catch (e) {
      if (ticket === photoTicket)
        setFeedback(
          el("wbFeedback"),
          "重绘识别失败：" + (e instanceof Error ? e.message : String(e)),
          "error",
        )
    } finally {
      if (importing === ticket) importing = 0
    }
  }
  function wbLoad(
    res: Analysis,
    bitmap: BitmapSource,
    fileName: string,
    w: number,
    h: number,
    sourceFile?: File,
    packet?: Packet,
    cached = false,
  ) {
    // 同一张照片「重绘识别 / 调焦距复算」时保留手工标注、裁剪与图层开关；换照片才重置
    window.PlateStudio.invalidate()
    var sameFile = !!wb.H && !!sourceFile && sourceFile === wb.sourceFile
    if (
      sameFile &&
      (wb.auto.audit?.applied || JSON.stringify(wb.res?.cameraProfile) !== JSON.stringify(res.cameraProfile))
    ) {
      if (
        wb.auto.modified ||
        wb.segments.outer.length ||
        wb.segments.inner.length ||
        wb.auto.audit?.checks.length
      ) {
        bitmap.close?.()
        throw Error("镜头或外框校正已改变，请先保存项目并撤销校正或重新导入原图，以免混用不同坐标。")
      }
      sameFile = false
    }
    if (sameFile && wb.res?.printScale?.mode !== res.printScale?.mode) {
      wb.history = []
      wb.future = []
      delete wb.auto.audit
    }
    if (sameFile)
      PlatePrintScale.rescale(
        wb,
        (res.printScale?.factor || 1) / (wb.res?.printScale?.factor || 1),
        (res.printScale?.factorY ?? res.printScale?.factor ?? 1) /
          (wb.res?.printScale?.factorY ?? wb.res?.printScale?.factor ?? 1),
      )
    wb.res = res
    resetSheetCheck(res)
    if (!sameFile) delete wb.auto.audit
    wb.fileName = fileName || ""
    wb.imgW = w
    wb.imgH = h
    wb.sourceFile = sourceFile || wb.sourceFile || null
    // 保留一份源图画布供「重绘识别 / 点选识别」复用，随后释放 ImageBitmap
    var srcCanvas = document.createElement("canvas")
    srcCanvas.width = w
    srcCanvas.height = h
    var sctx = srcCanvas.getContext("2d", { willReadFrequently: true })!
    sctx.drawImage(bitmap || el("photoThumb"), 0, 0, w, h)
    wb.sourceCanvas = srcCanvas
    wb.H = planeH()
    if (res.cameraFit && res.cameraProfile) {
      const { fx, fy, cx, cy, k1, k2, p1, p2 } = res.cameraProfile
      wb.H = res.cameraFit.H
      wb.cam = { fx, fy, cx, cy }
      wb.dist = { k1, k2, p1, p2 }
      el("wbStatusPill").textContent = "单靶 · 已应用相机预标定"
    } else if (res.selfcal && res.selfcal.camera && res.selfcal.coefficients) {
      wb.cam = res.selfcal.camera
      wb.dist = res.selfcal.coefficients
      el("wbStatusPill").textContent = "摊平：D1 校正 · " + res.selfcal.model
    } else {
      wb.cam = null
      wb.dist = null
      el("wbStatusPill").textContent =
        res.multitarget?.sheets.length === 1 ? "单靶透视已完成 · 未校正镜头" : "多靶透视已完成 · 未校正镜头"
    }
    Object.assign(wb, imageFootprint(wb.H, w, h, wb.cam, wb.dist))
    wb.sheets = buildSheets(res)
    var factor = res.printScale?.factor || 1
    wb.nominalView = null
    const factorY = res.printScale?.factorY ?? factor
    if (factor !== 1 || factorY !== 1) {
      wb.nominalView = {
        res,
        H: wb.H,
        cam: wb.cam,
        dist: wb.dist,
        sourceCanvas: srcCanvas,
        imagePlaneBounds: wb.imagePlaneBounds,
        sheets: wb.sheets,
      }
      wb.H = PlatePrintScale.transform(wb.H!, factor, factorY)
      var scalePoint = ([x, y]: Pt): Pt => [x * factor, y * factorY]
      wb.sheets = wb.sheets.map((s) => s.map(scalePoint))
      if (wb.imageHull) wb.imageHull = wb.imageHull.map(scalePoint)
      if (wb.imagePlaneBounds)
        wb.imagePlaneBounds = Object.fromEntries(
          Object.entries(wb.imagePlaneBounds).map(([key, v]) => [
            key,
            v * (key.endsWith("Y") ? factorY : factor),
          ]),
        ) as Bounds
    }
    const allPts: Pt[] = []
    wb.sheets.forEach(function (s) {
      s.forEach(function (p) {
        allPts.push(p)
      })
    })
    wb.hull = convexHull(allPts)
    baseView = wb.H
      ? {
          H: wb.H,
          sheets: wb.sheets,
          imageHull: wb.imageHull,
          bounds: wb.imagePlaneBounds,
          nominal: wb.nominalView,
        }
      : null
    delete res.correction
    if (!sameFile) {
      wb.segments = { outer: [], inner: [] }
      wb.active = []
      wb.auto = { outer: [], inner: [], sizeMm: null }
      wb.compare = false
      wb.history = []
      wb.future = []
      wb.crop = null
      wb.mouseInside = false
      wb.drag = null
      wb.mousePlane = null
      wbUpdateLayerButtons()
    }
    if (el("wbPickState")) el("wbPickState").hidden = true
    el("workbenchSection").hidden = false
    document.body.classList.add("has-workbench")
    if (!wbInitGL()) {
      if (bitmap && bitmap.close) bitmap.close()
      return
    }
    var gl = wb.gl
    if (!gl) return
    gl.bindTexture(gl.TEXTURE_2D, wb.tex)
    const upload = beginPhase()
    // JPEG：复用原始画布读出的 sRGB RGBA，避免从第二张画布再次转换。
    const pixels = packet?.uploadPixels
    if (packet) delete packet.uploadPixels
    if (pixels && pixels.byteLength === w * h * 4) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        w,
        h,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      )
      // Worker 独占移交的缓冲在上传后不再使用，支持 transfer 的浏览器可主动释放。
      const buffer = pixels.buffer
      if (buffer instanceof ArrayBuffer && "transfer" in buffer && typeof buffer.transfer === "function")
        buffer.transfer(0)
    } else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas)
    endPhase("upload", upload)
    if (bitmap && typeof bitmap.close === "function") bitmap.close()
    wbResize()
    wbFit(sameFile)
    wbSetTool("browse")
    wbUpdateCounts()
    if (cached) {
      setFeedback(el("wbFeedback"), "已复用本批次的标定和图纸。", "info")
      return
    }
    if (sameFile && wb.auto.modified) {
      setFeedback(el("wbFeedback"), "已重新摊平，保留已编辑线段。若需替换，请执行自动提取。", "info")
      wbSync()
    } else if (wbRecognize(null, packet)) wbFit(true)
  }

  function renderAnalysis(
    out: Result,
    file: File,
    thickness: Thickness,
    focal: { value: number | null; source: string },
  ) {
    var fb = el("photoFeedback")
    var res = out.result,
      elapsed = out.elapsedMs,
      w = out.width,
      h = out.height
    el("photoCap").textContent =
      file.name + " · " + w + "×" + h + " · " + (file.size / 1024 / 1024).toFixed(2) + " MB"
    if (!res.ok) {
      if (out.bitmap && out.bitmap.close) out.bitmap.close()
      setFeedback(
        fb,
        "WASM 输入错误：" + (res.error && res.error.message ? res.error.message : "未知错误"),
        "error",
      )
      return false
    }
    if (
      res.layout_error ||
      res.multitarget_error ||
      !(res.selfcal?.solution?.plane_to_image || res.multitarget?.plane_to_image)
    ) {
      if (out.bitmap && out.bitmap.close) out.bitmap.close()
      setFeedback(
        fb,
        "未能识别有效角标。请把标靶贴平，拍全四个角标，避开反光后重新选照片。原因：" +
          (res.layout_error || res.multitarget_error || "缺少摊平几何") +
          "。工作台未更新。",
        "error",
      )
      return false
    }
    if (wb.sourceFile !== file) {
      wb.auto = { outer: [], inner: [], sizeMm: null }
      if (el("resultDetails")) el("resultDetails").open = false
    }
    const previousArgs = wb.lastSummaryArgs,
      previousSummary = wb.lastSummary
    wb.lastSummaryArgs = { res: res, elapsed: elapsed, selected: state.selected, thickness: thickness }
    wb.lastSummary = null
    try {
      wbLoad(res, out.bitmap, file.name, w, h, file, out.packet, out.cached)
      delete out.packet
    } catch (error) {
      wb.lastSummaryArgs = previousArgs
      wb.lastSummary = previousSummary
      throw error
    }
    if (!wb.lastSummary) {
      wb.lastSummary = formatResultSummary(res, elapsed, state.selected, thickness)
      renderPhotoMessages(wb.lastSummary)
    }
    showCompleted(res, elapsed, wb.lastSummary.measure)
    return true
  }
  function clearWorkbench() {
    resetSheetCheck()
    nextPhotoTicket()
    baseView = null
    currentModel = outerModel({})
    lineList = []
    draftShape = null
    activePhoto = null
    // 常驻 details 的回调会通过核对表闭包持有源画布和对应的细栅格。
    el("dimensionCheck").ontoggle = null
    el("dimensionPanel").replaceChildren()
    el("outlineMount").replaceChildren()
    previewScale = selectedPair = null
    wbResetFocus()
    window.PlateStudio.invalidate()
    if (pointerFrame) cancelAnimationFrame(pointerFrame)
    pointerFrame = 0
    pointerDirty = false
    if (wb.sourceCanvas) wb.sourceCanvas.width = 0
    if (frameCanvas) frameCanvas.width = 0
    if (wb.ready && wb.gl && wb.ctx && wb.overlay) {
      const gl = wb.gl
      gl.bindTexture(gl.TEXTURE_2D, wb.tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.clear(gl.COLOR_BUFFER_BIT)
      wb.ctx.clearRect(0, 0, wb.overlay.width, wb.overlay.height)
    }
    Object.assign(wb, {
      H: null,
      coordVersion: null,
      nominalView: null,
      sourceFile: null,
      sourceCanvas: null,
      res: null,
      lastSummary: null,
      lastSummaryArgs: null,
      fileName: "",
      cam: null,
      dist: null,
      sheets: [],
      hull: [],
      imageHull: null,
      imagePlaneBounds: null,
      mouseInside: false,
      compare: false,
      spaceDown: false,
      auto: { outer: [], inner: [], sizeMm: null },
      segments: { outer: [], inner: [] },
      active: [],
      history: [],
      future: [],
      crop: null,
      theta: 0,
    })
    for (const id of ["workbenchSection", "photoRow", "resultCard", "dimensionCheck", "wbCoordBar"])
      el(id).hidden = true
    document.body.classList.remove("has-workbench")
    el("photoThumb").removeAttribute("src")
    el("photoInput").value = ""
    for (const id of [
      "photoFeedback",
      "photoCap",
      "wbFeedback",
      "projectStatus",
      "precisionSummary",
      "resultBrief",
      "wbSaveState",
    ])
      if (el(id)) el(id).textContent = ""
    delete el("photoFeedback").dataset.completed
    el("dropzone").focus({ preventScroll: true })
  }
  let editEpoch = 0,
    importing = 0
  let photoScan = new AbortController()
  function nextPhotoTicket() {
    photoScan.abort()
    photoScan = new AbortController()
    cancelTemplate()
    importing = 0
    return ++photoTicket
  }
  var photoTicket = 0
  async function analyzePhotoFile(
    file: File,
    opts?: {
      keepBatch?: boolean
      profile?: CameraProfile | null
      cached?: import("./batch-review.ts").BatchRow
    },
  ) {
    opts = opts || {}
    var fb = el("photoFeedback")
    if (!file) return
    var isImage = /^image\//.test(file.type) || /\.(jpe?g|png|webp|bmp)$/i.test(file.name)
    if (!isImage) {
      setFeedback(fb, "请选择图片文件（JPG / PNG / WebP）。", "error")
      return
    }
    if (file.size > 80 * 1024 * 1024) {
      setFeedback(fb, "图片超过 80 MB，请压缩后重试。", "error")
      return
    }
    var thickness = updateThickness(false)
    if (!thickness.ok) {
      el("advancedSection").open = true
      setFeedback(fb, "请先修正高级参数中的标靶厚度：" + thickness.error, "error")
      return
    }
    var ticket = nextPhotoTicket()
    importing = ticket
    var url = URL.createObjectURL(file)
    try {
      setFeedback(fb, "正在加载照片并初始化 WASM…", "info")
      renderWasmLoading()
      var wasm: Engine | undefined = await ensureWasm()
      renderWasmReady(wasm.version)
      const decoding = beginPhase()
      var prep = await prepareFocal(file)
      endPhase("decode", decoding)
      if (ticket !== photoTicket) {
        prep.bitmap?.close?.()
        return
      }
      if (prep.focalError) {
        el("focalPx").setAttribute("aria-invalid", "true")
        el("advancedSection").open = true
        if (prep.bitmap && prep.bitmap.close) prep.bitmap.close()
        setFeedback(fb, prep.focalError, "error")
        return
      }
      el("focalPx").setAttribute("aria-invalid", "false")
      var focal = { value: prep.focalValue, source: prep.source }
      el("photoRow").hidden = false
      el("photoThumb").src = url
      const cached = opts.cached
      if (
        cached?.res?.ok &&
        cached.file === file &&
        cached.snapshot &&
        cached.imgW === prep.width &&
        cached.imgH === prep.height &&
        cached.res.printScale?.mode === scaleMode()
      ) {
        const restored: Result = {
          cached: true,
          result: structuredClone(cached.res) as Analysis,
          width: prep.width,
          height: prep.height,
          bitmap: prep.bitmap,
          elapsedMs: 0,
        }
        renderAnalysis(restored, file, thickness, focal)
        return restored
      }
      setFeedback(fb, "正在运行角标识别、A3/A4 版式判定与多靶联合求解…", "info")
      await new Promise(function (r) {
        setTimeout(r, 30)
      })
      if (ticket !== photoTicket) {
        prep.bitmap?.close?.()
        return
      }
      var out = await decodeAndAnalyze(file, wasm, prep.focalValue, prep.bitmap, opts.profile, false, ticket)
      if (ticket !== photoTicket) {
        out.bitmap?.close?.()
        return
      }
      renderAnalysis(out, file, thickness, focal)
      if (opts.keepBatch) return out
    } catch (e) {
      if (ticket !== photoTicket) return
      setFeedback(fb, "识别失败：" + (e instanceof Error ? e.message : String(e)), "error")
      if (!wasm) renderWasmFailed(e)
      throw e
    } finally {
      if (importing === ticket) importing = 0
      setTimeout(function () {
        URL.revokeObjectURL(url)
      }, 15000)
    }
  }

  function init() {
    el("batchReview").addEventListener("plate-reset", nextPhotoTicket)
    el("batchReview").addEventListener("plate-cancel", nextPhotoTicket)
    initCameraPanel(analyzeBoard)
    document.addEventListener("plate-camera-change", () => {
      if (wb.H)
        setFeedback(el("wbFeedback"), "镜头配置已切换。当前图仍沿用上次标定，请重新标定或重新导入。", "warn")
    })
    el("dimensionCheck").addEventListener("toggle", () => {
      previewScale = selectedPair = null
      draftShape = null
      markedGap = null
      if (wb.H) renderEditor()
      wbRender()
    })
    loadSaved()
    document.querySelectorAll<HTMLInputElement>('input[name="paperFmt"]').forEach(function (r) {
      r.checked = r.value === state.selected
      r.addEventListener("change", function () {
        state.userInteracted = true
        selectFormat(r.value, false)
      })
    })
    selectFormat(state.selected, true)
    updateThickness(false)
    // 首次打开展开纸张规格；已有保存选择则折叠，用户可随时手动展开
    try {
      if (localStorage.getItem("plate.paper.seen")) state.firstVisit = false
      localStorage.setItem("plate.paper.seen", "1")
    } catch (_) {
      /* 禁用存储时仅本次有效 */
    }
    el("paperSection").open = false
    el("advancedSection").open = false
    el("paperSection").addEventListener("toggle", function () {
      if (!el("paperSection").open) el("downloadMenu").hidden = true
    })
    // 摘要栏快捷下载：阻止触发 details 折叠，直接下载当前规格单布靶 PDF
    el("quickDownload").addEventListener("click", function (e) {
      e.preventDefault()
      e.stopPropagation()
      var a = document.createElement("a")
      a.href = this.getAttribute("href") || ""
      a.download = this.getAttribute("download") || ""
      document.body.appendChild(a)
      a.click()
      a.remove()
    })

    el("downloadPdf").addEventListener("click", function () {
      el("downloadPdf").href = "data:application/pdf;base64," + btoa(PlateTargets.pdf(state.selected, true))
    })
    // 主下载按钮右侧下拉：多标靶套 PDF、单页 SVG
    var moreBtn = el("moreDownloads"),
      menu = el("downloadMenu")
    function closeMenu() {
      menu.hidden = true
      moreBtn.setAttribute("aria-expanded", "false")
    }
    moreBtn.addEventListener("click", function (e) {
      e.stopPropagation()
      var next = menu.hidden
      menu.hidden = !next
      moreBtn.setAttribute("aria-expanded", next ? "true" : "false")
    })
    menu.addEventListener("click", function (e) {
      if (e.target instanceof HTMLAnchorElement) closeMenu()
    })
    document.addEventListener("click", function (e) {
      if (!menu.hidden && !menu.contains(e.target as Node) && e.target !== moreBtn) closeMenu()
    })
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeMenu()
    })

    el("thicknessMm").addEventListener("input", function () {
      state.userInteracted = true
      updateThickness(false)
    })
    el("thicknessMm").addEventListener("change", function () {
      state.userInteracted = true
      updateThickness(true)
    })
    el("focalPx").addEventListener("input", function () {
      state.focalManual = true
      var v = validateFocal(el("focalPx").value)
      el("focalPx").setAttribute("aria-invalid", v.ok ? "false" : "true")
      el("focalSource").textContent = "手动填写 → f_px=" + (v.value == null ? "未填" : v.value)
    })

    function scaleChanged() {
      clearSheetPreview()
      setScaleMode(scaleMode())
      if (wb.H && wb.res) quickGuide(wb.res)
      if (wb.H && wb.res?.printScale?.mode !== scaleMode())
        el("scaleNote").textContent = "当前图仍使用上次比例，请先点重新标定，再保存或导出。"
      else if (wb.H && wb.res?.printScale)
        el("scaleNote").textContent = PlatePrintScale.describe(wb.res.printScale)
    }
    el("printMode").addEventListener("change", scaleChanged)
    el("printedSpanY").addEventListener("input", scaleChanged)
    el("printedSpan").addEventListener("input", scaleChanged)
    review = window.createPlateReview({
      wb,
      clearWorkbench,
      baseProjection: () => baseView?.H ?? wb.H,
      analyzePhotoFile,
      wbSync,
      wbFit,
      wbRender,
      el,
      wbSetTool,
      state,
      scaleMode,
      setScaleMode,
      finishDraft,
    })
    window.PlateStudio.init({
      wb,
      review,
      el,
      async verifyBare(file, width, height) {
        if (file.size > 80 * 1024 * 1024 || width * height > 50000000) throw Error("补拍照片过大")
        const engine = await ensureWasm(),
          bitmap = await loadBitmap(file)
        if (bitmap.width !== width || bitmap.height !== height) {
          bitmap.close?.()
          throw Error("补拍尺寸或方向不同，请使用相同机位、相同焦段和分辨率。")
        }
        const out = await decodeAndAnalyze(file, engine, null, bitmap, null, true)
        try {
          if (!out.result.ok || !Array.isArray(out.result.markers))
            throw Error("无法检查补拍标靶，请重新拍摄。")
          if (out.result.markers.length) throw Error("补拍仍检测到标靶，请移除全部靶纸后重拍。")
        } finally {
          out.bitmap.close?.()
        }
      },
    })
    for (const name of ["plate-regroup", "plate-close", "plate-revised", "plate-reset"])
      el("batchReview").addEventListener(name, clearSheetPreview)
    for (const id of ["fusionOpen", "copyOpen", "bareOpen"])
      el(id).addEventListener("click", clearSheetPreview)
    window.PlatePrecision.bind(function () {
      clearSheetPreview()
      // 只重算展示和筛选，不调用 wbSync（否则会把照片标成已编辑）。
      if (wb.lastSummaryArgs && wb.H) {
        var a = wb.lastSummaryArgs
        wb.lastSummary = formatResultSummary(a.res, a.elapsed, a.selected, a.thickness)
        renderPhotoMessages(wb.lastSummary)
      }
      review.refresh()
      window.PlateStudio.invalidate()
    })
    el("riskMapToggle").addEventListener("click", function () {
      wb.showRisk = !wb.showRisk
      this.setAttribute("aria-pressed", String(wb.showRisk))
      this.classList.toggle("active", wb.showRisk)
      this.textContent = "外推风险图：" + (wb.showRisk ? "开" : "关")
      el("riskMapLegend").hidden = !wb.showRisk
      wbRender()
    })
    var dz = el("dropzone"),
      input = el("photoInput")
    dz.addEventListener("click", function () {
      input.click()
    })
    dz.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault()
        input.click()
      }
    })
    function handleFiles(files: FileList | null) {
      var list = Array.from(files || [])
      if (!list.length) return
      if (review.busy() || window.PlateStudio.busy()) {
        // 处理期间不覆盖当前批次。
        setFeedback(el("photoFeedback"), "正在处理图片，请先取消或等待批次完成。", "warn")
        return
      }
      if (
        !wb.sourceFile &&
        review.hasProjectRows() &&
        !window.confirm("导入照片会替换当前项目批次，未恢复的原片和编辑不会转入新批次。是否继续？")
      )
        return
      var job = list.length === 1 ? review.openSingle(list[0]) : review.start(list)
      Promise.resolve(job).catch(function (e) {
        setFeedback(el("photoFeedback"), e.message || String(e), "error")
      })
    }
    input.addEventListener("change", function () {
      handleFiles(input.files)
      input.value = ""
    })
    ;["dragenter", "dragover"].forEach(function (ev) {
      dz.addEventListener(ev, function (e) {
        e.preventDefault()
        e.stopPropagation()
        dz.classList.add("dragover")
      })
    })
    ;["dragleave", "drop"].forEach(function (ev) {
      dz.addEventListener(ev, function (e) {
        e.preventDefault()
        e.stopPropagation()
        dz.classList.remove("dragover")
      })
    })
    dz.addEventListener("drop", function (e) {
      var fs = e.dataTransfer && e.dataTransfer.files
      if (fs && fs.length) handleFiles(fs)
    })
    el("wbBatchCancelBtn").addEventListener("click", function () {
      if (batchAbort) batchAbort.abort()
      review.cancel()
    })

    // 工作台工具与视图
    document.querySelectorAll(".tool[data-tool]").forEach(function (b) {
      b.addEventListener("click", function () {
        wbSetTool(b.getAttribute("data-tool")!)
      })
    })
    wbUpdateLayerButtons()
    wbUpdateCounts()
    el("wbGridBtn").textContent = "格栅：关"
    el("wbGridBtn").setAttribute("aria-pressed", "false")
    el("wbLengthsBtn").textContent = "线段长度：关"
    el("wbLengthsBtn").classList.remove("active")
    el("wbLengthsBtn").setAttribute("aria-pressed", "false")
    el("wbLayerAutoOuterBtn").addEventListener("click", function () {
      wbToggleLayer("autoOuter")
    })
    el("wbLayerAutoInnerBtn").addEventListener("click", function () {
      wbToggleLayer("autoInner")
    })
    el("wbLengthsBtn").addEventListener("click", function () {
      wb.showLengths = !wb.showLengths
      var btn = el("wbLengthsBtn")
      btn.textContent = "线段长度：" + (wb.showLengths ? "开" : "关")
      btn.classList.toggle("active", wb.showLengths)
      btn.setAttribute("aria-pressed", wb.showLengths ? "true" : "false")
      wbRender()
    })
    el("wbAutoExtractBtn").addEventListener("click", requestExtraction)
    el("wbDxfBtn").addEventListener("click", wbExportDXF)
    el("wbExportAllBtn").addEventListener("click", wbExportAll)
    el("wbLayerOuterBtn").addEventListener("click", function () {
      wbToggleLayer("outer")
    })
    el("wbLayerInnerBtn").addEventListener("click", function () {
      wbToggleLayer("inner")
    })
    el("wbRedetectBtn").addEventListener("click", wbRedetect)
    el("wbRedetectTopBtn").addEventListener("click", wbRedetect)
    el("wbFitBtn").addEventListener("click", function () {
      wbFit(true)
    })
    el("wbRotateBtn").addEventListener("click", function () {
      wbPush()
      wb.theta += Math.PI / 2
      wbRender()
    })
    el("wbClearCropBtn").addEventListener("click", function () {
      if (wb.crop) {
        wbPush()
        wb.crop = null
        wbRender()
      }
    })
    el("wbCropOnlyBtn").addEventListener("click", function () {
      wb.cropOnly = !wb.cropOnly
      var btn = el("wbCropOnlyBtn")
      btn.textContent = "仅显示裁剪：" + (wb.cropOnly ? "开" : "关")
      btn.classList.toggle("active", wb.cropOnly)
      btn.setAttribute("aria-pressed", wb.cropOnly ? "true" : "false")
      if (wb.cropOnly && !wb.crop)
        setFeedback(
          el("wbFeedback"),
          "已开启「仅显示裁剪」，请先用左侧「裁剪 ROI」工具拖出矩形范围。",
          "info",
        )
      wbRender()
    })
    el("wbGridBtn").addEventListener("click", function () {
      wb.grid = !wb.grid
      this.setAttribute("aria-pressed", String(wb.grid))
      this.classList.toggle("active", wb.grid)
      el("wbGridBtn").textContent = "格栅：" + (wb.grid ? "开" : "关")
      wbRender()
    })
    function showSnapStatus() {
      var modes = [wb.endpointSnap && "端点", wb.snap && "线段/网格", wb.ortho && "正交"].filter(Boolean)
      el("wbSnapState").textContent = "吸附：" + (modes.join(" · ") || "关")
      setPill(el("wbSnapState"), modes.length ? "ok" : "info")
    }
    function snapToggle(id: string, key: "ortho" | "endpointSnap" | "snap", label: string) {
      var btn = el(id)
      if (!btn) return
      function syncButton() {
        btn.textContent = label + "：" + (wb[key] ? "开" : "关")
        btn.classList.toggle("active", wb[key])
        btn.setAttribute("aria-pressed", String(wb[key]))
      }
      btn.addEventListener("click", function () {
        wb[key] = !wb[key]
        syncButton()
        showSnapStatus()
        wbRender()
      })
      syncButton()
    }
    snapToggle("wbSnapBtn", "snap", "线段/网格")
    snapToggle("wbEndpointBtn", "endpointSnap", "端点吸附")
    snapToggle("wbOrthoBtn", "ortho", "正交")
    showSnapStatus()
    el("wbLoupeBtn").addEventListener("click", function () {
      var opts = ["br", "tr", "tl", "bl", "off"],
        labels: Record<string, string> = { br: "右下", tr: "右上", tl: "左上", bl: "左下", off: "关闭" }
      wb.loupePos = opts[(opts.indexOf(wb.loupePos) + 1) % opts.length]
      el("wbLoupeBtn").textContent = "位置：" + labels[wb.loupePos]
      wbRender()
    })
    el("wbLoupeZoomBtn").addEventListener("click", function () {
      var opts = wb.loupeZoomOpts
      wb.loupeZoom = opts[(opts.indexOf(wb.loupeZoom) + 1) % opts.length]
      el("wbLoupeZoomBtn").textContent = "倍率：" + wb.loupeZoom + "×"
      wbRender()
    })
    el("wbUndoBtn").addEventListener("click", wbUndo)
    el("wbRedoBtn").addEventListener("click", wbRedo)
    el("wbCloseSegBtn").addEventListener("click", function () {
      wbEndSegment(true)
    })
    el("wbClearAnnBtn").textContent = "清空手绘"
    el("wbClearAnnBtn").addEventListener("click", function () {
      wbResetFocus()
      wbPush()
      wb.segments = { outer: [], inner: [] }
      wb.active = []
      wbSync()
    })
    el("wbAutoClose").addEventListener("change", function () {
      wb.autoClose = el("wbAutoClose").checked
    })
    el("wbPngBtn").addEventListener("click", wbExportPNG)
    if (window.ResizeObserver) new ResizeObserver(wbResize).observe(el("wbStage"))
    window.addEventListener("resize", function () {
      wbResize()
    })

    // 画布交互：中键/空格平移、滚轮锚点缩放、连续标注、右键结束段
    var gc = el("wbGlCanvas")
    function localPx(e: MouseEvent): Pt {
      var r = gc.getBoundingClientRect()
      return [e.clientX - r.left, e.clientY - r.top]
    }
    gc.addEventListener("contextmenu", function (e) {
      e.preventDefault()
    })
    gc.addEventListener("auxclick", function (e) {
      if (e.button === 1) e.preventDefault()
    })
    gc.addEventListener("mousedown", function (e) {
      if (endSheetTrial) {
        e.preventDefault()
        wbRender()
        return
      }
      if (!wb.H) return
      e.preventDefault()
      var px = localPx(e),
        p = screenToPlane(px)
      if (wb.compare && !wb.spaceDown && e.button === 0) return
      if (e.button === 1 || (e.button === 0 && wb.spaceDown)) {
        wb.drag = { kind: "pan", px: px, center: [...wb.viewCenter] }
        gc.style.cursor = "grabbing"
        return
      }
      if (e.button === 2) {
        if (lineHints[wb.tool]) {
          wbResetFocus()
          wbRender()
        } else wbEndSegment(true)
        return
      }
      if (e.button !== 0) return
      if (wb.tool === "browse" && focusEdge(p)) return
      if (wb.tool === "browse") {
        wb.drag = { kind: "pan", px: px, center: [...wb.viewCenter] }
        gc.style.cursor = "grabbing"
      } else if (wb.tool === "crop") {
        wb.drag = { kind: "crop", start: p, cur: p }
      } else if (wb.tool === "pick") {
        wbPickAt(p)
      } else if (wb.tool === "template") {
        wbTemplatePickAt(p)
      } else if (lineHints[wb.tool]) {
        lineAction(p, true)
      } else if (wb.tool === "edit" || wb.tool === "delete") {
        wbResetFocus()
        var hit = wbHit(p, wb.tool === "edit")
        if (!hit) {
          wbRender()
          setFeedback(el("wbFeedback"), "请点在线段或端点附近。", "info")
          return
        }
        if (wb.tool === "delete") {
          wbRemove(hit)
          return
        }
        wbSelect(hit)
        if (hit.vertex) wb.drag = { kind: "edit", hit: hit, vertex: hit.vertex }
      } else if (e.altKey) {
        wbDeleteNode(p)
      } else {
        wbAddPoint(p)
      }
    })
    gc.addEventListener("mousemove", function (e) {
      if (!wb.H) return
      var px = localPx(e),
        p = screenToPlane(px)
      wb.mousePx = px
      wb.mousePlane = p
      wb.mouseInside = true
      if (wb.drag && wb.drag.kind === "pan") {
        var dx = (px[0] - wb.drag.px[0]) / wb.scale,
          dy = (px[1] - wb.drag.px[1]) / wb.scale
        var c = Math.cos(wb.theta),
          s = Math.sin(wb.theta)
        wb.viewCenter = [wb.drag.center[0] - (c * dx + s * dy), wb.drag.center[1] - (-s * dx + c * dy)]
      } else if (wb.drag && wb.drag.kind === "crop") {
        wb.drag.cur = p
      } else if (wb.drag && wb.drag.kind === "edit") {
        var drag = wb.drag
        drag.cur = wbSnapPoint(p)
        wb.preview = drag.hit.edge.map(function (v) {
          return v === drag.vertex ? drag.cur! : v
        }) as Edge
      } else wbHover(p)
      el("wbCoord").textContent = "鼠标：(" + p[0].toFixed(1) + ", " + p[1].toFixed(1) + ") mm"
      el("wbZoom").textContent =
        "倍率：" +
        wb.scale.toFixed(2) +
        " px/mm · 旋转 " +
        Math.round(((wb.theta * 180) / Math.PI) % 360) +
        "°"
      var inside = pointInHull(p, wb.hull)
      setPill(el("wbExtrap"), inside ? "ok" : "warn")
      el("wbExtrap").textContent = inside ? "有效标靶区" : "外推区（误差放大，建议改用 S4 多标靶）"
      if (
        (wb.endpointSnap || wb.snap || wb.ortho) &&
        (wb.tool === "outer" || wb.tool === "inner" || wb.drag?.kind === "edit")
      ) {
        if (wb.drag?.kind !== "edit") wbSnapPoint(p)
        el("wbSnapState").textContent = "吸附：" + wb.lastSnapKind
      } else showSnapStatus()
      renderPointer()
    })
    function endDrag() {
      if (wb.drag && wb.drag.kind === "edit") {
        wbMoveVertex(wb.drag)
        wb.preview = null
      } else if (wb.drag && wb.drag.kind === "crop") {
        var a = wb.drag.start,
          b = wb.drag.cur
        if (Math.abs(b[0] - a[0]) > 5 && Math.abs(b[1] - a[1]) > 5) {
          wbPush()
          wb.crop = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]
        }
      }
      wb.drag = null
      gc.style.cursor = wb.tool === "browse" ? "grab" : "crosshair"
      wbRender()
    }
    gc.addEventListener("mouseup", endDrag)
    gc.addEventListener("mouseleave", function () {
      wb.mouseInside = false
      clearTimeout(wb.hoverTimer)
      wb.linePreview = wb.preview = null
      endDrag()
    })
    gc.addEventListener("dblclick", function (e) {
      e.preventDefault()
      wbEndSegment(true)
    })
    gc.addEventListener(
      "wheel",
      function (e) {
        if (!wb.H) return
        e.preventDefault()
        wbZoomAt(localPx(e), e.deltaY < 0 ? 1.14 : 1 / 1.14)
      },
      { passive: false },
    )
    document.addEventListener("keydown", function (e) {
      var tag = e.target instanceof Element ? e.target.tagName : ""
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
      if (
        (e.code === "Space" || e.key === "Enter") &&
        (tag === "SUMMARY" ||
          (tag === "BUTTON" && e.target instanceof Element && e.target.closest("#fusionPanel")))
      )
        return
      if (
        review?.busy() ||
        !wb.H ||
        el("workbenchSection").hidden ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)
      )
        return
      if (
        tag === "BUTTON" &&
        (e.code === "Space" || e.key === "Enter") &&
        !wb.active.length &&
        !wb.mouseInside
      )
        return
      if (e.code === "Space") {
        wb.spaceDown = true
        e.preventDefault()
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault()
        review.persist()
        return
      }
      if (!(e.ctrlKey || e.metaKey)) {
        if (e.key === "Enter") {
          wbEndSegment(true)
          e.preventDefault()
        } else if (e.key === "Escape") {
          e.preventDefault()
          wbResetFocus()
          gc.style.cursor = wb.tool === "browse" ? "grab" : "crosshair"
          wbEndSegment(true, false) // Esc 仅结束当前段，不受自动闭合开关影响。
          showSnapStatus()
          wbRender()
        } else if (e.key === "Backspace" || e.key === "Delete") {
          if (wb.active.length) {
            wbPush()
            wb.active.pop()
            wbUpdateCounts()
            wbRender()
          } else if (wb.selection && !lineHints[wb.tool]) wbRemove(wb.selection)
          e.preventDefault()
        } else if (e.key.toLowerCase() === "b" && !wb.compare) {
          wb.compare = true
          wbRender()
        } else if (e.key === "7") wbSetTool("edit")
        else if (e.key === "8") wbSetTool("delete")
        else if (e.key === "1") wbSetTool("browse")
        else if (e.key === "2") wbSetTool("outer")
        else if (e.key === "3") wbSetTool("inner")
        else if (e.key === "4") wbSetTool("pick")
        else if (e.key === "5") wbSetTool("crop")
        else if (e.key === "6") wbSetTool("template")
      } else if (e.key.toLowerCase() === "z") {
        e.preventDefault()
        if (e.shiftKey) wbRedo()
        else wbUndo()
      } else if (e.key.toLowerCase() === "y") {
        e.preventDefault()
        wbRedo()
      }
    })
    function stopCompare() {
      if (wb.compare) {
        wb.compare = false
        wbRender()
      }
    }
    document.addEventListener("keyup", function (e) {
      if (e.code === "Space") wb.spaceDown = false
      if (e.key.toLowerCase() === "b") stopCompare()
    })
    window.addEventListener("blur", function () {
      wb.spaceDown = false
      stopCompare()
    })
    el("wbCoordRollbackBtn").onclick = rollbackCoord
    window.PlateWorkbench = {
      reapplySheetCoord,
      scanStats,
      templateStats,
      state: wb,
      load: wbLoad,
      fit: wbFit,
      exportPNG: wbExportPNG,
      undo: wbUndo,
      redo: wbRedo,
      setTool: wbSetTool,
      screenToPlane: screenToPlane,
      planeToScreen: planeToScreen,
      loupeRect: loupeRect,
      loupeView: loupeView,
      pickAt: wbPickAt,
      redetect: wbRedetect,
      snapPoint: wbSnapPoint,
      toggleLayer: wbToggleLayer,
      updateLayerButtons: wbUpdateLayerButtons,
      autoExtract: wbAutoExtract,
      templatePickAt: wbTemplatePickAt,
      render: wbRender,
      exportDXF: wbExportDXF,
      exportAll: wbExportAll,
    }

    ensureWasm()
      .then(function (m) {
        renderWasmReady(m.version)
      })
      .catch(function (e) {
        renderWasmFailed(e)
      })
  }

  window.PlateTargetPage = {
    scanStats,
    FORMATS: FORMATS,
    validateThickness: validateThickness,
    validateFocal: validateFocal,
    describePaper: describePaper,
    formatResultSummary: formatResultSummary,
    ensureWasm: ensureWasm,
    retryWasm: retryWasm,
    analyzePhotoFile: analyzePhotoFile,
    analyzeBatch: analyzeBatch,
    decodeAndAnalyze: decodeAndAnalyze,
    parseExifFocal: parseExifFocal,
    prepareFocal: prepareFocal,
    workbench: function () {
      return wb
    },
    snapPoint: wbSnapPoint,
    wbPickAt: function (p: Pt) {
      return wbPickAt(p)
    },
    wbRedetect: function () {
      return wbRedetect()
    },
  }
  init()
})()
