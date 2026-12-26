import { calibrateCamera, type Frame, type CameraProfile } from "./camera.ts"

type Profile = CameraProfile & { name: string }
const key = "plate.camera.v1"
let active: Profile | null = null
export function selectedCamera(): CameraProfile | null {
  return active ? { ...active } : null
}
function checked(input: unknown): Profile {
  if (!input || typeof input !== "object") throw Error("配置格式无效")
  const { width, height, fx, fy, cx, cy, k1, k2, p1, p2, name } = input as Profile
  const scale = Math.max(width, height)
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 60 ||
    ![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 65536) ||
    ![fx, fy, cx, cy, k1, k2, p1, p2].every(Number.isFinite) ||
    fx !== fy ||
    fx < scale * 0.35 ||
    fx > scale * 3 ||
    Math.abs(cx - width / 2) > 0.51 ||
    Math.abs(cy - height / 2) > 0.51 ||
    Math.abs(k1) > 0.65 ||
    Math.abs(k2) > 0.55 ||
    p1 !== 0 ||
    p2 !== 0
  )
    throw Error("参数无效，仅支持中心主点、方形像素与双径向系数。")
  const limit = (width * width + height * height) / (4 * fx * fx)
  for (let i = 0; i <= 100; i++) {
    const r = (limit * i) / 100,
      d = 1 + 3 * k1 * r + 5 * k2 * r * r
    if (d < 0.2 || d > 1.95) throw Error("畸变系数无法安全覆盖图像边缘")
  }
  const output: Profile = {
    name: name.trim(),
    width,
    height,
    fx,
    fy,
    cx,
    cy,
    k1,
    k2,
    p1,
    p2,
    model: "center-f-k1-k2",
  }
  const record = input as CameraProfile
  if (record.model !== undefined && record.model !== output.model) throw Error("不支持此相机模型")
  if (record.format === "A3" || record.format === "A4") output.format = record.format
  for (const field of [
    "frames",
    "trainCount",
    "validationCount",
    "rms",
    "trainRms",
    "validationRms",
    "relativeFocalStd",
    "edgeStdPx",
  ]) {
    const value = record[field]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000)
      output[field] = value
  }
  return output
}

