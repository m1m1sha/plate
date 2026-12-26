import type { Point } from "./geometry.ts"
export type Check = { a: number; b: number; mm: number; use: "fit" | "check" }
export type RowState = { key: string; checks: Check[]; locked?: string[] }
type Handlers = {
  change: (checks: Check[]) => void
  highlight: (a: number, b: number) => void
  preview: (sx: number, sy: number) => void
  apply: (sx: number, sy: number) => void
}
type Mode = "uniform" | "axes"
type Scale = { sx: number; sy: number }
const pairKey = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`
const unit: Scale = { sx: 1, sy: 1 }
function length(points: Point[], a: number, b: number, { sx, sy }: Scale = unit) {
  return Math.hypot((points[a][0] - points[b][0]) * sx, (points[a][1] - points[b][1]) * sy)
}
function valid(points: Point[], c: Check) {
  return (
    [c.a, c.b].every((i) => Number.isInteger(i) && i >= 0 && i < points.length) &&
    c.a !== c.b &&
    Number.isFinite(c.mm) &&
    c.mm > 0 &&
    (c.use === "fit" || c.use === "check")
  )
}
// 各实测长度同权（mm）。独立复核项绝不进入拟合、权重或异常点筛选。
export function fitScale(points: Point[], checks: Check[], mode: Mode, limit: number): Scale {
  if (
    !Number.isFinite(limit) ||
    limit <= 0 ||
    !points.every((p) => p.length === 2 && p.every(Number.isFinite))
  )
    throw Error("坐标或容差无效")
  const seen = new Set<string>()
  for (const c of checks) {
    if (!valid(points, c)) throw Error("实测值或顶点无效")
    const key = pairKey(c.a, c.b)
    if (seen.has(key)) throw Error("同一距离不能重复计入")
    seen.add(key)
  }
  const fit = checks
    .filter((c) => c.use === "fit")
    .map(({ a, b, mm }) => {
      const x = points[a][0] - points[b][0],
        y = points[a][1] - points[b][1],
        d = Math.hypot(x, y)
      if (!Number.isFinite(d) || d < 1) throw Error("校准距离不足 1 mm，请选择更长基准")
      return { x, y, d, mm }
    })
  if (!fit.length) throw Error("请填写实测值，并至少选一项作为校准")
  let sx = fit.reduce((s, r) => s + r.d * r.mm, 0) / fit.reduce((s, r) => s + r.d * r.d, 0),
    sy = sx
  if (mode === "axes") {
    // 板面坐标轴分别缩放；两条相反斜率且绝对斜率相同的线也无法独立确定两轴。
    let converged = false
    for (let i = 0; i < 16; i++) {
      let xx = 0,
        xy = 0,
        yy = 0,
        u = 0,
        v = 0
      for (const { x, y, mm } of fit) {
        const d = Math.hypot(sx * x, sy * y),
          jx = (sx * x * x) / d,
          jy = (sy * y * y) / d
        xx += jx * jx
        xy += jx * jy
        yy += jy * jy
        u += jx * (mm - d)
        v += jy * (mm - d)
      }
      const det = xx * yy - xy * xy
      if (!(det > 0.0025 * (xx + yy) ** 2))
        throw Error("双轴需要两组方向独立且跨度足够的距离，建议分别选择近水平与近垂直长边")
      const dx = (yy * u - xy * v) / det,
        dy = (xx * v - xy * u) / det
      sx += dx
      sy += dy
      if (Math.hypot(dx, dy) < 1e-10) {
        converged = true
        break
      }
    }
    if (!converged) throw Error("双轴求解未收敛，请核对方向与录入值")
  }
  if (![sx, sy].every((k) => Number.isFinite(k) && k >= 0.9 && k <= 1.1))
    throw Error("修正超过 ±10%，请检查毫米单位或重新标定")
  if (
    fit.some(
      ({ x, y, d, mm }) => Math.abs(Math.hypot(sx * x, sy * y) - mm) > Math.min(limit, 2, d * 0.01) + 1e-8,
    )
  )
    throw Error("校准距离互相冲突，请核对边号、单位和实测值")
  return { sx, sy }
}
type Entry = {
  a: number
  b: number
  row: HTMLTableRowElement
  input: HTMLInputElement
  role: HTMLSelectElement
  value: HTMLElement
  diff: HTMLElement
}
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "") {
  const el = document.createElement(tag)
  el.textContent = text
  return el
}
function button(id: string, title: string, fn: () => void) {
  const btn = window.PlateUI?.create("button") ?? node("button")
  btn.type = "button"
  btn.textContent = title
  if (id) btn.id = id
  btn.onclick = fn
  return btn
}
function select(id: string, label: string, options: string[][]) {
  const s = (window.PlateUI?.create("select") ?? node("select")) as HTMLSelectElement
  if (id) s.id = id
  s.setAttribute("aria-label", label)
  for (const [v, t] of options) s.add(new Option(t, v))
  return s
}
// 比较同一组留出距离，不能用校准残差代替；检查每一项而非只看峰值。
export function compareIndependent(points: Point[], checks: Check[], scale: Scale, limit: number) {
  const rows = checks
    .filter((c) => c.use === "check")
    .map((c) => {
      const before = Math.abs(length(points, c.a, c.b, unit) - c.mm),
        after = Math.abs(length(points, c.a, c.b, scale) - c.mm)
      return {
        a: c.a,
        b: c.b,
        before,
        after,
        delta: after - before,
        crossed: before <= limit && after > limit,
      }
    })
  const worse = rows.filter((r) => r.crossed || r.delta > 1e-8).sort((a, b) => b.delta - a.delta)
  return {
    rows,
    worse,
    improved: rows.filter((r) => !r.crossed && r.delta < -1e-8).length,
    crossed: worse.filter((r) => r.crossed).length,
    peakBefore: rows.reduce((v, r) => Math.max(v, r.before), 0),
    peakAfter: rows.reduce((v, r) => Math.max(v, r.after), 0),
  }
}
export function bindOutline(
  host: HTMLElement,
  points: Point[],
  state: RowState,
  limit: number,
  handlers: Handlers,
  pairs: [number, number][] = points.map((_, i) => [i, (i + 1) % points.length]),
): void {
  const mount = host.querySelector<HTMLElement>("#outlineMount") ?? host.appendChild(node("div"))
  mount.id = "outlineMount"
  mount.replaceChildren()
  const n = points.length
  host.hidden = false
  if (n < 2 || !points.every((p) => p.every(Number.isFinite))) {
    mount.append(node("p", "请先绘制或识别一条线段。"))
    return
  }
  const byKey = new Map(state.checks.filter((c) => valid(points, c)).map((c) => [pairKey(c.a, c.b), c]))
  const entries = new Map<string, Entry>()
  const summary = node("output"),
    message = node("p"),
    guide = node("p", "单位 mm。点边号定位；偏差 = 图纸 − 实测。校准项仅用于拟合，不能证明达标。")
  summary.id = "verifiedDelta"
  summary.setAttribute("aria-live", "polite")
  message.setAttribute("role", "status")
  guide.className = "hint"
  const table = node("table"),
    head = table.createTHead().insertRow(),
    body = table.createTBody(),
    scroll = node("div")
  scroll.className = "outline-scroll"
  scroll.append(table)
  table.setAttribute("aria-label", "外框边与对角线复核，单位毫米")
  for (const title of ["边 / 距离", "实测", "用途"]) head.append(node("th", title))
  const mode = select("outlineMode", "尺度校正方式", [
    ["uniform", "统一缩放"],
    ["axes", "板面 X / Y 双轴"],
  ])
  let preview: Scale | null = null
  function cancel() {
    if (preview) {
      preview = null
      handlers.preview(1, 1)
    }
    message.textContent = ""
    refresh()
  }
  function values(): Check[] {
    const checks: Check[] = []
    for (const { a, b, input, role } of entries.values()) {
      const mm = input.valueAsNumber
      if (Number.isFinite(mm) && mm > 0)
        checks.push({ a, b, mm, use: role.value === "fit" ? "fit" : "check" })
    }
    return checks
  }
  function changed() {
    cancel()
    handlers.change(values())
  }
  function focus(entry: Entry) {
    for (const { row } of entries.values()) row.classList.toggle("is-active", row === entry.row)
    handlers.highlight(entry.a, entry.b)
  }
  function add(a: number, b: number, index?: number) {
    const key = pairKey(a, b),
      existing = entries.get(key)
    if (existing) return existing
    const row = body.insertRow(),
      c = byKey.get(key),
      name = index === undefined ? `P${a + 1}–P${b + 1}` : `边 ${index + 1}`
    if (index !== undefined) row.dataset.edge = String(index)
    else row.dataset.diagonal = key
    row.dataset.a = String(a)
    row.dataset.b = String(b)
    const input = (window.PlateUI?.create("input") ?? node("input")) as HTMLInputElement
    input.type = "number"
    input.inputMode = "decimal"
    input.step = "any"
    input.min = "0"
    input.placeholder = "毫米"
    input.setAttribute("aria-label", `${name} 实测长度`)
    if (c) input.value = String(c.mm)
    const role = select("", `${name} 用途`, [
      ["check", "核对"],
      ["fit", "校准"],
    ])
    const locked = state.locked?.includes(key) ?? false
    role.value = locked ? "fit" : (c?.use ?? "check")
    if (locked) {
      role.disabled = true
      role.title = "此距离已参与校正，不能改作独立核对；请先撤销或重置校正"
    }
    const value = node("span"),
      diff = node("span"),
      entry = { a, b, input, role, row, value, diff }
    entries.set(key, entry)
    const target = button("", name, () => {
      input.focus()
      input.select()
    })
    target.title = `P${a + 1} → P${b + 1}`
    row.insertCell().append(target, value)
    row.insertCell().append(input, diff)
    const last = row.insertCell()
    last.append(role)
    if (index === undefined)
      last.append(
        button("", "移除", () => {
          entries.delete(key)
          row.remove()
          changed()
        }),
      )
    input.onfocus = role.onfocus = () => focus(entry)
    input.oninput = role.onchange = changed
    return entry
  }
  pairs.forEach(([a, b], i) => add(a, b, i))
  for (const c of byKey.values()) add(c.a, c.b)
  const comparison = node("output"),
    ack = node("input"),
    ackLabel = node("label")
  comparison.id = "outlineComparison"
  comparison.setAttribute("aria-live", "polite")
  ack.type = "checkbox"
  ack.id = "outlineAcceptRisk"
  ackLabel.htmlFor = ack.id
  ackLabel.append(ack, "我已核对变差项，仍按预览校正整图")
  ack.onchange = () => {
    apply.disabled = !preview || !ack.checked
  }
  function compare() {
    ack.checked = false
    ackLabel.hidden = true
    comparison.hidden = !preview
    comparison.textContent = ""
    comparison.dataset.risk = ""
    if (!preview) return
    const result = compareIndependent(points, values(), preview, limit)
    if (!result.rows.length) {
      comparison.dataset.risk = "unknown"
      comparison.textContent = "无独立核对项，无法判断校正是否改善。建议另量一条对边或对角线。"
      return
    }
    const { peakBefore, peakAfter, worse, improved, crossed } = result
    const trend = `独立核对最大绝对偏差 ${peakBefore.toFixed(3)} → ${peakAfter.toFixed(3)} mm。改善 ${improved} 项，变差 ${worse.length} 项。`
    comparison.textContent = trend
    if (worse.length) {
      comparison.dataset.risk = "worse"
      ackLabel.hidden = false
      apply.disabled = true
      const names = worse.slice(0, 3).map(({ a, b, delta }) => {
        const row = entries.get(pairKey(a, b))?.row
        const id = row?.dataset.edge
        return `${id === undefined ? `P${a + 1}–P${b + 1}` : `边 ${Number(id) + 1}`} +${delta < 0.001 ? "不足 0.001" : delta.toFixed(3)} mm`
      })
      comparison.textContent += ` 新增超限 ${crossed} 项。${names.join("；")}${worse.length > 3 ? " 等" : ""}。请检查实测值和校准基准。`
    }
  }
  function refresh() {
    let count = 0,
      fit = 0,
      peak = 0,
      sum = 0,
      residual = 0,
      invalid = false
    for (const { a, b, row, input, role, value, diff } of entries.values()) {
      const d = length(points, a, b, preview ?? unit),
        mm = input.valueAsNumber,
        bad = input.validity.badInput || (!!input.value && !(mm > 0 && Number.isFinite(mm)))
      value.textContent = d.toFixed(2)
      input.setAttribute("aria-invalid", String(bad))
      invalid ||= bad
      if (bad || !input.value) {
        row.dataset.tone = bad ? "high" : "empty"
        diff.textContent = bad ? "需正数" : "—"
        continue
      }
      const delta = d - mm,
        abs = Math.abs(delta),
        cal = role.value === "fit"
      diff.textContent = `${delta > 0 ? "+" : ""}${delta.toFixed(3)}`
      if (preview && !cal) {
        const prior = Math.abs(length(points, a, b, unit) - mm)
        diff.textContent += abs > prior + 1e-8 ? " · 变差" : abs < prior - 1e-8 ? " · 改善" : " · 持平"
      }
      row.dataset.tone = cal ? "fit" : abs > limit ? "high" : abs === limit ? "equal" : "ok"
      if (cal) {
        fit++
        residual = Math.max(residual, abs)
      } else {
        count++
        peak = Math.max(peak, abs)
        sum += abs
      }
    }
    summary.textContent = [
      preview ? "预览值" : "当前值",
      `独立核对 ${count} 项`,
      count
        ? `最大绝对偏差 ${peak.toFixed(3)} / 平均 ${(sum / count).toFixed(3)} mm（${peak > limit ? "超过目标" : peak === limit ? "达到上限" : "仅已核对项在目标内"}）`
        : "尚无独立核对",
      fit ? `校准 ${fit} 项，最大残差 ${residual.toFixed(3)} mm` : "",
      invalid ? "请修正无效输入" : "",
    ]
      .filter(Boolean)
      .join(" · ")
    apply.disabled = !preview || invalid
    compare()
    undo.disabled = !preview
    show.disabled = !fit || invalid
    clear.disabled = !fit && !count && !invalid && !body.querySelector("[data-diagonal]")
  }
  const show = button("outlinePreview", "校正预览", () => {
    cancel()
    try {
      const scale = fitScale(points, values(), mode.value === "axes" ? "axes" : "uniform", limit)
      handlers.preview(scale.sx, scale.sy)
      preview = scale
      message.textContent = `预览：X ×${scale.sx.toFixed(6)}，Y ×${scale.sy.toFixed(6)}。尚未应用。`
      refresh()
    } catch (e) {
      message.textContent = e instanceof Error ? e.message : "校准失败"
    }
  })
  const apply = button("outlineApply", "应用", () => {
    if (!preview || (!ackLabel.hidden && !ack.checked)) return
    const { sx, sy } = preview
    preview = null
    refresh()
    message.textContent = ""
    handlers.apply(sx, sy)
  })
  const undo = button("outlineCancel", "取消预览", cancel)
  const clear = button("outlineClear", "清空实测", () => {
    byKey.clear()
    for (const [key, e] of entries) {
      if (e.row.hasAttribute("data-diagonal")) {
        e.row.remove()
        entries.delete(key)
      } else {
        e.input.value = ""
        if (!e.role.disabled) e.role.value = "check"
      }
    }
    changed()
  })
  const vertices = points.map((_, i) => [String(i), `P${i + 1}`]),
    a = select("outlineFrom", "对角线起点", vertices),
    b = select("outlineTo", "对角线终点", vertices)
  b.value = n > 2 ? "2" : "1"
  const diagonals = node("div")
  diagonals.className = "outline-actions"
  diagonals.append(
    a,
    b,
    button("outlineAdd", "添加对角线", () => {
      if (a.value === b.value) {
        message.textContent = "请选择两个不同顶点"
        return
      }
      cancel()
      const entry = add(Number(a.value), Number(b.value))
      entry.input.focus()
      refresh()
    }),
  )
  const actions = node("div")
  actions.className = "outline-actions"
  mode.onchange = cancel
  actions.append(mode, show, apply, undo, clear)
  mount.append(
    node("strong", "实测核对与整图校正"),
    guide,
    scroll,
    ...(n > 2 ? [diagonals] : []),
    summary,
    comparison,
    ackLabel,
    actions,
    message,
  )
  refresh()
  host.ontoggle = () => {
    if (!(host as HTMLDetailsElement).open) cancel()
  }
}
