import { policy } from "./scan.ts"
import { digestPhoto, observations, knownDigest } from "./observation-review.ts"
import { selectedCamera } from "./camera-panel.ts"
import type { CameraProfile } from "./camera.ts"
import type { Point, Segment, Path } from "./geometry.ts"

type Layer = "outer" | "inner"
type Status = "pending" | "running" | "cancelled" | "unknown" | "none" | "medium" | "high" | "failed"
type Settings = {
  profile?: CameraProfile | null
  mode: string
  manual: boolean
  focal: string
  thickness: string
}
interface Snapshot {
  auto: Record<Layer, Segment[]> & { modified?: boolean; sizeMm?: Point | null }
  segments: Record<Layer, Path[]>
  crop: number[] | null
  theta: number
  active: Point[]
  activeLayer: Layer
  layers: Record<Layer | "autoOuter" | "autoInner", boolean>
}
type Calibration = import("./uncertainty.ts").Observation & {
  ok: boolean
  printScale?: { factor: number; mode: string }
  layout_error?: string
  multitarget_error?: string
}
interface Projection {
  H: number[][] | null
  cam: import("./uncertainty.ts").Camera | null
  dist: Record<string, number> | null
  imgW: number
  imgH: number
  sheets: Point[][]
  imagePlaneBounds?: Record<string, number> | null
  imageHull?: Point[] | null
  res: Calibration | null
}
export type CoordVersion = { version: 1; kind: "sheet-measured"; id: string }
interface BatchCanvas extends Snapshot, Projection {
  coordVersion?: CoordVersion | null
  ready: boolean
  sourceFile: File | null
  sourceCanvas: HTMLCanvasElement | null
  glCanvas: HTMLCanvasElement | null
  overlay: HTMLCanvasElement | null
  history: unknown[]
  future: unknown[]
  scale: number
  viewCenter: Point
  exporting: boolean
  compare: boolean
  cropOnly: boolean
}
interface Assessment {
  level: Status
  estimate: number | null
  over: boolean
  reference: number | null
  short: string
  text: string
  reasons: string[]
}
export type SheetDraft = {
  version: 1
  applied: false
  format: "A4" | "A3"
  sheets: { role: string; xMm: number; yMm: number }[]
}
export type SheetCopy = {
  version: 1
  width: number
  height: number
  lines: { a: Point; b: Point; radii: Point; mm: number }[]
}
export interface BatchRow extends Partial<Projection> {
  isolatedCopy?: true
  sheetCopy?: SheetCopy
  sheetDraft?: SheetDraft
  coordVersion?: CoordVersion | null
  index: number
  group: number
  file: File
  primary: boolean
  excluded: boolean
  state: Status
  settings: Settings
  snapshot?: Snapshot
  frame?: string
  original?: string
  result?: string | null
  edited?: boolean
  saved?: boolean
  reason?: string
  showReason?: boolean
  counts?: string
  assessment?: Assessment | null
  fp?: ReturnType<typeof PlateSampleGroups.fingerprint>
  fromProject?: boolean
}
type Saved = { settings: Settings; frame: string; snapshot: Snapshot; coordVersion?: CoordVersion | null }
type ButtonKind = "button" | "ghost" | "primary"
type Tags = HTMLElementTagNameMap & {
  primary: HTMLButtonElement
  ghost: HTMLButtonElement
  badge: HTMLSpanElement
}
type Control = HTMLInputElement | HTMLButtonElement | HTMLSelectElement
interface Dependencies {
  wb: BatchCanvas
  baseProjection: () => number[][] | null
  clearWorkbench: () => void
  analyzePhotoFile: (
    file: File,
    options?: { keepBatch: boolean; profile?: CameraProfile | null; cached?: BatchRow },
  ) => Promise<{ result: Calibration; cached?: boolean } | void>
  wbSync: () => void
  wbFit: (reset: boolean) => void
  wbRender: () => void
  el: (id: string) => HTMLElement
  wbSetTool: (tool: string) => void
  state: { focalManual: boolean }
  finishDraft?: () => void
  scaleMode?: () => string
  setScaleMode?: (mode: string) => void
}
type CardCache = Map<BatchRow, { el: HTMLElement; deps: unknown[] }>

