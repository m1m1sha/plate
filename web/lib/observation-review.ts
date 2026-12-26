import { outerModel } from "./outer-model.ts"
import type { RowState } from "./outline.ts"
import type { Drawing } from "./geometry.ts"
const hashes = new WeakMap<File, Promise<string | null>>(),
  known = new WeakMap<File, string>()
export function knownDigest(file: File) {
  return known.get(file)
}
export function digestPhoto(file: File) {
  let task = hashes.get(file)
  if (task) return task
  task = (async () => {
    if (!globalThis.crypto?.subtle || file.size > 80 * 1024 * 1024) return null
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer())
    const value = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
    known.set(file, value)
    return value
  })().catch(() => null)
  hashes.set(file, task)
  return task
}
type Snapshot = Drawing & { auto?: { audit?: RowState } }
type Photo = {
  file: File
  index: number
  excluded: boolean
  state: string
  H?: unknown
  res?: { ok?: boolean } | null
  snapshot?: Snapshot
}
export function observations(rows: Photo[]) {
  const first = new Map<string, number>(),
    duplicates = new Map<number, number>()
  let unknown = 0,
    total = 0
  for (const row of rows) {
    if (
      row.excluded ||
      !row.H ||
      !row.res?.ok ||
      !row.snapshot ||
      ["pending", "failed", "running", "cancelled"].includes(row.state)
    )
      continue
    total++
    const id = known.get(row.file)
    if (!id) {
      unknown++
      continue
    }
    const prior = first.get(id)
    if (prior === undefined) first.set(id, row.index)
    else duplicates.set(row.index, prior)
  }
  const text = `已定标 ${total} 张 · 已确认不同原片 ${first.size} 张 · 重复 ${duplicates.size} 张${unknown ? ` · 未比对 ${unknown} 张` : ""}`
  return { text, duplicates, unknown, total, unique: first.size }
}
export function reviewEvidence(group: Photo[], limit: number, summaryOnly = false) {
  const { text, duplicates, unknown } = observations(group)
  const notes = [text]
  if (duplicates.size)
    notes.push(
      `重复原片：${Array.from(duplicates, ([i, j]) => `#${i + 1} 与 #${j + 1}`).join("、")}。请排除重复项或另补拍；重复导入不增加测量证据，组内核对统计只计首份。`,
    )
  if (unknown) notes.push("部分原片未能按内容比对，不能确认是否重复。")
  if (group.length > 1)
    notes.push("不同文件不一定是不同视角。接缝只反映图间一致性，共同打印比例偏差不会被多拍消除。")
  if (summaryOnly) return notes
  let count = 0,
    over = 0,
    peak = 0,
    fit = 0,
    stale = 0
  for (const row of group) {
    const s = row.snapshot,
      a = s?.auto?.audit
    if (
      duplicates.has(row.index) ||
      !a ||
      !s ||
      row.excluded ||
      !row.H ||
      !row.res?.ok ||
      ["pending", "failed", "running", "cancelled"].includes(row.state)
    )
      continue
    const m = outerModel(s)
    if (!m.edges.length) {
      for (const edge of s.auto?.inner ?? []) m.append(edge, 0)
      for (const path of s.segments?.inner ?? []) {
        const p = path.points
        for (let i = 1; i < p.length; i++) m.append([p[i - 1], p[i]], 0)
        if (path.closed && p.length > 2) m.append([p.at(-1)!, p[0]], 0)
      }
    }
    const key = JSON.stringify(m.sorted.length === 1 && m.complete ? m.points : [m.pairs, m.points])
    if (a.key !== key) {
      stale++
      continue
    }
    for (const c of a.checks) {
      if (c.use === "fit" || a.locked?.includes(`${Math.min(c.a, c.b)}:${Math.max(c.a, c.b)}`)) {
        fit++
        continue
      }
      const p = m.points[c.a],
        q = m.points[c.b]
      if (!p || !q || c.use !== "check" || !(c.mm > 0 && Number.isFinite(c.mm))) continue
      const d = Math.abs(Math.hypot(p[0] - q[0], p[1] - q[1]) - c.mm)
      peak = Math.max(peak, d)
      if (d > limit) over++
      count++
    }
  }
  notes.push(
    `源图记录：校准 ${fit} 项（不计入核对） · ` +
      (count
        ? `独立核对 ${count} 项，最大绝对偏差 ${peak.toFixed(3)} mm，超过 ${limit} mm 的有 ${over} 项。`
        : "无独立核对项。") +
      (stale ? ` ${stale} 张核对记录已失效。` : "") +
      "源图记录不代表成图验收，请用未参与校准的实测尺寸复核最终图纸。",
  )
  return notes
}