export function initCameraPanel(analyze: (file: File) => Promise<Frame>): void {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById("camera" + id) as T
  const dialog = get<HTMLDialogElement>("Panel"),
    select = get<HTMLSelectElement>("Select"),
    title = get<HTMLInputElement>("Name"),
    photos = get<HTMLInputElement>("Frames"),
    source = get<HTMLInputElement>("ImportFile"),
    progress = get<HTMLProgressElement>("Progress")
  const btn = (id: string) => get<HTMLButtonElement>(id)
  const list: Profile[] = []
  let busy = false,
    stopping = false,
    confirmDelete = false,
    storageWarning = ""
  function status(text: string, error = false) {
    const n = get("Status")
    n.textContent = text + (storageWarning ? " " + storageWarning : "")
    n.className = "feedback " + (error ? "error" : storageWarning ? "warn" : "info")
  }
  function persist() {
    try {
      localStorage.setItem(key, JSON.stringify(list))
      storageWarning = ""
    } catch {
      storageWarning = "浏览器无法保存更改，仅本次会话有效，请及时导出。"
    }
  }
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    if (!Array.isArray(value) || value.length > 32) throw Error()
    list.push(...value.map(checked))
  } catch {
    storageWarning = "本机存储受限或历史配置损坏。"
  }
  const current = () => list[select.selectedIndex - 1]
  function details() {
    confirmDelete = false
    btn("Delete").textContent = "删除配置"
    const p = current()
    btn("Delete").disabled = btn("Export").disabled = busy || !p
    get("Details").textContent = p
      ? `${p.width} × ${p.height} px · 焦距 ${p.fx.toFixed(2)} px · k1 ${p.k1.toFixed(6)} · k2 ${p.k2.toFixed(6)}。${typeof p.validationRms === "number" ? `留出验证 RMS ${p.validationRms.toFixed(3)} px（非毫米误差）。` : ""}仅用于同拍摄模式的单靶图。`
      : "普通模式使用照片本身的标定结果。"
  }
  function refresh(p: Profile | null) {
    select.replaceChildren(
      new Option("普通模式 · 不应用配置", ""),
      ...list.map((item, i) => new Option(item.name, String(i))),
    )
    select.selectedIndex = p ? list.indexOf(p) + 1 : 0
    details()
  }
  function lock(value: boolean) {
    busy = value
    photos.disabled = title.disabled = select.disabled = value
    for (const id of ["Calibrate", "Apply", "Import"]) btn(id).disabled = value
    btn("Stop").hidden = !value
    btn("Stop").disabled = false
    progress.hidden = !value
    details()
  }
  function add(p: Profile) {
    if (list.length >= 32) throw Error("最多保存 32 个相机配置，请删除不使用的配置。")
    if (list.some((x) => x.name === p.name)) throw Error("配置名称重复，请改名后重试。")
    list.push(p)
    persist()
    refresh(p)
    status("配置已添加，尚未应用。核对设备与拍摄模式后点击「应用选择」。")
  }
  function apply(p: Profile | null) {
    active = p
    get("Mode").textContent = p ? p.name : "相机标定"
    btn("Open").dataset.active = String(!!p)
    btn("Open").title = p ? "当前相机：" + p.name : "普通模式"
    document.dispatchEvent(new CustomEvent("plate-camera-change", { detail: selectedCamera() }))
    const note = (p ? "已选择 " + p.name : "已切换普通模式") + "。当前结果不会自动改变，已有照片请重新标定。"
    status(note)
    const hint = document.getElementById("scaleNote")
    if (hint) hint.textContent = note
  }
  btn("Open").onclick = () => {
    refresh(active)
    status(active ? "本次已选择：" + active.name : "本次使用普通模式。选择配置后请点击应用。")
    dialog.showModal()
  }
  dialog.onkeydown = (e) => e.stopPropagation()
  dialog.oncancel = (e) => {
    if (busy) {
      e.preventDefault()
      stop()
    }
  }
  btn("Close").onclick = () => {
    if (busy) stop()
    else dialog.close()
  }
  select.onchange = () => {
    details()
    status("仅预览，点击「应用选择」才会生效。")
  }
  btn("Apply").onclick = () => {
    details()
    apply(current() ?? null)
  }
  btn("Delete").onclick = () => {
    const p = current()
    if (!p) return
    if (!confirmDelete) {
      confirmDelete = true
      btn("Delete").textContent = "确认删除"
      status(`再次点击删除「${p.name}」，或切换选项取消。`)
      return
    }
    list.splice(list.indexOf(p), 1)
    persist()
    if (p === active) apply(null)
    else status("已删除配置。")
    refresh(active)
  }
  btn("Export").onclick = () => {
    const p = current()
    if (!p) return
    const url = URL.createObjectURL(
      new Blob([JSON.stringify({ version: 1, profile: p })], { type: "application/octet-stream" }),
    )
    const link = document.createElement("a")
    link.download = "camera.platecam"
    link.href = url
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  }
  btn("Import").onclick = () => source.click()
  source.onchange = async () => {
    const file = source.files?.[0]
    source.value = ""
    if (!file || busy) return
    lock(true)
    progress.hidden = true
    stopping = false
    try {
      if (file.size > 16384) throw Error("配置文件过大")
      const doc = JSON.parse(await file.text())
      if (stopping) {
        status("已取消")
        return
      }
      if (doc?.version !== 1) throw Error("不支持该配置版本")
      const p = checked(doc.profile)
      if (list.some((x) => x.name === p.name) && title.value.trim()) p.name = title.value.trim()
      add(checked(p))
    } catch (e) {
      status(e instanceof Error ? e.message : "导入失败", true)
    } finally {
      lock(false)
    }
  }
  function stop() {
    stopping = true
    btn("Stop").disabled = true
    status("正在停止，当前照片处理结束后取消。")
  }
  btn("Stop").onclick = stop
  btn("Calibrate").onclick = async () => {
    if (busy) return
    const name = title.value.trim(),
      input = Array.from(photos.files ?? [])
    if (!name || list.some((p) => p.name === name)) {
      status("请填写唯一的设备与拍摄模式名称。", true)
      title.focus()
      return
    }
    if (input.length < 8 || input.length > 60) {
      status("请选择 8–60 张标定照片。", true)
      return
    }
    const frames: Frame[] = []
    let skipped = 0,
      last = ""
    stopping = false
    lock(true)
    progress.max = input.length
    progress.value = 0
    try {
      for (const [i, file] of input.entries()) {
        if (stopping) break
        status(`识别第 ${i + 1}/${input.length} 张 · 已收集 ${frames.length} 张 · 跳过 ${skipped} 张`)
        try {
          if (!file.size || file.size > 80 * 1024 * 1024) throw Error("图片为空或超过 80 MiB")
          const f = await analyze(file),
            first = frames[0]
          if (f.markers.length !== 4) throw Error("需要单张完整标定纸")
          if (first && (f.width !== first.width || f.height !== first.height || f.format !== first.format))
            throw Error("分辨率、方向或纸型不一致")
          frames.push(f)
        } catch (e) {
          skipped++
          last = e instanceof Error ? e.message : "照片无效"
        }
        progress.value = i + 1
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (stopping) {
        status("标定已取消，未更改配置。")
        return
      }
      status(`正在求解 ${frames.length} 张照片…`)
      await new Promise((resolve) => setTimeout(resolve, 30))
      if (stopping) {
        status("已取消")
        return
      }
      add(checked({ ...calibrateCamera(frames), name }))
      title.value = ""
      photos.value = ""
      status(`已标定 ${frames.length} 张，跳过 ${skipped} 张。点击「应用选择」启用，并用独立照片复核。`)
    } catch (e) {
      status(
        `${e instanceof Error ? e.message : "标定失败"}（收集 ${frames.length}，跳过 ${skipped}）${last ? " · " + last : ""}`,
        true,
      )
    } finally {
      lock(false)
    }
  }
  refresh(null)
}
