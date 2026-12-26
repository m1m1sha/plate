type Line = { edge: [[number, number], [number, number]]; kind: "outer" | "inner"; manual: boolean }
type Anchor = "start" | "end" | "center"
type Mode = "length" | "parallel" | "perpendicular" | "equal"
type Handlers = {
  select: (index: number) => void
  preview: (index: number, target: number, anchor: Anchor, linked: boolean, mode: Mode, ref: number) => void
  apply: () => void
  cancel: () => void
}
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "") {
  const el = document.createElement(tag)
  el.textContent = text
  return el
}
function field(name: string, caption: string, control: HTMLSelectElement | HTMLInputElement) {
  const label = node("label", caption)
  control.id = label.htmlFor = "dimension" + name
  label.append(control)
  return label
}
function select(choices: string[][] = []) {
  const el = (window.PlateUI?.create("select") ?? node("select")) as HTMLSelectElement
  for (const [v, text] of choices) el.add(new Option(text, v))
  return el
}
function action(name: string, text: string, variant: "button" | "ghost" | "primary") {
  const btn = window.PlateUI?.create(variant) ?? node("button")
  btn.type = "button"
  btn.id = "dimension" + name
  btn.textContent = text
  return btn
}
function lengthOf({ edge: [a, b] }: Line) {
  return Math.hypot(b[0] - a[0], b[1] - a[1])
}
export function bindDimensions(host: HTMLElement, lines: Line[], selected: number, handlers: Handlers): void {
  const panel = node("section")
  panel.className = "dim-editor"
  panel.setAttribute("aria-label", "局部线段编辑")
  host.replaceChildren(panel)
  panel.append(node("strong", "局部线段编辑"))
  if (!lines.length) {
    panel.append(node("p", "请先绘制一条外框线或内线。无需闭合。"))
    return
  }
  const line = select(),
    ref = select(),
    mode = select([
      ["length", "指定长度"],
      ["parallel", "平行"],
      ["perpendicular", "垂直"],
      ["equal", "等长"],
    ]),
    anchor = select([
      ["start", "起点"],
      ["end", "终点"],
      ["center", "中心"],
    ])
  const target = (window.PlateUI?.create("input") ?? node("input")) as HTMLInputElement
  target.type = "number"
  target.min = "0"
  target.step = "any"
  target.inputMode = "decimal"
  target.placeholder = "输入最终长度"
  const linked = node("input")
  linked.type = "checkbox"
  linked.checked = true
  const linkField = field("Linked", "联动相邻端点", linked)
  linkField.className = "dim-linked"
  linkField.prepend(linked)
  const measure = node("output"),
    status = node("p")
  status.id = "dimensionStatus"
  status.setAttribute("role", "status")
  target.setAttribute("aria-describedby", status.id)
  const valueField = field("Target", "目标长度 (mm)", target),
    refField = field("Ref", "参照线段", ref)
  const controls = node("div")
  controls.className = "dim-controls"
  controls.append(field("Mode", "编辑方式", mode), field("Anchor", "固定位置", anchor))
  const buttons = node("div")
  buttons.className = "dim-actions"
  const preview = action("Preview", "预览", "button"),
    apply = action("Apply", "应用修改", "primary"),
    cancel = action("Cancel", "取消", "ghost")
  buttons.append(preview, apply, cancel)
  panel.append(
    node("p", "仅修改所选线段及联动端点，不缩放整图。"),
    field("Line", "选择线段", line),
    measure,
    controls,
    valueField,
    refField,
    linkField,
    buttons,
    status,
  )
  const options = document.createDocumentFragment()
  lines.forEach((l, i) =>
    options.append(
      new Option(
        `${i + 1} · ${l.manual ? "手绘" : "自动"}${l.kind === "outer" ? "外框" : "内线"} · ${lengthOf(l).toFixed(2)} mm`,
        String(i),
      ),
    ),
  )
  ref.append(options.cloneNode(true))
  line.append(options)
  let current = lines[selected] ? selected : 0,
    pending = false
  function notify(message: string, error = false) {
    status.textContent = message
    status.dataset.error = String(error)
  }
  function attempt(fn: () => void) {
    try {
      fn()
      return true
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true)
      return false
    }
  }
  function invalidate() {
    const active = pending
    apply.disabled = cancel.disabled = true
    pending = false
    notify("")
    return !active || attempt(handlers.cancel)
  }
  function validate() {
    const fixed = mode.value === "length",
      n = target.valueAsNumber
    const invalid = fixed && !(n > 0 && Number.isFinite(n))
    target.setAttribute("aria-invalid", String(invalid))
    preview.disabled = invalid || (!fixed && (!lines[ref.selectedIndex] || ref.selectedIndex === current))
    if (invalid) notify("请填写大于 0 的最终长度，单位为毫米。", true)
    else if (preview.disabled) notify("请选择另一条线段作为参照。", true)
  }
  function refresh() {
    valueField.hidden = mode.value !== "length"
    refField.hidden = !valueField.hidden
    validate()
  }
  function show(index: number) {
    current = index
    line.selectedIndex = index
    const item = lines[index],
      [a, b] = item.edge,
      len = lengthOf(item)
    measure.textContent = `当前 ${len.toFixed(3)} mm · ${((Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI).toFixed(2)}°`
    target.value = String(Number(len.toFixed(6)))
    for (const o of ref.options) o.disabled = o.index === index
    ref.selectedIndex = lines.length === 1 ? -1 : index === 0 ? 1 : 0
    for (const o of mode.options) o.disabled = o.value !== "length" && lines.length === 1
    refresh()
  }
  line.onchange = () => {
    const index = line.selectedIndex
    if (index === current || !lines[index]) return
    if (!invalidate() || !attempt(() => handlers.select(index))) {
      line.selectedIndex = current
      return
    }
    if (panel.parentNode === host) show(index)
  }
  target.oninput =
    mode.onchange =
    anchor.onchange =
    linked.onchange =
    ref.onchange =
      () => {
        if (invalidate()) refresh()
      }
  preview.onclick = () => {
    if (!invalidate()) return
    validate()
    if (preview.disabled) return
    const op = mode.value as Mode,
      reference = op === "length" ? -1 : ref.selectedIndex,
      mm = op === "length" ? target.valueAsNumber : lengthOf(lines[op === "equal" ? reference : current])
    if (!attempt(() => handlers.preview(current, mm, anchor.value as Anchor, linked.checked, op, reference)))
      return
    pending = true
    apply.disabled = cancel.disabled = false
    notify(`预览长度 ${Number(mm.toFixed(6))} mm，尚未应用。`)
  }
  cancel.onclick = () => {
    if (invalidate()) notify("预览已取消。")
  }
  apply.onclick = () => {
    if (!pending) return
    pending = false
    apply.disabled = cancel.disabled = true
    if (attempt(handlers.apply)) notify("线段已修改。")
  }
  panel.onkeydown = (e) => {
    if (e.key === "Escape" && pending) {
      e.stopPropagation()
      e.preventDefault()
      cancel.click()
    } else if (e.key === "Enter" && e.target === target) {
      e.preventDefault()
      preview.click()
    }
  }
  invalidate()
  show(current)
}