/* 批量复核：仅保留文件引用、压缩预览和矢量快照；高清资源由单图工作台持有。 */
export const createPlateReview = (function () {
  "use strict"
  const PAGE = 8
  const LABEL = {
    pending: "排队中",
    running: "识别中",
    cancelled: "未处理",
    unknown: "无法评估",
    none: "低于目标",
    medium: "达到上限",
    high: "高风险",
    failed: "失败",
  }

  function node<T extends keyof Tags>(tag: T, cls?: string, text?: string): Tags[T] {
    const n = ["article", "button", "select", "badge", "ghost", "primary"].includes(tag)
      ? window.PlateUI.create(tag)
      : document.createElement(tag)
    if (cls) n.classList.add(...cls.split(" "))
    if (text) n.textContent = text
    return n as Tags[T]
  }
  function button(text: string, action: () => void, variant: ButtonKind = "button") {
    const b = node(variant, "", text)
    b.type = "button"
    b.addEventListener("click", action)
    return b
  }
  function thumb(source: HTMLCanvasElement | ImageBitmap, overlay?: HTMLCanvasElement) {
    const canvas = node("canvas")
    const scale = Math.min(480 / source.width, 300 / source.height, 1)
    canvas.width = Math.max(1, Math.round(source.width * scale))
    canvas.height = Math.max(1, Math.round(source.height * scale))
    const ctx = canvas.getContext("2d")
    if (!ctx) throw Error("缩略图画布不可用")
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
    if (overlay) ctx.drawImage(overlay, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL("image/jpeg", 0.84)
  }

  // 按文件内容与实物尺度隔离，不保存原片、缩略图或可识别文件名。
  const session = new Map<string, Saved>()
  const localEdits = new WeakMap<File, Saved>()
  const copyFiles = new WeakSet<File>()
  async function keyOf(file: File, settings: Settings) {
    if (copyFiles.has(file)) return null
    const hash = await digestPhoto(file)
    return hash
      ? JSON.stringify(
          settings.profile ? [1, hash, settings.mode, settings.profile] : [1, hash, settings.mode],
        )
      : null
  }
  // 只有事务提交才算真正落盘；存储受限时保留会话内副本。
  async function access(key: string, record?: Saved): Promise<Saved | undefined> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("plate-photo-edits", 1)
      let expired = false
      const timer = setTimeout(() => {
        expired = true
        reject(new Error("本地存储暂不可用"))
      }, 2500)
      request.onupgradeneeded = () => request.result.createObjectStore("edits")
      request.onerror = () => {
        clearTimeout(timer)
        reject(request.error)
      }
      request.onsuccess = () => {
        clearTimeout(timer)
        if (expired) request.result.close()
        else resolve(request.result)
      }
    })
    try {
      return await new Promise<Saved | undefined>((resolve, reject) => {
        const tx = db.transaction("edits", record ? "readwrite" : "readonly")
        const store = tx.objectStore("edits")
        const request = record ? store.put(record, key) : store.get(key)
        tx.oncomplete = () => resolve(record ?? request.result)
        tx.onabort = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  }
  const temporary = new WeakSet<Saved>()
  async function lookup(file: File, options: Settings) {
    const key = await keyOf(file, options)
    const data =
      (key ? session.get(key) : localEdits.get(file)) || (key ? await access(key).catch(() => null) : null)
    if (
      !data ||
      !data.snapshot ||
      !data.settings ||
      !Array.isArray(data.snapshot.auto?.outer) ||
      !Array.isArray(data.snapshot.auto?.inner) ||
      !Array.isArray(data.snapshot.segments?.outer) ||
      !Array.isArray(data.snapshot.segments?.inner) ||
      !Array.isArray(data.snapshot.active)
    )
      return null
    if (
      data.settings.mode !== options.mode ||
      JSON.stringify(data.settings.profile ?? null) !== JSON.stringify(options.profile ?? null)
    )
      return null
    const { auto, segments, crop, theta, active, activeLayer, layers } = data.snapshot
    return structuredClone({
      settings: data.settings,
      snapshot: { auto, segments, crop, theta, active, activeLayer, layers },
      frame: data.frame,
      coordVersion: data.coordVersion ?? null,
      temporary: temporary.has(data),
    })
  }

  return function ({
    wb,
    clearWorkbench,
    baseProjection,
    analyzePhotoFile,
    wbSync,
    wbFit,
    wbRender,
    el: element,
    wbSetTool,
    state,
    finishDraft = () => {},
    scaleMode = () => "native",
    setScaleMode = () => {},
  }: Dependencies) {
    function el(id: "focalPx" | "thicknessMm"): HTMLInputElement
    function el(id: "wbSaveBtn"): HTMLButtonElement
    function el(id: string): HTMLElement
    function el(id: string) {
      return element(id)
    }
    const root = el("batchReview"),
      work = el("workbenchSection")
    let rows: BatchRow[] = [],
      current: BatchRow | null = null,
      loading: BatchRow | null = null,
      generation = 0,
      running = false,
      stop = false,
      page = 0
    let chain = Promise.resolve(),
      timer: ReturnType<typeof setTimeout> | undefined
    const saveBtn = el("wbSaveBtn"),
      saveState = node("span")
    saveState.id = "wbSaveState"
    saveState.setAttribute("role", "status")
    saveBtn?.after(saveState)
    let activeCanvas: HTMLCanvasElement | null = null,
      activeFile: File | null = null,
      applied: Settings | null = null,
      saving = false,
      restoring = false,
      revision = 0
    // 独立于提示文案：保存失败、忙碌提示不能覆盖实际的未保存状态。
    let dirtyCanvas = false
    let savedViewport = ""
    const viewportKey = () => JSON.stringify([wb.crop, wb.theta])
    function message(status: string, text: string) {
      saveState.dataset.status = status
      saveState.textContent = text
    }
    function frame() {
      return JSON.stringify([
        wb.imgW,
        wb.imgH,
        wb.res?.printScale?.factor || 1,
        baseProjection(),
        wb.cam,
        wb.dist,
      ])
    }
    function geometry(): Snapshot {
      return structuredClone({
        auto: wb.auto,
        segments: wb.segments,
        crop: wb.crop,
        theta: wb.theta,
        active: wb.active,
        activeLayer: wb.activeLayer,
        layers: wb.layers,
      })
    }
    function markCanvas() {
      if (wb.sourceCanvas === activeCanvas) return false
      activeFile = wb.sourceFile
      activeCanvas = wb.sourceCanvas
      dirtyCanvas = false
      savedViewport = viewportKey()
      applied = { ...settings(), profile: wb.res?.cameraProfile ?? null }
      revision++
      message("idle", "")
      return true
    }
    function restore(data: Partial<Saved>) {
      if (!data.snapshot || !data.settings) return false
      if (data.frame !== frame() || data.settings.mode !== scaleMode()) {
        message("error", "标定或尺度已变化，未套用旧坐标")
        return false
      }
      if ((data.coordVersion?.id ?? null) !== (wb.coordVersion?.id ?? null)) {
        message("error", "坐标版本已变化，未套用旧坐标")
        return false
      }
      restoring = true
      try {
        Object.assign(wb, structuredClone(data.snapshot))
        wb.history = []
        wb.future = []
        wbFit(true)
        wb.theta = data.snapshot.theta
        wbSetTool(wb.active.length ? wb.activeLayer : "browse")
        wbSync()
        dirtyCanvas = false
        savedViewport = viewportKey()
        message("restored", "已恢复保存的编辑")
        return true
      } finally {
        restoring = false
      }
    }
    // 手动与离图保存共用顺序，避免慢事务覆盖后续版本。仅持有小型快照，不持有画布。
    let writes = Promise.resolve()
    let drafts = Promise.resolve()

    const saves = new WeakMap<BatchRow, "后台保存中" | "仅本页保留" | "请保存项目">()
    const versions = new WeakMap<BatchRow, number>()
    const computed = new WeakMap<BatchRow, { file: File; settings: string }>()
    // 先更新会话草稿；队列只串行执行落盘，已开始的事务不中断。
    function enqueue(file: File, record: Saved, auto = false) {
      temporary.add(record)
      const lookupKey = keyOf(file, record.settings)
      const prepared = drafts.then(async () => {
        const key = await lookupKey
        if (key) session.set(key, record)
        else localEdits.set(file, record)
        return key
      })
      // 摘要即便逆序完成，也按用户编辑顺序发布会话版本，不等数据库事务。
      drafts = prepared.then(
        () => {},
        () => {},
      )
      const pending = writes.then(async () => {
        const key = await prepared
        if (!key) throw Error("缺少本机摘要")
        // 同一内容、比例和相机配置已有更新草稿时，跳过过期的自动写入。
        if (auto && session.get(key) !== record) return false
        await access(key, record)
        temporary.delete(record)
        return true
      })
      writes = pending.then(
        () => {},
        () => {},
      )
      return pending
    }
    function background(row: BatchRow) {
      if (!row.snapshot || !row.frame) return
      const version = (versions.get(row) ?? 0) + 1
      versions.set(row, version)
      const token = generation,
        record = {
          snapshot: row.snapshot,
          settings: row.settings,
          frame: row.frame,
          coordVersion: row.coordVersion ?? null,
        }
      saves.set(row, "后台保存中")
      const valid = () => token === generation && rows.includes(row) && versions.get(row) === version
      const finish = (ok: boolean) => {
        if (!valid()) return
        if (ok) saves.delete(row)
        else saves.set(row, "仅本页保留")
        row.saved = ok
        if (current === row && row.file === wb.sourceFile && savedViewport === viewportKey()) {
          dirtyCanvas = !ok
          message(ok ? "saved" : "session", ok ? "已自动保存到本机浏览器" : "仅保存在当前页面，关闭前请导出")
        }
        draw()
      }
      setTimeout(() => {
        if (valid() && row !== current && row.state !== "running") {
          row.fp = model.fingerprint(record.snapshot)
          evaluate(row)
          groups.normalize(rows)
          draw()
        }
      }, 0)
      // 同内容原片共用持久化键，不允许两份独立编辑互相覆盖。
      const key = knownDigest(row.file)
      if (key && rows.some((r) => r !== row && knownDigest(r.file) === key)) {
        saves.set(row, "请保存项目")
        return
      }

      void enqueue(row.file, record, true).then(
        (ok) => finish(ok),
        () => finish(false),
      )
    }
    async function persist() {
      if (running || saving || !wb.sourceFile || !wb.H) return
      if (copyFiles.has(wb.sourceFile)) {
        message("session", "副本不覆盖原片编辑，请使用保存项目。 ")
        return
      }
      markCanvas()
      if (
        !applied ||
        applied.mode !== scaleMode() ||
        (wb.res?.printScale && wb.res.printScale.mode !== scaleMode())
      ) {
        message("error", "用纸尺度已更改，请先重新标定")
        return
      }
      finishDraft()
      if (wb.active.length) {
        message("error", "请先完成当前线段")
        return
      }
      const file = wb.sourceFile,
        canvas = wb.sourceCanvas,
        serial = revision,
        viewport = viewportKey()
      const record = {
        settings: structuredClone(applied),
        frame: frame(),
        snapshot: geometry(),
        coordVersion: wb.coordVersion ?? null,
      }
      const row = current?.file === file ? current : null
      saving = true
      saveBtn.disabled = true
      message("saving", "正在保存…")
      try {
        if (row) {
          versions.set(row, (versions.get(row) ?? 0) + 1)
          saves.delete(row)
        }
        await enqueue(file, record)
        if (serial !== revision || canvas !== wb.sourceCanvas || viewport !== viewportKey()) {
          if (canvas === wb.sourceCanvas) message("dirty", "保存时图片已变化，请重新保存")
          return
        }
        dirtyCanvas = false
        savedViewport = viewportKey()
        message("saved", "已保存到本机浏览器")
        if (row) {
          row.saved = true
          row.edited = true
          draw()
        }
        return true
      } catch (_) {
        if (serial === revision && canvas === wb.sourceCanvas)
          message("session", "仅保存在当前页面，关闭前请导出")
      } finally {
        saving = false
        saveBtn.disabled = false
      }
    }
    saveBtn?.addEventListener("click", persist)
    // 先读取已保存的相机参数再定标。主入口通过此方法导入单图；直接调用分析 API 仍可恢复相同投影的编辑。
    async function openSingle(file: File) {
      const release = policy?.hold()
      try {
        const pending = start([]),
          token = generation,
          options = settings()
        if (release) {
          root.addEventListener("plate-reset", release, { once: true })
          root.addEventListener("plate-cancel", release, { once: true })
        }
        await pending
        if (token !== generation) return
        const stored = await lookup(file, options)
        if (token !== generation) return
        if (stored && scaleMode() === stored.settings.mode) {
          state.focalManual = stored.settings.manual
          el("focalPx").value = stored.settings.focal
          el("thicknessMm").value = stored.settings.thickness
        }
        const previous = wb.sourceCanvas
        await analyzePhotoFile(file)
        if (token !== generation || wb.sourceFile !== file || previous === wb.sourceCanvas) return
        if (wb.sourceCanvas !== activeCanvas) await restoreSingle(file)
      } finally {
        if (release) {
          root.removeEventListener("plate-reset", release)
          root.removeEventListener("plate-cancel", release)
          release()
        }
      }
    }
    async function restoreSingle(file: File) {
      if (rows.length || running || wb.sourceFile !== file || !wb.H) return
      markCanvas()
      const serial = revision,
        canvas = wb.sourceCanvas
      const saved = await lookup(file, applied ?? settings())
      if (
        saved &&
        serial === revision &&
        !running &&
        !rows.length &&
        canvas === wb.sourceCanvas &&
        !wb.active.length
      )
        if (restore(saved) && saved.temporary) {
          dirtyCanvas = true
          message("session", "仅保存在当前页面，关闭前请导出")
        }
    }
    const header = node("div", "br-bar br-head"),
      status = node("span", "br-status")
    status.setAttribute("role", "status")
    const filter = node("select")
    filter.id = "batchReviewFilter"
    filter.setAttribute("aria-label", "筛选复核风险")
    const choices: Record<string, string> = {
      all: "全部",
      risk: "黄红风险",
      high: "红色高风险",
      none: "绿色低于目标",
      medium: "黄色达到上限",
      over: "超过要求",
      unknown: "无法评估",
      reference: "仅参考值",
      excluded: "已排除",
      failed: "识别失败",
      edited: "已修改",
    }
    for (const [key, text] of Object.entries(choices)) filter.add(new Option(text, key))
    const cancelButton = button("取消批次", cancel)
    cancelButton.id = "batchCancelActive"
    const model = window.PlateSampleGroups
    let groups = model.create(),
      appendGroup: number | null = null
    const selected = new Set<number>()
    const sort = node("select")
    sort.id = "batchReviewSort"
    sort.setAttribute("aria-label", "照片排序")
    sort.add(new Option("导入顺序", "index"))
    sort.add(new Option("估计误差从高到低", "estimate"))
    sort.addEventListener("change", () => changePage(0))
    const tools = node("div", "br-bar br-groups"),
      tally = node("span", "br-status")
    const groupFilter = node("select")
    groupFilter.id = "batchGroupFilter"
    groupFilter.setAttribute("aria-label", "筛选样板组")
    groupFilter.addEventListener("change", () => changePage(0))
    const actions: Record<string, HTMLButtonElement> = {}
    function apply(op: string, ids: Set<number>) {
      if (running || saving) return
      if (op !== "create" && op !== "merge" && op !== "split" && op !== "exclude" && op !== "primary") return
      const before = rows.map(({ group, primary, excluded }) => ({ group, primary, excluded }))
      groups.change(rows, ids, op)
      const affected = new Set<number>()
      rows.forEach(({ group, primary, excluded }, i) => {
        const prev = before[i]
        if (prev.group !== group || prev.primary !== primary || prev.excluded !== excluded) {
          affected.add(prev.group)
          affected.add(group)
        }
      })
      if (affected.size) root.dispatchEvent(new CustomEvent("plate-regroup", { detail: [...affected] }))
      selected.clear()
      groupFilter.value = ""
      draw()
    }
    for (const [op, label] of Object.entries({
      create: "选中建组",
      merge: "合并所在组",
      split: "拆为独立图",
      clear: "清空选择",
    })) {
      const btn = button(label, () => {
        if (op === "clear") {
          selected.clear()
          draw()
          return
        }
        apply(op, selected)
      })
      btn.id = "batchGroup-" + op
      actions[op] = btn
    }
    function updateSelection() {
      const members = rows.filter((r) => selected.has(r.index))
      const ids = new Set(members.map((r) => r.group))
      tally.textContent = `${new Set(rows.map((r) => r.group)).size} 个样板组 · 已选 ${members.length} 张（跨页）`
      for (const b of Object.values(actions)) b.disabled = running || !members.length
      closeSelected.disabled = !members.length
      closeAll.disabled = false
      actions.merge.disabled = running || ids.size < 2
      actions.merge.title = "合并选中照片所属的整组，沿用最早导入的选中照片所属组"
    }
    const input = node("input")
    input.id = "batchAppendInput"
    input.type = "file"
    input.accept = "image/*"
    input.multiple = true
    input.hidden = true
    function askAppend(group: number | null) {
      if (!running) {
        appendGroup = group
        input.click()
      }
    }
    const addCurrent = button("追加补拍", () => {
      if (running || saving || !wb.sourceFile || !wb.H) return
      if (current && current.file === wb.sourceFile) askAppend(current.group)
      else if (!rows.length) askAppend(null)
    })
    addCurrent.id = "wbAppendPhotoBtn"
    addCurrent.classList.add("br-append")
    el("wbRedetectTopBtn")?.after(addCurrent)
    input.addEventListener("change", () => {
      const list = Array.from(input.files ?? [])
      input.value = ""
      if (running || saving || !list.length) return
      if (!rows.length && appendGroup === null && wb.sourceFile && wb.H && wb.sourceCanvas) {
        current = groups.assign({
          index: 0,
          file: wb.sourceFile,
          settings: settings(),
          state: "pending" as const,
          original: thumb(wb.sourceCanvas),
          edited: !!(wb.auto.modified || wb.segments.outer.length || wb.segments.inner.length),
        })
        rows.push(current)
        appendGroup = current.group
        root.hidden = false
      }
      const toGroup = appendGroup
      if (toGroup === null || !rows.some((r) => r.group === toGroup)) return
      root.dispatchEvent(new CustomEvent("plate-revised", { detail: appendGroup }))
      leave()
      const extra = list.map((file, i) =>
        groups.assign(
          { file, index: rows.length + i, state: "pending" as const, settings: settings() },
          toGroup,
        ),
      )
      rows.push(...extra)
      selected.clear()
      filter.value = "all"
      sort.value = "index"
      groupFilter.value = String(appendGroup)
      page = Math.floor((rows.filter((r) => r.group === appendGroup).length - 1) / PAGE)
      grid.scrollTop = 0
      run(extra, false)
    })
    const closeSelected = button("关闭选中", () => closeRows(new Set(selected)))
    closeSelected.id = "batchCloseSelected"
    const closeAll = button("全部关闭", () => closeRows(new Set(rows.map((r) => r.index))))
    closeAll.id = "batchCloseAll"
    const dialog = el("wbCloseDialog") as HTMLDialogElement
    const dismiss = el("wbCloseCancel") as HTMLButtonElement
    const discard = el("wbCloseDiscard") as HTMLButtonElement
    const saveClose = el("wbCloseSave") as HTMLButtonElement
    const notice = node("p", "br-status")
    notice.setAttribute("role", "status")
    function feedback(text: string) {
      notice.textContent = text
      if (!work.hidden) saveState.textContent = text
      if (dialog.open) el("wbCloseError").textContent = text
    }
    let waitingClose = false
    dialog.addEventListener("keydown", (event) => event.stopPropagation())
    dialog.addEventListener("close", () => {
      if (!dialog.open) discard.onclick = saveClose.onclick = null
    })
    dialog.addEventListener("cancel", (event) => {
      if (saving) event.preventDefault()
    })
    dismiss.onclick = () => dialog.close()
    el("wbCloseBtn").onclick = () => {
      const displayed = rows.find((r) => r.file === wb.sourceFile)
      if (rows.length && !displayed) {
        feedback("当前图片已切换，请从列表选择要关闭的图片。")
        return
      }
      closeRows(new Set([displayed?.index ?? 0]))
    }
    async function closeRows(ids: Set<number>) {
      if (!ids.size) {
        feedback("请先勾选图片")
        return
      }
      if (saving || waitingClose || window.PlateStudio.busy()) {
        feedback(
          saving
            ? "保存中，请完成后关闭"
            : waitingClose
              ? "正在结束批次…"
              : "请等待当前项目任务完成，或停止融合分析后再关闭。",
        )
        return
      }
      const token = generation,
        target = rows.filter((r) => ids.has(r.index))
      if (rows.length && !target.length) {
        feedback("图片已移除，请重新选择")
        return
      }
      if (running) {
        waitingClose = true
        try {
          cancel()
          feedback("正在停止批次，当前图片处理完毕后关闭指定项。")
          await chain
        } finally {
          waitingClose = false
        }
        if (generation !== token || target.some((r) => !rows.includes(r))) {
          feedback("批次已切换，未关闭其他图片。")
          return
        }
      }
      notice.textContent = ""
      const file = wb.sourceFile,
        canvas = wb.sourceCanvas
      const isCurrent = !rows.length || (!!current && target.includes(current))
      const dirty = target.filter((r) => r.edited && !r.saved)
      const dirtyCurrent =
        isCurrent &&
        !!file &&
        (wb.active.length > 0 ||
          dirtyCanvas ||
          savedViewport !== viewportKey() ||
          (!!current && dirty.includes(current)))
      const valid = () =>
        token === generation &&
        canvas === wb.sourceCanvas &&
        file === wb.sourceFile &&
        !running &&
        !saving &&
        !window.PlateStudio.busy() &&
        target.every((r) => rows.includes(r))
      function finish() {
        if (!valid()) {
          feedback("当前图片或任务状态已变化，请取消后重新选择。")
          return
        }
        if (dialog.open) dialog.close()
        discard.onclick = saveClose.onclick = null
        removeRows(target)
      }
      if (!dirty.length && !dirtyCurrent) {
        finish()
        return
      }
      el("wbCloseTitle").textContent = `关闭 ${target.length || 1} 张图片？`
      const others = dirty.some((r) => r !== current)
      const names = target.length ? target.map((r) => r.file.name) : [file?.name ?? ""]
      el("wbCloseText").textContent =
        names.slice(0, 3).join("、") +
        (names.length > 3 ? "…" : "") +
        "\n未保存的修改会丢失，原片及已保存的编辑不会删除。" +
        (others ? "如需保留多张编辑，请取消后保存项目。" : "")
      el("wbCloseError").textContent = ""
      saveClose.hidden = others || !dirtyCurrent || !wb.H
      discard.onclick = finish
      saveClose.onclick = async () => {
        if (!valid()) {
          feedback("当前任务已变化，请取消后重试。")
          return
        }
        dismiss.disabled = discard.disabled = saveClose.disabled = true
        el("wbCloseError").textContent = "正在保存…"
        try {
          if (await persist()) finish()
          else feedback(saveState.textContent || "保存未完成，图片已保留。")
        } catch {
          feedback("保存失败，图片已保留。请取消并导出项目。")
        } finally {
          dismiss.disabled = discard.disabled = saveClose.disabled = false
        }
      }
      if (!dialog.open) dialog.showModal()
      dismiss.focus()
    }
    function removeRows(remove: BatchRow[]) {
      for (const row of remove) PlateAlign.dropCache(row.file)
      const ids = new Set(remove.map((r) => r.index))
      const drop = !current || remove.includes(current),
        at = current?.index ?? 0
      if (drop) {
        dirtyCanvas = false
        savedViewport = ""
        clearTimeout(timer)
        revision++
        activeFile = activeCanvas = applied = current = null
        clearWorkbench()
        message("idle", "")
      }
      if (remove.length === rows.length) {
        start([])
        return
      }
      const remaining = rows.filter((r) => !ids.has(r.index))
      const next =
        remaining.find((r) => r.index > at && r.res) || remaining.find((r) => r.res) || remaining[0]
      root.dispatchEvent(
        new CustomEvent("plate-close", {
          detail: { removed: remove.map((r) => r.group), indices: remaining.map((r) => r.index) },
        }),
      )
      rows = remaining
      rows.forEach((r, i) => (r.index = i))
      groups.normalize(rows)
      visibleCards.clear()
      selected.clear()
      appendGroup = null
      filter.value = "all"
      sort.value = "index"
      groupFilter.value = ""
      page = Math.floor((current || next).index / PAGE)
      if (drop) run([next], false)
      else draw()
    }
    const saveBatch = button("保存项目（含原片）", () => el("projectSave").click())
    saveBatch.id = "batchSaveProject"
    tools.append(groupFilter, tally, ...Object.values(actions), saveBatch, closeSelected, closeAll, input)
    const help = node(
      "p",
      "br-status",
      "形状相似仅供核对，不能确认同一实物。建组只移动选中照片，合并会移动整组；分组不改变测量结果。",
    )
    header.append(node("h2", "", "批量复核"), status, filter, sort, cancelButton)
    const progress = node("progress", "br-progress")
    progress.setAttribute("aria-label", "批量识别进度")
    const grid = node("div", "br-grid"),
      foot = node("div", "br-bar br-foot"),
      position = node("span")
    const prev = button("上一页", () => changePage(page - 1)),
      next = button("下一页", () => changePage(page + 1))
    foot.append(prev, position, next)
    const guide = node("details", "br-help")
    guide.append(node("summary", "", "分组说明"), help)
    root.replaceChildren(header, notice, tools, guide, progress, grid, foot)
    root.hidden = true
    filter.addEventListener("change", () => changePage(0))
    function changePage(index: number) {
      page = Math.max(0, index)
      grid.scrollTop = 0
      draw()
    }
    function matches(r: BatchRow, key: string) {
      if (key === "all") return true
      if (key === "over") return !!r.assessment?.over
      if (key === "unknown")
        return (
          !!r.assessment &&
          !Number.isFinite(r.assessment.estimate) &&
          !Number.isFinite(r.assessment.reference)
        )
      if (key === "reference")
        return !Number.isFinite(r.assessment?.estimate) && Number.isFinite(r.assessment?.reference)
      if (key === "excluded") return r.excluded
      if (key === "risk") return ["medium", "high", "failed"].includes(r.state)
      return key === "edited" ? r.edited : r.state === key
    }
    function preview(label: string, src: string | null | undefined, fallback: string) {
      const figure = node("figure"),
        box = node("div", "br-preview")
      if (src) {
        const img = node("img")
        img.alt = label
        img.loading = "lazy"
        img.src = src
        box.append(img)
      } else box.textContent = fallback
      figure.append(box, node("figcaption", "", label))
      return figure
    }
    let duplicateOf = new Map<number, number>()
    function card(r: BatchRow, leader: BatchRow | undefined, candidates: number[]) {
      const article = node("article", "batch-review-item")
      article.dataset.risk = r.state
      article.dataset.index = String(r.index)
      article.setAttribute("aria-current", String(current === r))
      const title = node("div", "br-bar"),
        name = node("strong", "br-name", `${r.index + 1}. ${r.file.name}`)
      name.title = r.file.name
      title.append(name)
      const twin = duplicateOf.get(r.index)
      if (twin !== undefined) {
        article.dataset.duplicateOf = String(twin)
        title.append(node("badge", "", `重复原片 #${twin + 1}`))
      }
      if (r.saved || r.edited)
        title.append(node("badge", "", saves.get(r) ?? (r.saved ? "已保存" : "已修改")))
      const pair = node("div", "br-pair")
      pair.append(
        preview("原图", r.original, "暂无预览"),
        preview("摊平与识别", r.result, r.state === "failed" ? "无法摊平" : LABEL[r.state]),
      )
      const reason = node("details", "br-reason br-detail")
      const reference = r.assessment?.reference
      article.dataset.reference = Number.isFinite(reference) ? String(reference) : ""
      const hasReference = Number.isFinite(reference) && !Number.isFinite(r.assessment?.estimate)
      const brief =
        r.assessment?.short ||
        (hasReference && typeof reference === "number" ? `参考 ≈ ${reference.toFixed(2)} mm` : "")
      const summary = node("summary")
      summary.append(
        node("badge", "br-risk", hasReference && r.state === "unknown" ? "仅供参考" : LABEL[r.state]),
        node("span", "", brief),
      )
      reason.append(summary, node("div", "", r.reason))
      reason.open = !!r.showReason
      reason.ontoggle = () => {
        if (reason.isConnected) r.showReason = reason.open
      }
      const bottom = node("div", "br-bar br-foot")
      const open = button(
        r.state === "failed" ? "重试" : current === r ? "定位工作台" : "打开工作台",
        () => openRow(r),
        current === r ? "ghost" : "button",
      )
      open.disabled = running
      open.setAttribute("aria-label", open.textContent + "：" + r.file.name)
      bottom.append(node("span", "", r.counts || "—"), open)
      article.dataset.group = String(r.group)
      article.dataset.primary = String(r.primary)
      article.dataset.excluded = String(r.excluded)
      article.dataset.estimate = Number.isFinite(r.assessment?.estimate) ? String(r.assessment?.estimate) : ""
      article.dataset.over = String(!!r.assessment?.over)
      const ops = node("div", "br-bar br-actions")
      const label = node("label", "br-choice"),
        check = node("input", "br-select")
      check.type = "checkbox"
      check.checked = selected.has(r.index)
      check.disabled = false
      check.setAttribute("aria-label", "选择照片 " + (r.index + 1))
      check.addEventListener("change", () => {
        if (check.checked) selected.add(r.index)
        else selected.delete(r.index)
        updateSelection()
      })
      label.append(check, `样板 ${r.group}${r.excluded ? " · 已排除" : r.primary ? " · 主图" : ""}`)
      ops.append(label)
      for (const [op, text] of [
        ["primary", "设主图"],
        ["exclude", r.excluded ? "恢复" : "排除"],
        ["append", "追加补拍"],
      ]) {
        const btn = button(
          text,
          () => (op === "append" ? askAppend(r.group) : apply(op, new Set([r.index]))),
          "ghost",
        )
        btn.dataset.action = op
        btn.disabled = running || (op === "primary" && (r.primary || !r.res || r.excluded))
        ops.append(btn)
      }
      const close = button("关闭", () => closeRows(new Set([r.index])), "ghost")
      close.dataset.action = "close"
      close.disabled = false
      close.setAttribute("aria-label", "关闭：" + r.file.name)
      title.append(close)
      article.append(title, pair, reason, bottom, ops)
      if (leader && leader !== r && !r.excluded && r.res && leader.res && r.snapshot && leader.snapshot) {
        const view = (a: BatchRow) => ({ res: a.res!, sheets: a.sheets, auto: a.snapshot!.auto })
        const item = node("details", "br-detail")
        const manual = [leader, r].some(
          (a) => a.snapshot!.segments.outer.length || a.snapshot!.segments.inner.length,
        )
        const d = manual
          ? { ok: false, reason: "含手绘线，暂不自动比较" }
          : window.PlateRegistration.compare(view(leader), view(r))
        const mm =
          "maxMm" in d
            ? d.maxMm
            : "outerMaxMm" in d
              ? (d.outerMaxMm ?? d.sheetMaxMm)
              : "sheetMaxMm" in d
                ? d.sheetMaxMm
                : undefined
        item.append(
          node("summary", "", `固定靶检查 · ${d.ok ? "相对一致" : "待复核"}`),
          node(
            "div",
            "",
            `主图 #${leader.index + 1} · ${d.reason}` +
              (typeof mm === "number" && Number.isFinite(mm)
                ? `（已检查项最大偏差 ${mm.toFixed(2)} mm）`
                : ""),
          ),
        )
        item.dataset.registration = d.ok ? "ok" : "review"
        article.append(item)
      }
      article.addEventListener("click", (event) => {
        if (
          event.target instanceof Element &&
          !event.target.closest("button,input,label,select,details,a") &&
          !running &&
          !saving
        )
          openRow(r)
      })
      if (candidates.length)
        article.append(
          node(
            "div",
            "br-candidates",
            "相似候选（待确认）：" + candidates.map((i) => "#" + (i + 1)).join("、"),
          ),
        )
      return article
    }
    // 仅缓存当前页。行本身、主图几何及候选变化才重建对应卡片，避免反复解码缩略图。
    let visibleCards: CardCache = new Map(),
      groupOptions = ""
    function renderPage(visible: BatchRow[], leaders: Map<number, BatchRow>) {
      const nextCards: CardCache = new Map()
      const byMode = new Map<string, BatchRow[]>()
      for (const row of rows) {
        if (!row.fp || row.excluded) continue
        const mode = row.settings.mode
        const members = byMode.get(mode) ?? []
        members.push(row)
        byMode.set(mode, members)
      }
      for (const [index, r] of visible.entries()) {
        const leader = leaders.get(r.group)
        const candidates = r.fp && !r.excluded ? model.candidates(r, byMode.get(r.settings.mode) ?? []) : []
        const deps = [
          r.state,
          r.assessment,
          r.reason,
          r.original,
          r.result,
          r.counts,
          r.saved,
          saves.get(r),
          r.edited,
          r.group,
          r.primary,
          r.excluded,
          duplicateOf.get(r.index),
          r.snapshot,
          leader,
          leader?.snapshot,
          candidates.join(","),
          current === r,
          running,
        ]
        const prev = visibleCards.get(r)
        const el = prev && deps.every((d, i) => d === prev.deps[i]) ? prev.el : card(r, leader, candidates)
        el.querySelector<HTMLInputElement>(".br-select")!.checked = selected.has(r.index)
        nextCards.set(r, { el, deps })
        const at = grid.children[index]
        if (at !== el) {
          if (at && prev?.el === at) grid.replaceChild(el, at)
          else grid.insertBefore(el, at || null)
        }
      }
      visibleCards = nextCards
      while (grid.children.length > visible.length) grid.lastElementChild!.remove()
      if (!visible.length) grid.append(node("p", "", "当前筛选下没有图片。"))
    }
    function updatePhotoGuide() {
      const hint = el("photoGuide"),
        copy = el("copyOpen")
      if (!hint || !copy) return
      const same = current ? rows.filter((r) => r.group === current!.group && !r.excluded) : []
      const available =
        same.length > 1 &&
        same.every((r) => r.H && r.res?.ok && r.state !== "failed" && r.state !== "cancelled")
      copy.hidden = !available
      const text = available
        ? `同一样板 ${same.length} 张。固定标靶量尺寸选「精确测量」，移动靶纸去遮挡选「高清复制」。`
        : same.length > 1
          ? "同组还有未标定照片，请先重试或排除。"
          : rows.length > 1
            ? "同一样板拍了多张？勾选对应照片，再点「选中建组」。不同样板不用合组。"
            : "单图可直接测量。精测请追加带靶照片；手机没动且已移走靶纸，选「固定机位无靶补拍」。"
      if (hint.textContent !== text) hint.textContent = text
    }
    function draw() {
      updatePhotoGuide()
      const evidence = observations(rows)
      duplicateOf = evidence.duplicates
      const done = rows.filter((r) => !["pending", "running", "cancelled"].includes(r.state)).length
      const chosen = groupFilter.value
      const names = new Map<number, number>(),
        leaders = new Map<number, BatchRow>()
      for (const r of rows) {
        names.set(r.group, (names.get(r.group) || 0) + 1)
        if (r.primary && !r.excluded) leaders.set(r.group, r)
      }
      const options = JSON.stringify([...names])
      if (options !== groupOptions) {
        const list = [new Option("全部样板组", "")]
        for (const [id, n] of names) list.push(new Option(`样板 ${id} · ${n} 张`, String(id)))
        groupFilter.replaceChildren(...list)
        groupOptions = options
        if (names.has(Number(chosen))) groupFilter.value = chosen
      }
      updateSelection()
      const scoped = rows.filter((r) => !groupFilter.value || String(r.group) === groupFilter.value)
      const filtered = scoped.filter((r) => matches(r, filter.value))
      if (sort.value === "estimate") filtered.sort(model.byEstimate)
      for (const o of filter.options) {
        let total = 0
        for (const r of scoped) if (matches(r, o.value)) total++
        const title = `${choices[o.value]} (${total})`
        if (o.textContent !== title) o.textContent = title
      }
      page = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE) - 1))
      const visible = filtered.slice(page * PAGE, (page + 1) * PAGE)
      const stage = running ? (stop ? "本张完成后停止" : "处理中") : stop ? "已停止" : "已完成"
      status.textContent = `${stage} ${done}/${rows.length}` + (loading ? ` · ${loading.file.name}` : "")
      if (!running && rows.length > 1) status.textContent += " · " + evidence.text
      progress.hidden = !running
      progress.max = rows.length || 1
      progress.value = done
      saveBatch.hidden = running || !rows.length || !work.hidden
      cancelButton.hidden = !running
      cancelButton.disabled = stop
      const bar = el("wbBatchBar")
      if (bar) {
        bar.hidden = !running
        if (el("wbBatchText")) el("wbBatchText").textContent = status.textContent
        if (el("wbBatchProgress")) el("wbBatchProgress").style.width = (100 * done) / progress.max + "%"
      }
      foot.hidden = filtered.length <= PAGE
      prev.disabled = !page
      next.disabled = (page + 1) * PAGE >= filtered.length
      position.textContent = `${page + 1} / ${Math.ceil(filtered.length / PAGE)}`
      renderPage(visible, leaders)
    }

    function evaluate(r: BatchRow) {
      if (!r.snapshot || !r.res) return
      const { auto, segments } = r.snapshot
      const count = (k: Layer) =>
        auto[k].length +
        segments[k].reduce((n, s) => n + Math.max(0, s.points.length - 1) + (s.closed ? 1 : 0), 0)
      const outer = count("outer"),
        inner = count("inner")
      r.counts = `外框 ${outer} 边 · 内线 ${inner} 条`
      const geometry = { ...r.snapshot, H: r.H, cam: r.cam, dist: r.dist, sheets: r.sheets }
      const assessment: Assessment = window.PlatePrecision.assess(
        r.res,
        window.PlatePrecision.closed(r.snapshot),
        geometry,
      )
      r.assessment = assessment
      r.state = assessment.level
      r.reason = [assessment.text, ...assessment.reasons, !inner ? "请核对是否无内线" : ""]
        .filter(Boolean)
        .join("；")
    }
    function refresh() {
      for (const row of rows) if (row.res && row.snapshot && row.state !== "running") evaluate(row)
      draw()
    }
    function capture(r: BatchRow) {
      // 在同一帧合成 GL 与矢量叠加，避免截入空帧、放大镜或编辑手柄。
      const view = {
        scale: wb.scale,
        viewCenter: wb.viewCenter,
        theta: wb.theta,
        exporting: wb.exporting,
        compare: wb.compare,
        cropOnly: wb.cropOnly,
        layers: wb.layers,
      }
      try {
        Object.assign(wb, {
          exporting: true,
          compare: false,
          cropOnly: false,
          layers: { autoOuter: true, autoInner: true, outer: true, inner: true },
        })
        wbFit(true)
        if (wb.glCanvas && wb.overlay) r.result = thumb(wb.glCanvas, wb.overlay)
      } finally {
        Object.assign(wb, view)
        wbRender()
      }
    }
    function settings() {
      return {
        mode: scaleMode(),
        profile: selectedCamera(),
        manual: state.focalManual,
        focal: el("focalPx").value,
        thickness: el("thicknessMm").value,
      }
    }
    function snapshot(r: BatchRow, defer = false) {
      markCanvas()
      r.settings = structuredClone(applied ?? settings())
      r.frame = frame()
      r.snapshot = geometry()
      r.res = structuredClone(wb.res)
      r.sheets = structuredClone(wb.sheets)
      r.coordVersion = wb.coordVersion ?? null
      for (const key of ["H", "cam", "dist", "imgW", "imgH", "imagePlaneBounds", "imageHull"] as const)
        Object.assign(r, { [key]: structuredClone(wb[key]) })
      if (r.res?.ok && r.H) computed.set(r, { file: r.file, settings: JSON.stringify(r.settings) })
      if (defer) return
      r.fp = model.fingerprint(r.snapshot)
      evaluate(r)
      groups.normalize(rows)
    }
    function save() {
      if (restoring || !wb.H || !wb.sourceFile) return
      const changedFile = activeFile !== wb.sourceFile
      const fresh = markCanvas()
      if (running) return
      if (fresh && changedFile && !current && !rows.length) {
        restoreSingle(wb.sourceFile).catch(() => message("error", "未能恢复编辑，请核对本图"))
        return
      }
      revision++
      dirtyCanvas = true
      message("dirty", "编辑尚未保存")
      if (!current || current.file !== wb.sourceFile) return
      root.dispatchEvent(new CustomEvent("plate-revised", { detail: current.group }))
      current.saved = false
      versions.set(current, (versions.get(current) ?? 0) + 1)
      saves.delete(current)
      const r = current
      snapshot(r)
      r.edited = true
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (current !== r || running || wb.sourceFile !== r.file) return
        try {
          capture(r)
        } catch (_) {
          r.result = null
        }
        draw()
      }, 150)
    }
    function leave() {
      if (current && current.file === wb.sourceFile) finishDraft()
      clearTimeout(timer)
      if (current && current.file === wb.sourceFile && wb.H) {
        const changed = dirtyCanvas || savedViewport !== viewportKey()
        if (changed || !current.snapshot) {
          if (changed) {
            current.edited = true
            current.saved = false
          }
          snapshot(current, changed && !!current.snapshot)
          try {
            capture(current)
          } catch {
            current.result = null
          }
          if (
            changed &&
            !wb.active.length &&
            applied?.mode === scaleMode() &&
            wb.res?.printScale?.mode === scaleMode()
          )
            background(current)
        }
      }
      current = null
    }
    async function load(r: BatchRow, token: number) {
      current = null
      loading = r
      const previous = { state: r.state, assessment: r.assessment, fp: r.fp, reason: r.reason }
      function interrupted() {
        if (generation !== token) return true
        if (!stop) return false
        Object.assign(r, previous)
        if (r.state === "pending") r.state = "cancelled"
        current = rows.find((row) => row.file === wb.sourceFile && !!wb.H) ?? null
        if (!current) clearWorkbench()
        else {
          setScaleMode(current.settings.mode)
          state.focalManual = current.settings.manual
          el("focalPx").value = current.settings.focal
          el("thicknessMm").value = current.settings.thickness
          el("photoRow").hidden = true
          el("photoFeedback").textContent = "已取消批次，保留上一张已完成的图片。"
        }
        return true
      }
      r.state = "running"
      r.assessment = null
      r.fp = null
      r.reason = ""
      draw()
      // analyzePhotoFile 在校验失败时可能正常返回，必须同时核对结果和本次源图。
      const oldCanvas = wb.sourceCanvas
      try {
        await digestPhoto(r.file)
        if (interrupted()) return
        const stored = r.snapshot || r.fromProject ? null : await lookup(r.file, r.settings)
        if (interrupted()) return
        if (stored) r.settings = stored.settings
        setScaleMode(r.settings.mode)
        state.focalManual = r.settings.manual
        el("focalPx").value = r.settings.focal
        el("thicknessMm").value = r.settings.thickness
        const cache = computed.get(r)
        const reuse =
          cache?.file === r.file &&
          cache.settings === JSON.stringify(r.settings) &&
          r.res?.ok &&
          r.frame &&
          r.snapshot &&
          r.H &&
          previous.state !== "failed"
        const out = await analyzePhotoFile(r.file, {
          keepBatch: true,
          profile: r.settings.profile ?? null,
          cached: reuse ? r : undefined,
        })
        if (interrupted()) return
        const res = out?.result
        if (
          !res?.ok ||
          res.layout_error ||
          res.multitarget_error ||
          wb.res !== res ||
          wb.sourceFile !== r.file ||
          !wb.sourceCanvas ||
          wb.sourceCanvas === oldCanvas ||
          !wb.H ||
          !wb.ready ||
          work.hidden
        ) {
          throw new Error(
            res?.layout_error ||
              res?.multitarget_error ||
              el("photoFeedback")?.textContent ||
              "无有效摊平结果",
          )
        }
        r.original ??= thumb(wb.sourceCanvas)
        markCanvas()
        if (r.coordVersion) {
          const bridge = (
            window as unknown as {
              PlateWorkbench?: { reapplySheetCoord?: (row: BatchRow) => Promise<boolean> }
            }
          ).PlateWorkbench
          if (!(await bridge?.reapplySheetCoord?.(r)))
            throw Error("坐标版本不匹配，已保留原编辑，未套用旧坐标")
        }
        if (r.snapshot) {
          if (!restore(r)) throw Error("尺度或标定已变化，已保留原编辑，未套用旧坐标")
          message(
            r.saved ? "restored" : "idle",
            r.saved ? "已恢复保存的编辑" : r.edited ? "已恢复本批次编辑" : "",
          )
        } else if (stored && restore(stored)) {
          r.edited = true
          r.saved = !stored.temporary
          if (stored.temporary) {
            saves.set(r, "仅本页保留")
            message("session", "仅保存在当前页面，关闭前请导出")
          }
        }
        if (out?.cached) {
          r.fp = previous.fp ?? model.fingerprint(r.snapshot!)
          r.assessment = previous.assessment
          r.state = previous.state
          r.reason = previous.reason
          if (!r.assessment) evaluate(r)
        } else {
          snapshot(r)
          capture(r)
        }
        current = r
      } catch (err) {
        if (generation !== token) return
        r.state = "failed"
        r.reason = String(err instanceof Error ? err.message : err).slice(0, 240)
        r.result = null
        r.counts = ""
        r.res = null
        r.assessment = null
        r.fp = null
        groups.normalize(rows)
        activeCanvas = activeFile = applied = null
        clearWorkbench()
        // 失败项只尝试从它自己的文件生成小图，不读上一张画布。
        if (!r.original && r.file.size <= 80 * 1024 * 1024) {
          let image
          try {
            image = await createImageBitmap(r.file, { resizeWidth: 320 })
            r.original = thumb(image)
          } catch (_) {
            /* 损坏图片无预览 */
          } finally {
            image?.close()
          }
        }
      } finally {
        if (generation === token) {
          loading = null
          draw()
        }
      }
    }
    function lock(value: boolean) {
      // 保持工作台内的取消按钮可用，仅锁定画布及编辑工具。
      el("advancedSection").inert = value
      for (const id of ["printMode", "printedSpan", "printedSpanY"])
        if (el(id)) (el(id) as Control).disabled = value
      for (const child of work.children) {
        if (child.id === "wbBatchBar") continue
        if (child.contains(el("wbCloseBtn"))) {
          for (const item of child.querySelectorAll<HTMLElement>(
            "button:not(#wbCloseBtn), input, select, details",
          ))
            item.inert = value
        } else (child as HTMLElement).inert = value
      }
    }
    function run(list: BatchRow[], focus: boolean) {
      const token = generation
      running = true
      stop = false
      lock(true)
      try {
        draw()
      } catch (err) {
        running = false
        lock(false)
        throw err
      }
      const done = policy?.hold()
      chain = chain
        .then(async () => {
          try {
            for (const row of list) {
              if (token !== generation || stop) break
              await load(row, token)
              await new Promise((resolve) => setTimeout(resolve, 0))
            }
          } finally {
            if (token === generation) {
              for (const row of list) if (row.state === "pending") row.state = "cancelled"
              running = false
              lock(false)
              loading = null
              if (focus && current && !stop && current === list[0]) {
                const id = current.group
                root.dispatchEvent(new CustomEvent("plate-selected", { detail: current.index }))
                root.dispatchEvent(
                  new CustomEvent("plate-retried", {
                    detail: rows.filter((r) => r.group === id && !r.excluded),
                  }),
                )
              }
              draw()
              if (focus && current) work.scrollIntoView({ block: "start" })
            }
          }
        })
        .catch((err) => {
          if (generation === token) {
            running = false
            lock(false)
            loading = null
            status.textContent = "批次异常：" + err.message
          }
        })
      if (done) chain = chain.finally(done)
      return chain
    }
    function openRow(r: BatchRow) {
      if (running || saving || !rows.includes(r)) return
      if (current === r && wb.sourceFile === r.file) {
        root.dispatchEvent(new CustomEvent("plate-selected", { detail: r.index }))
        work.scrollIntoView({ block: "start" })
        return
      }
      leave()
      return run([r], true)
    }
    function cancel() {
      if (running) {
        stop = true
        root.dispatchEvent(new Event("plate-cancel"))
        draw()
      }
    }
    function start(files: FileList | File[]) {
      root.dispatchEvent(new Event("plate-reset"))
      visibleCards.clear()
      notice.textContent = ""
      if (dialog.open) dialog.close()
      generation++
      clearTimeout(timer)
      activeFile = null
      current = loading = null
      running = stop = false
      lock(false)
      groups = model.create()
      selected.clear()
      sort.value = "index"
      groupFilter.value = ""
      appendGroup = null
      rows = Array.from(files || [], (file, index) =>
        groups.assign({ file, index, state: "pending" as const, settings: settings() }),
      )
      page = 0
      filter.value = "all"
      grid.scrollTop = 0
      root.hidden = !rows.length
      updatePhotoGuide()
      if (!rows.length) {
        grid.replaceChildren()
        if (el("wbBatchBar")) el("wbBatchBar").hidden = true
        return chain
      }
      return run(rows, false)
    }
    // 仅读取当前批次；打开归档时从原片重算投影，禁止从外部档案直接采用相机矩阵。
    const sheetDrafts = new WeakMap<File, SheetDraft>()
    const copyInputs = new WeakMap<File, SheetCopy>()
    function projectRows() {
      if (running || saving) throw Error("请等待当前批次或保存结束")
      if (wb.H && wb.sourceFile) {
        if (wb.res?.printScale?.mode !== scaleMode()) throw Error("用纸已更改，请先重新标定")
        finishDraft()
        if (current && current.file === wb.sourceFile) snapshot(current)
        else if (!rows.length) {
          const single: BatchRow = {
            settings: settings(),
            state: "pending" as const,
            file: wb.sourceFile,
            index: 0,
            group: 1,
            primary: true,
            excluded: false,
            coordVersion: wb.coordVersion ?? null,
          }
          snapshot(single)
          if (copyFiles.has(single.file)) single.isolatedCopy = true
          single.sheetCopy = copyInputs.get(single.file)
          single.sheetDraft = sheetDrafts.get(single.file)
          return [single]
        }
      }
      if (!rows.length) throw Error("请先导入照片")
      for (const row of rows) {
        row.sheetDraft = sheetDrafts.get(row.file)
        if (copyFiles.has(row.file)) row.isolatedCopy = true
        row.sheetCopy = copyInputs.get(row.file)
        if (row.file === wb.sourceFile) row.coordVersion = wb.coordVersion ?? null
      }
      return rows
    }
    async function importRows(entries: BatchRow[], index: number, onInstall?: () => void) {
      if (running || saving) throw Error("当前批次尚未结束")
      if (!entries.length) throw Error("空项目")
      const next: BatchRow[] = entries.map((r, i) => ({
        file: r.file,
        index: i,
        group: r.group,
        primary: !!r.primary,
        excluded: !!r.excluded,
        saved: !!r.saved,
        settings: r.settings,
        frame: r.frame,
        snapshot: r.snapshot,
        coordVersion: r.coordVersion ?? null,
        sheetDraft: r.sheetDraft ? structuredClone(r.sheetDraft) : undefined,
        sheetCopy: r.sheetCopy ? structuredClone(r.sheetCopy) : undefined,
        edited: !!r.edited,
        fromProject: true,
        state: "pending",
      }))
      const reset = start([]),
        token = generation
      await reset
      if (token !== generation) throw new DOMException("批次已切换", "AbortError")
      for (const row of entries) {
        if (row.sheetDraft) sheetDrafts.set(row.file, structuredClone(row.sheetDraft))
        if (row.isolatedCopy || row.sheetCopy) copyFiles.add(row.file)
        if (row.sheetCopy) {
          copyInputs.set(row.file, structuredClone(row.sheetCopy))
        }
      }
      rows = next
      onInstall?.()
      root.hidden = false
      groups = model.create(Math.max(...rows.map((r) => r.group)))
      const focus = rows[index] || rows[0]
      const primaries = rows.filter((r) => r.primary)
      await run([...rows.filter((r) => r !== focus), focus], false)
      if (token !== generation || rows !== next) throw new DOMException("批次已切换", "AbortError")
      for (const r of rows) r.primary = primaries.includes(r)
      groups.normalize(rows)
      draw()
      return { restored: rows, stopped: stop || rows.some((r) => r.state === "cancelled") }
    }
    return {
      start,
      save,
      cancel,
      refresh,
      persist,
      restoreSingle,
      openSingle,
      projectRows,
      importRows,
      hasRows: () => rows.length > 0,
      hasProjectRows: () => rows.some((r) => r.fromProject),
      sheetDraft: (file: File) => sheetDrafts.get(file),
      copyInput: (file: File) => copyInputs.get(file),
      updateCopy(file: File, input: SheetCopy) {
        if (
          !copyFiles.has(file) ||
          file !== wb.sourceFile ||
          running ||
          saving ||
          !sheetDrafts.has(file) ||
          input.width !== wb.imgW ||
          input.height !== wb.imgH
        )
          return
        const previous = copyInputs.get(file),
          next = structuredClone(input)
        copyInputs.set(file, next)
        return () => {
          if (copyInputs.get(file) !== next) return
          if (previous) copyInputs.set(file, previous)
          else copyInputs.delete(file)
        }
      },
      rememberSheet: (file: File, draft?: SheetDraft) => {
        if (file !== wb.sourceFile || running || saving) return false
        const old = sheetDrafts.get(file)
        if (
          !draft ||
          old?.format !== draft.format ||
          old.sheets.length !== draft.sheets.length ||
          !old.sheets.every((s) =>
            draft.sheets.some((t) => s.role === t.role && s.xMm === t.xMm && s.yMm === t.yMm),
          )
        )
          copyInputs.delete(file)
        if (draft) sheetDrafts.set(file, structuredClone(draft))
        else sheetDrafts.delete(file)
        return true
      },
      activeIndex: () => current?.index ?? 0,
      activeGroup: () => current?.group ?? null,
      busy: () => running || saving,
    }
  }
})()
Object.assign(typeof window === "undefined" ? globalThis : window, { createPlateReview })
