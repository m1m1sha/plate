import type { Point, Segment, Path } from "./geometry.ts"
import {
  EPS,
  fail,
  point,
  edge,
  readSheets,
  fit,
  distance,
  cross,
  contour,
  type Rigid,
  type View,
} from "./registration-core.ts"
type Layers = { outer?: Path[]; inner?: Path[] }
type Auto = { outer?: Segment[]; inner?: Segment[]; modified?: boolean }
export type FusionRow = View & {
  index: number
  primary?: boolean
  excluded?: boolean
  group: number
  H?: number[][]
  snapshot?: { auto?: Auto; segments?: Layers }
}
type ReplaceEdge = { edge: number; source: number; sourceEdge: number }
type Controls = { pairs: Segment[]; method: "anchors" | "fixed" }
type Fail = ReturnType<typeof fail>
type Options = {
  tolerance?: number
  anchors?: Record<number, Segment[]>
  replacements?: ReplaceEdge[]
  graph?: { ok: boolean; transforms?: Record<number, Rigid> }
}
type Seam = {
  source: number
  method: string
  maxMm: number
  rmsMm: number
  count: number
  matchedOuter: number
  matchedInner: number
}
type Support = { line: Segment; record: (d: number) => void }
type Track = Point[]
type NodeGroup = { corner?: Point; points: Track; result?: Point }

