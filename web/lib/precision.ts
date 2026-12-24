// 用户目标只用于复核排序；不改变 Rust 工程基准、原始观测和几何解。
import { PlateUncertainty, type Drawing, type Observation } from "./uncertainty.ts"
export const PlatePrecision = (function (root: typeof globalThis) {
  "use strict"
  const key = "plate.userTolerance.mm.v1"
  let target = 2
  function valid(n: number) {
    return Number.isFinite(n) && n >= 0.01 && n <= 10000 && Math.abs(n * 100 - Math.round(n * 100)) < 1e-8
  }
  try {
    if (root.document) {
      const n = Number(root.localStorage?.getItem(key))
      if (valid(n)) target = n
    }
  } catch (_) {}
  function set(n: number) {
    if (!valid(n)) return false
    target = n
    try {
      if (root.document) root.localStorage?.setItem(key, String(n))
    } catch (_) {}
    return true
  }
  function closed(wb: Drawing) {
    const ring = wb.auto?.outer || []
    return (
      (ring.length >= 3 &&
        ring.every((e, i) => {
          const a = e[1],
            b = ring[(i + 1) % ring.length][0]
          return Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.1
        })) ||
      !!wb.segments?.outer?.some((s) => s.closed && s.points.length >= 3)
    )
  }
  // 对未取整的估值分级，显示取整不能反过来影响颜色。
  function headline(n: number | null | undefined) {
    if (n == null || !Number.isFinite(n) || n <= 0) return "最大误差暂无法评估"
    const limit = Math.ceil(n)
    return `预计最大误差${n === limit ? "≤" : "＜"}${limit} mm`
  }
  // 同一跨度分别按纸宽、纸高标定的差值，只表示尺度敏感性，不是误差上界。
  function scaleSpread(res: Observation | null, geometry: Drawing | null) {
    const s = res?.printScale,
      b = s?.bounds
    if (
      !s?.approximate ||
      !Array.isArray(b) ||
      b.length !== 4 ||
      !b.every(Number.isFinite) ||
      !(s.factor > 0) ||
      !geometry
    )
      return null
    const [l, t, r, d] = b
    if (!(r > l && d > t)) return null
    const spans = geometry.auto?.sizeMm
    if (!Array.isArray(spans) || !spans.every(Number.isFinite)) return null
    const L = Math.max(...spans)
    const delta = (L / s.factor) * Math.abs(210 / (r - l) - 297 / (d - t))
    return Number.isFinite(delta) && delta >= 0 ? delta : null
  }
  function assess(res: Observation | null, complete = true, geometry: Drawing | null = null) {
    const gate = res?.accuracy,
      sc = res?.selfcal,
      scale = res?.printScale,
      reasons: string[] = []
    const invalid = !res || res.ok === false || res.layout_error || res.multitarget_error
    const mismatch = sc?.mismatch_suspected || res?.mismatch_assessment?.block_mm_output
    const residual = sc?.residual_warning || (sc?.rms_px ?? 0) > 0.25
    const ambiguous = res?.paper?.ambiguous || scale?.classification === "ambiguous"
    const blocked = invalid || mismatch || !complete || ambiguous
    const factor = scale?.factor ?? 1
    const validScale = Number.isFinite(factor) && factor > 0
    if (invalid) reasons.push("定标失败，请保证四角标清晰可见")
    if (mismatch) reasons.push("标靶几何失配，请平贴标靶后重拍")
    if (!complete) reasons.push("请先闭合外框")
    if (ambiguous) reasons.push("纸型或比例不明确，请核对上排角标中心距")
    if (residual) reasons.push("重投影残差偏高，请检查标靶共面、焦距和拍摄稳定性")
    if (res?.selfcal_error) reasons.push("自标定未完成")
    if (gate?.print_warning) reasons.push(gate.print_warning)
    const n = gate?.estimated_max_err_mm
    const single = gate?.single_sheet === true
    const nominal = single && n != null && Number.isFinite(n) && n > 0
    const estimate = !blocked && !residual && !scale?.approximate && factor === 1 && nominal ? n : null
    const over = estimate !== null && estimate > target,
      near = estimate === target
    if (gate?.suggest_multi_target) {
      const issues = (gate.reasons || []).filter((t) => !t.startsWith("单布靶估计最坏误差"))
      reasons.push(...issues)
      if (!gate.reasons?.length) reasons.push("建议改用多标靶")
    }
    const spread = !blocked && validScale ? scaleSpread(res, geometry) : null
    let reference = null,
      detail = "",
      label = "",
      scaleDelta = null
    if (res && estimate === null && !blocked && validScale) {
      if (nominal && (!scale?.approximate || spread !== null)) {
        // 原模型在名义毫米平面计算；只换算同一几何偏差的单位，不将未知打印误差当成零。
        reference = n * factor
        label = "单靶几何误差参考"
        detail = `名义单靶经验估值 ${n.toFixed(2)} mm × 比例 ${factor.toFixed(5)}。未含纸张缩放误差、镜头系统偏差或轮廓提取误差。`
        if (spread !== null && scale?.bounds && geometry?.auto?.sizeMm) {
          const [l, t, r, b] = scale.bounds,
            L = Math.max(...geometry.auto.sizeMm)
          scaleDelta =
            L * Math.max(Math.abs(210 / (r - l) / factor - 1), Math.abs(297 / (b - t) / factor - 1))
        }
      } else if (!scale?.approximate && geometry) {
        const model = PlateUncertainty.analyze(res, geometry)
        if (model && Number.isFinite(model.mm) && model.mm > 0) {
          reference = model.mm
          label = model.label
          detail = model.detail
        }
      }
    }
    if (reference === null || !Number.isFinite(reference) || reference <= 0) reference = null
    const caution = reference !== null && (reference > target || (scaleDelta ?? 0) > target)
    const level: "high" | "medium" | "unknown" | "none" =
      invalid || mismatch || residual || !complete || over || caution
        ? "high"
        : near
          ? "medium"
          : estimate === null
            ? "unknown"
            : "none"
    let short = headline(estimate),
      text = `目标 ≤ ${target.toFixed(2)} mm · `
    if (estimate !== null) {
      const diff = Math.abs(estimate - target)
      text += `单靶标定最大误差估计 ≈ ${estimate.toFixed(2)} mm · ${over ? "超出 " : "余量 "}${diff > 0 && diff < 0.01 ? "不足 0.01" : diff.toFixed(2)} mm`
      if (near) reasons.push("恰好达到用户上限")
    } else if (reference !== null) {
      short = `${label} ${reference < 0.005 ? "< 0.01" : "≈ " + reference.toFixed(2)} mm`
      text += short + "（非误差上限）"
      if (scaleDelta !== null && spread !== null)
        text += `。改用纸宽或纸高单独定标，长边最多变化 ${scaleDelta.toFixed(1)} mm；两者相差 ${spread.toFixed(1)} mm`
      if (scale?.approximate) text += "。请实测上排角标中心距后重新标定"
      else if (residual)
        text += `。残差偏高${sc?.rms_px != null && Number.isFinite(sc.rms_px) ? `（${sc.rms_px.toFixed(2)} px）` : ""}，请复拍核对`
      else text += "。请用独立实测尺寸复核"
    } else {
      short = reasons[0] || "缺少有效几何观测，请补拍"
      text += short
    }
    return {
      target,
      level,
      estimate,
      text,
      reasons,
      over,
      near,
      short,
      spread,
      reference,
      scaleDelta,
      detail,
      caution,
    }
  }
  // 独立实测只校验当前外接矩形，不参与拟合或改写目标。按 File 对象隔离，切项目不继承。
  const checks = new WeakMap<File, string[]>()
  function renderChecks(file: File | null, geometry: Drawing) {
    const host = document.getElementById("dimensionCheck")
    if (!host) return
    const span = geometry?.auto?.sizeMm
    host.hidden =
      !file ||
      !closed(geometry) ||
      !Array.isArray(span) ||
      span.length !== 2 ||
      !span.every((n) => Number.isFinite(n) && n > 0)
    if (host.hidden || !file || !span) return
    const fields = ["verifiedLong", "verifiedShort"].map(
      (id) => document.getElementById(id) as HTMLInputElement,
    )
    const output = document.getElementById("verifiedDelta")!,
      values = checks.get(file) || ["", ""]
    const dimensions = span.slice().sort((a, b) => b - a)
    const compare = () => {
      const delta: number[] = []
      let invalid = false
      fields.forEach((input, i) => {
        const empty = !input.value && !input.validity.badInput
        const bad = !empty && (!Number.isFinite(input.valueAsNumber) || input.valueAsNumber <= 0)
        input.setAttribute("aria-invalid", String(bad))
        invalid ||= bad
        if (!empty && !bad) delta.push(Math.abs(dimensions[i] - input.valueAsNumber))
      })
      checks.set(
        file,
        fields.map((input) => input.value),
      )
      const max = Math.max(...delta)
      const inconsistent = fields[0].valueAsNumber < fields[1].valueAsNumber
      output.textContent = invalid
        ? "请填写正数毫米值"
        : inconsistent
          ? "长边应不小于短边，请核对输入顺序"
          : !delta.length
            ? "输入独立测量的长边或短边，仅核对已填尺寸，不参与定标。"
            : `已核对 ${delta.length} 项 · 最大绝对偏差 ${max.toFixed(3)} mm · ${max > target ? "超过目标" : "已核对项在目标内"}，不代表全板`
      output.classList.toggle("error", invalid || inconsistent || (delta.length > 0 && max > target))
    }
    fields.forEach((input, i) => {
      input.placeholder = dimensions[i].toFixed(2)
      input.value = values[i]
      input.oninput = compare
    })
    compare()
  }
  function bind(refresh: () => void) {
    const input = document.getElementById("toleranceMm") as HTMLInputElement,
      hint = document.getElementById("toleranceHint")!
    const buttons = document.querySelectorAll<HTMLButtonElement>("[data-tolerance]")
    function sync() {
      hint.textContent = "当前目标 ≤ " + target.toFixed(2) + " mm · 不改变项目 2 mm 验收基准"
      input.setAttribute("aria-invalid", "false")
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.tolerance) === target)))
    }
    function commit() {
      const n = input.valueAsNumber
      if (!valid(n)) {
        input.setAttribute("aria-invalid", "true")
        hint.textContent = `请输入 0.01–10000 mm，最多两位小数。仍按 ${target.toFixed(2)} mm 评估。`
        return
      }
      const changed = n !== target
      set(n)
      sync()
      if (changed) refresh()
    }
    input.value = target.toFixed(2)
    sync()
    input.addEventListener("input", commit)
    input.addEventListener("change", commit)
    buttons.forEach((b) =>
      b.addEventListener("click", () => {
        input.value = b.dataset.tolerance ?? ""
        commit()
      }),
    )
  }
  return {
    assess,
    headline,
    closed,
    set,
    bind,
    renderChecks,
    get target() {
      return target
    },
  }
})(globalThis)
Object.assign(globalThis, { PlatePrecision })