const identity = { cos: 1, sin: 0, tx: 0, ty: 0 }
const apply = (t: Rigid, [x, y]: Point): Point => [t.cos * x - t.sin * y + t.tx, t.sin * x + t.cos * y + t.ty]
const sides = (ps: Point[]): Segment[] => ps.map((p, i) => [p, ps[(i + 1) % ps.length]])
const reversed = (e: Segment): Segment => [e[1], e[0]]
function manualPairs(pairs: Segment[]): Controls | Fail {
  if (
    !Array.isArray(pairs) ||
    pairs.length < 2 ||
    pairs.length > 512 ||
    !pairs.every((p) => Array.isArray(p) && p.length === 2 && p.every(point))
  )
    return fail("人工配准至少需要两对有效对应点")
  for (let i = 0; i < pairs.length; i++)
    for (let j = 0; j < i; j++)
      for (const k of [0, 1]) {
        if (distance(pairs[i][k], pairs[j][k]) < EPS) return fail("人工对应点重复")
      }
  return { pairs, method: "anchors" }
}
function fixedPairs(main: FusionRow, row: FusionRow): Controls | Fail {
  const a = readSheets(main),
    b = readSheets(row)
  if (!a.ok) return a
  if (!b.ok) return b
  if (a.format !== b.format) return fail("纸张版式不一致，请人工配准")
  const pairs: Segment[] = []
  for (const [role, ref] of a.map) {
    const obs = b.map.get(role)
    if (!obs) continue
    if (ref.ids.filter((id) => obs.ids.includes(id)).length < 2) return fail("共享有效角标不足")
    ref.q.forEach((p, i) => pairs.push([obs.q[i], p]))
  }
  if (!pairs.length) return fail("无共同固定标靶，请提供人工对应点")
  return { pairs, method: "fixed" }
}
// 同一主图特征的每对观测均检查，不让两个方向相反的偏差在平均后消失。
function observe(track: Track, p: Point, record: (d: number) => void) {
  for (const previous of track) record(distance(p, previous))
  track.push(p)
}
function robust(track: Track, limit: number, locked: boolean): Point {
  if (locked || track.length === 1) return [...track[0]]
  let q = track[0]
  // 对二维点的 Huber 损失做迭代重加权最小二乘，不信任未校准的质量分数。
  for (let i = 0; i < 32; i++) {
    let x = 0,
      y = 0,
      total = 0
    for (const p of track) {
      const w = Math.min(1, (limit * 0.25) / Math.max(EPS, distance(p, q)))
      x += w * p[0]
      y += w * p[1]
      total += w
    }
    const next: Point = [x / total, y / total]
    if (distance(q, next) < EPS) return next
    q = next
  }
  return q
}
function box(poly: Point[]) {
  let best = Infinity,
    size = null
  for (const [a, b] of sides(poly)) {
    const L = distance(a, b),
      c = (b[0] - a[0]) / L,
      s = (b[1] - a[1]) / L
    const x = poly.map(([u, v]) => c * u + s * v),
      y = poly.map(([u, v]) => c * v - s * u)
    const w = Math.max(...x) - Math.min(...x),
      h = Math.max(...y) - Math.min(...y)
    if (w * h < best) {
      best = w * h
      size = [Math.max(w, h), Math.min(w, h)]
    }
  }
  return size
}
function correspond(ref: Point[], points: Point[], limit: number) {
  const n = ref.length
  let match = null
  for (const dir of [1, -1])
    for (let start = 0; start < n; start++) {
      const order = (i: number) => (start + dir * i + n) % n
      if (ref.every((p, i) => distance(p, points[order(i)]) <= limit + EPS)) {
        if (match) return null
        match = ref.map((_, i) => points[order(i)])
      }
    }
  return match
}
function overlap([a, b]: Segment, e: Segment) {
  const L = distance(a, b),
    u = (b[0] - a[0]) / L,
    v = (b[1] - a[1]) / L
  const t = e.map(([x, y]) => (x - a[0]) * u + (y - a[1]) * v)
  const lo = Math.max(0, Math.min(...t)),
    hi = Math.min(L, Math.max(...t))
  if (hi - lo < 0.15 * Math.min(L, distance(...e))) return null
  const err = Math.max(...e.map((p) => Math.abs(cross(a, b, p)) / L))
  return { err, line: t[1] < t[0] ? reversed(e) : e }
}
function meeting([a, b]: Segment, [c, d]: Segment): Point | null {
  const x = cross(c, d, a),
    y = cross(c, d, b)
  if (Math.abs(x - y) < EPS * distance(a, b) * distance(c, d)) return null
  return [a[0] + ((b[0] - a[0]) * x) / (x - y), a[1] + ((b[1] - a[1]) * x) / (x - y)]
}
// 内线与主图角点、内线与内线之间已共享的节点不得因逐线拟合而断开。
function sharedNodes(poly: Point[], original: Point[], tracks: Track[][], locked: boolean, limit: number) {
  const groups = new Map<string, NodeGroup>(),
    key = (p: Point) => p.join(",")
  original.forEach((p, i) => groups.set(key(p), { corner: poly[i], points: [] }))
  for (const e of tracks)
    for (const t of e) {
      const id = key(t[0])
      if (!groups.has(id)) groups.set(id, { points: [] })
      groups.get(id)!.points.push(...t)
    }
  for (const g of groups.values()) {
    g.result = g.corner || robust(g.points, limit, locked)
    if (g.points.some((p) => distance(p, g.result!) > limit + EPS)) return null
    if (g.points.length > 1) {
      for (let i = 0; i < g.points.length; i++)
        for (let j = 0; j < i; j++) {
          if (distance(g.points[i], g.points[j]) > limit + EPS) return null
        }
    }
  }
  return tracks.map((pair): Segment => [
    [...groups.get(key(pair[0][0]))!.result!],
    [...groups.get(key(pair[1][0]))!.result!],
  ])
}
function geometry(row: FusionRow) {
  const snap = row.snapshot,
    auto = snap?.auto || {},
    segments = snap?.segments || {}
  const outer = auto.outer || [],
    inner = auto.inner || []
  for (const list of [outer, inner])
    if (!Array.isArray(list) || list.length > 512 || !list.every(edge))
      return fail("存在零长度、非有限或过多线段")
  const manual = segments.outer || []
  if (
    !Array.isArray(manual) ||
    !Array.isArray(segments.inner || []) ||
    manual.some((s) => !s || !Array.isArray(s.points))
  )
    return fail("手绘路径格式无效")
  const loop =
    manual.length === 1 && manual[0].closed && Array.isArray(manual[0].points)
      ? sides(manual[0].points)
      : null
  return {
    outer: outer.length ? outer : loop || [],
    inner,
    segments,
    manualOnly: !outer.length && !!loop,
    locked: !!auto.modified || !!loop,
  }
}
function solve(rows: FusionRow[], options: Options = {}) {
  const tolerance = options?.tolerance ?? 2,
    replacements = options?.replacements ?? [],
    anchors = options?.anchors ?? {}
  if (!Number.isFinite(tolerance) || tolerance <= 0) return fail("请输入正数容差")
  if (!Array.isArray(rows) || rows.some((r) => !Number.isSafeInteger(r?.index) || r.index < 0))
    return fail("照片索引无效")
  const active = rows.filter((r) => !r.excluded),
    main = active.find((r) => r.primary)
  if (active.length < 2 || !main || active.filter((r) => r.primary).length !== 1)
    return fail("同组至少两张有效照片，且必须指定唯一主图")
  if (
    !Number.isInteger(main.group) ||
    active.some((r) => r.group !== main.group) ||
    new Set(active.map((r) => r.index)).size !== active.length
  )
    return fail("样板分组或图片编号冲突")
  if (!Array.isArray(replacements) || !anchors || typeof anchors !== "object") return fail("配准选项错误")
  for (const r of active) {
    if (
      !r.snapshot ||
      r.res?.ok === false ||
      r.res?.layout_error ||
      r.res?.multitarget_error ||
      r.res?.selfcal?.mismatch_suspected ||
      r.res?.mismatch_assessment?.block_mm_output
    )
      return fail(`#${r.index + 1} 缺少有效几何或标定失配`)
  }
  const ref = geometry(main)
  if ("ok" in ref) return ref
  const original = contour(ref.outer)
  if (!original) return fail("主图需要完整闭合且不自交的外框")
  const vertices = original.map((p) => [p]),
    tracks = ref.inner.map((e) => e.map((p) => [p]))
  const transforms = { [main.index]: { ...identity } },
    seams: Seam[] = [],
    warnings: string[] = [],
    limit = Math.min(1, tolerance)
  const reject = (reason: string) => fail(reason, { seams, limitMm: limit })
  const replaced = new Map<number, ReplaceEdge & Partial<Support>>(),
    local: Support[][] = original.map(() => [])
  for (const item of replacements) {
    if (
      !item ||
      !Number.isInteger(item.edge) ||
      !ref.outer[item.edge] ||
      !Number.isInteger(item.sourceEdge) ||
      item.sourceEdge < 0 ||
      item.source === main.index ||
      !active.some((r) => r.index === item.source) ||
      replaced.has(item.edge)
    )
      return reject("替边来源或索引无效，且同一主边只能替换一次")
    if (ref.manualOnly) return reject("手绘闭合主框不能自动替边")
    replaced.set(item.edge, item)
  }
  for (const row of active) {
    if (row === main) continue
    const source = row.index,
      prefix = `补拍 #${source + 1}：`,
      data = geometry(row)
    if ("ok" in data) return reject(prefix + data.reason)
    const pairs = anchors[source]
    const pose = options.graph?.transforms?.[source]
    let t, method, controls
    if (options.graph) {
      if (
        !options.graph.ok ||
        !pose ||
        ![pose.cos, pose.sin, pose.tx, pose.ty].every(Number.isFinite) ||
        Math.abs(Math.hypot(pose.cos, pose.sin) - 1) > 1e-6
      )
        return reject(prefix + "全局位姿无效")
      t = pose
      method = "graph"
      controls = { pairs: [] }
    } else {
      controls =
        (Array.isArray(pairs) && !pairs.length) || pairs == null ? fixedPairs(main, row) : manualPairs(pairs)
      if ("ok" in controls) return reject(prefix + controls.reason)
      method = controls.method
      const result = fit(
        controls.pairs.map((p) => p[0]),
        controls.pairs.map((p) => p[1]),
      )
      if (!result || !Number.isFinite(result.sheetMaxMm)) return reject(prefix + "控制点退化")
      t = result.transform
    }
    transforms[source] = { cos: t.cos, sin: t.sin, tx: t.tx, ty: t.ty }
    const seam = { source, method, maxMm: 0, rmsMm: 0, count: 0, matchedOuter: 0, matchedInner: 0 }
    seams.push(seam)
    let sq = 0
    function record(d: number) {
      seam.maxMm = Math.max(seam.maxMm, d)
      sq += d * d
      seam.rmsMm = Math.sqrt(sq / ++seam.count)
    }
    const move = ([a, b]: Segment): Segment => [apply(t, a), apply(t, b)]
    for (const [p, q] of controls.pairs) record(distance(apply(t, p), q))
    if (seam.maxMm > limit + EPS)
      return reject(prefix + `控制点偏差 ${seam.maxMm.toFixed(3)} mm 超过 ${limit} mm`)
    if (method === "anchors" && pairs.length === 2) warnings.push(prefix + "仅两对人工点，缺少冗余检核")
    if (method === "anchors" && (main.res?.printScale?.approximate || row.res?.printScale?.approximate))
      warnings.push(prefix + "人工对齐仅供预览，纸边估算比例未实测")
    const outer = data.outer.map(move),
      inner = data.inner.map(move)
    const full = contour(outer)
    if (full) {
      if (full.length !== original.length)
        return reject(prefix + "外框拓扑不一致，请先人工核对或只保留可信的局部边")
      const match = correspond(original, full, limit)
      if (!match) return reject(prefix + "外框角点偏差超限或对应有歧义")
      match.forEach((p, i) => observe(vertices[i], p, record))
      seam.matchedOuter = match.length
    } else {
      if (
        outer.length >= 3 &&
        outer.every((e, i) => distance(e[1], outer[(i + 1) % outer.length][0]) <= 0.001)
      )
        return reject(prefix + "外框自交或退化")
      for (const e of outer) {
        const matches = ref.outer
          .map((a, i) => ({ i, hit: overlap(a, e) }))
          .filter((m) => m.hit && m.hit.err <= limit + EPS)
        if (matches.length !== 1) return reject(prefix + "局部外框偏差超限或无法唯一对应")
        const { i, hit } = matches[0]
        if (!hit) return reject(prefix + "边界不重叠")
        record(hit.err)
        seam.matchedOuter++
        const [a, b] = ref.outer[i],
          L = distance(a, b),
          [c, d] = hit.line
        // 短边不能外推为长边；只有在两个主角点均有充分延长支撑时自动参与角点拟合。
        if (
          Math.abs(cross(c, d, a)) / distance(c, d) <= limit &&
          Math.abs(cross(c, d, b)) / distance(c, d) <= limit &&
          distance(c, d) >= L * 0.5
        )
          local[i].push({ line: hit.line, record })
        else warnings.push(prefix + `主边 ${i + 1} 仅作局部核对，未自动延长`)
      }
    }
    for (const [i, item] of replaced) {
      if (item.source !== source) continue
      const e = outer[item.sourceEdge]
      if (!e) return reject(prefix + "替边索引越界")
      const hit = overlap(ref.outer[i], e)
      if (!hit || hit.err > limit + EPS) return reject(prefix + "替换线与原边不重叠或偏离超限")
      replaced.set(i, { ...item, line: hit.line, record })
    }
    const used = new Set()
    for (const e of inner) {
      const matches: { i: number; x: Point; y: Point }[] = []
      ref.inner.forEach(([a, b], i) => {
        for (const [x, y] of [e, reversed(e)])
          if (Math.max(distance(a, x), distance(b, y)) <= limit + EPS) matches.push({ i, x, y })
      })
      if (matches.length === 1) {
        const { i, x, y } = matches[0]
        if (used.has(i)) return reject(prefix + "内线重复对应")
        observe(tracks[i][0], x, record)
        observe(tracks[i][1], y, record)
        used.add(i)
      } else if (!matches.length && !full) {
        const hits = ref.inner.map((a) => overlap(a, e)).filter((h) => h && h.err <= limit + EPS)
        if (hits.length !== 1) return reject(prefix + "局部内线超限或对应有歧义")
        record(hits[0]!.err)
        warnings.push(prefix + "局部内线只作一致性核对，未延长")
      } else return reject(prefix + "内线端点超限或对应不唯一")
      seam.matchedInner++
    }
    if (inner.length < ref.inner.length) warnings.push(prefix + "内线观测不全，未观测部分沿用主图")
    if (!seam.matchedOuter && !seam.matchedInner) {
      if (method === "fixed" && controls.pairs.length < 8)
        return reject(prefix + "单纸未提供独立几何核对，请增补对应点")
      warnings.push(prefix + "仅参与底图配准，没有可融合的模板线段")
    }
    if ((!data.manualOnly && data.segments.outer?.length) || data.segments.inner?.length)
      warnings.push(prefix + "补拍手绘层未自动并入主图")
    if (seam.maxMm > limit + EPS)
      return reject(prefix + `跨图同名点冲突 ${seam.maxMm.toFixed(3)} mm，超过 ${limit} mm`)
  }
  const n = original.length
  if (!ref.locked)
    for (let i = 0; i < n; i++) {
      if (replaced.has(i)) continue
      for (const { line, record } of local[i]) {
        for (const j of [i, (i + 1) % n]) {
          const q = meeting(line, ref.outer[j === i ? (i + n - 1) % n : j])
          if (q && distance(original[j], q) <= limit + EPS) observe(vertices[j], q, record)
          else warnings.push(`主边 ${i + 1} 局部求交不稳，未采用该端点`)
        }
      }
    }
  const poly = vertices.map((track) => robust(track, limit, ref.locked))
  // 同时求交，避免两条相邻替换边的结果依赖操作顺序。
  const lines = sides(poly).map((e, i) => replaced.get(i)?.line || e)
  for (let i = 0; i < n; i++) {
    const prev = (i + n - 1) % n,
      left = replaced.get(prev),
      right = replaced.get(i)
    if (!left && !right) continue
    const q = meeting(lines[prev], lines[i])
    if (!q || !point(q)) return reject("相邻边平行或交点不稳定，不能替边")
    for (const p of vertices[i]) {
      const d = distance(q, p)
      left?.record?.(d)
      right?.record?.(d)
      if (d > limit + EPS) return reject(`替边后第 ${i + 1} 个角点偏移超限`)
    }
    poly[i] = q
  }
  if (seams.some((s) => !Number.isFinite(s.maxMm) || s.maxMm > limit + EPS))
    return reject("局部观测存在跨图冲突")
  const outer = sides(poly),
    inner = sharedNodes(poly, original, tracks, ref.locked, limit)
  if (!inner) return reject("共享交点跨图冲突")
  if (!contour(outer) || !inner.every(edge)) return reject("融合后轮廓自交或线段退化")
  const sizeMm = box(poly)
  if (!sizeMm || !sizeMm.every(Number.isFinite)) return reject("无法求解融合尺寸")
  // 主图手绘路径独立返回，不能当作其他图片的同名观测。手绘主框已提升到 auto 时避免重复输出。
  const segments = structuredClone({
    outer: ref.manualOnly ? [] : ref.segments.outer || [],
    inner: ref.segments.inner || [],
  })
  if (ref.locked) warnings.push("保留主图人工修订；只允许明确指定的替边改变相邻交点")
  const reason = "刚性对齐与同名几何复核通过，非绝对精度验收"
  return {
    ok: true as const,
    reason,
    auto: { outer, inner, sizeMm, modified: ref.locked || replaced.size > 0 },
    segments,
    transforms,
    seams,
    warnings: [...new Set(warnings)],
    limitMm: limit,
    primary: main.index,
    maxMm: Math.max(...seams.map((s) => s.maxMm)),
  }
}
// 分段照片不具备完整外框，先基于同名标记或独立点对拼合再识别。
function registerParts(rows: FusionRow[], { anchors = {}, tolerance = 2 }: Options = {}) {
  const ref = rows.find((r) => r.primary),
    limitMm = Math.min(1, tolerance)
  if (!ref || rows.length < 2 || rows.filter((r) => r.primary).length !== 1 || !(limitMm > 0))
    return fail("分段拼接需要唯一主图及有效复核线")
  const transforms = { [ref.index]: { ...identity } },
    seams = [],
    warnings = []
  for (const row of rows) {
    if (
      row.group !== ref.group ||
      !row.H ||
      row.res?.mismatch_assessment?.block_mm_output ||
      row.res?.selfcal?.mismatch_suspected
    )
      return fail("标定失配或样板组不一致")
    if (row === ref) continue
    const pairs = anchors[row.index],
      ctrl = pairs?.length ? manualPairs(pairs) : fixedPairs(ref, row)
    if ("ok" in ctrl) return ctrl
    const source = row.index
    if (ctrl.pairs.length < 3 || (ctrl.method === "fixed" && ctrl.pairs.length < 8))
      return fail(`分段 #${source + 1} 需至少三对人工点或两张共享固定纸`)
    const fitResult = fit(
      ctrl.pairs.map((p) => p[0]),
      ctrl.pairs.map((p) => p[1]),
    )
    if (!fitResult || !(fitResult.sheetMaxMm <= limitMm + EPS))
      return fail(`分段 #${source + 1} 对应点退化或接缝超过 ${limitMm} mm`)
    transforms[source] = fitResult.transform
    seams.push({ source, method: ctrl.method, maxMm: fitResult.sheetMaxMm, rmsMm: fitResult.sheetRmsMm })
  }
  warnings.push("分段模式重新提取拼接图上的外框和内线，不合并源图手绘标注；接缝误差只反映对应点一致性。")
  return { ok: true as const, transforms, seams, limitMm, warnings }
}
export const PlateFusion = Object.freeze({ solve, registerParts })
;(function (root: typeof globalThis) {
  Object.assign(root, { PlateFusion })
})(typeof window !== "undefined" ? window : globalThis)
