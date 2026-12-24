import type { Point, Segment } from "./geometry.ts"
import { fail, type View, type Rigid } from "./registration-core.ts"
type GraphRow = View & { index: number; excluded?: boolean; primary?: boolean; group?: number }
type Pose = Rigid & { angle: number }
export type Link = { a: number; b: number; pairs: Segment[]; method: "features" | "manual" }
type Prepared = {
  link: Link
  i: number
  j: number
  ca: Point
  cb: Point
  angle: number
  mag: number
  n: number
}
const point = (p: unknown): p is Point =>
  Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v) && Math.abs(v) <= 1e7)
const id = (i: number) => Number.isSafeInteger(i) && i >= 0
const dot = (a: Float64Array, b: Float64Array) => {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}
function pose(angle: number, tx: number, ty: number): Pose {
  return { angle, cos: Math.cos(angle), sin: Math.sin(angle), tx, ty }
}
function move(t: Pose, [x, y]: Point): Point {
  return [t.cos * x - t.sin * y + t.tx, t.sin * x + t.cos * y + t.ty]
}
function center(pairs: Segment[], k: number): Point {
  let x = 0,
    y = 0
  for (const pair of pairs) {
    x += pair[k][0]
    y += pair[k][1]
  }
  return [x / pairs.length, y / pairs.length]
}
// 每条边以两侧质心和去中心化的点积、叉积压缩。保留所有观测，失败时不删点重试。
function prepare(link: Link, indices: Map<number, number>): Prepared | ReturnType<typeof fail> {
  if (!link) return fail("缺少连接")
  const { a, b, pairs, method } = link
  if (!indices.has(a) || !indices.has(b) || a === b) return fail("连接引用了无效、已排除或相同的照片")
  if (method !== "features" && method !== "manual") return fail("未知的对应点来源")
  const min = method === "features" ? 3 : 2
  if (!Array.isArray(pairs) || pairs.length < min || pairs.length > 10000)
    return fail(`每条 ${method} 连接需 ${min} 至 10000 对点`)
  const seen = [new Set(), new Set()]
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || !point(pair[0]) || !point(pair[1]))
      return fail("对应点必须是有限的毫米坐标")
    for (let k = 0; k < 2; k++) {
      const key = pair[k].join(",")
      if (seen[k].has(key)) return fail("对应点重复或不是一对一")
      seen[k].add(key)
    }
  }
  const ca = center(pairs, 0),
    cb = center(pairs, 1)
  let aa = 0,
    bb = 0,
    d = 0,
    c = 0,
    axx = 0,
    axy = 0,
    bxx = 0,
    bxy = 0
  for (const [u, v] of pairs) {
    const x = u[0] - ca[0],
      y = u[1] - ca[1],
      X = v[0] - cb[0],
      Y = v[1] - cb[1]
    aa += x * x + y * y
    bb += X * X + Y * Y
    d += x * X + y * Y
    c += x * Y - y * X
    axx += x * x
    axy += x * y
    bxx += X * X
    bxy += X * Y
  }
  const mag = Math.hypot(d, c)
  if (Math.min(aa, bb) < pairs.length * 1e-6 || mag < 1e-8 * Math.sqrt(aa * bb))
    return fail("对应点退化，无法确定刚性旋转")
  if (
    method === "features" &&
    (axx * (aa - axx) - axy * axy < 1e-7 * aa * aa || bxx * (bb - bxx) - bxy * bxy < 1e-7 * bb * bb)
  )
    return fail("自动特征几乎共线，需补充横向分布的特征点")
  return {
    link,
    i: indices.get(a)!,
    j: indices.get(b)!,
    ca,
    cb,
    angle: Math.atan2(c, d),
    mag,
    n: pairs.length,
  }
}
function propagate(t: Pose, ca: Point, cb: Point, angle: number) {
  const p = move(t, ca),
    other = pose(t.angle + angle, 0, 0),
    q = move(other, cb)
  other.tx = p[0] - q[0]
  other.ty = p[1] - q[1]
  return other
}
// 目标等价于 Σ ||T_i a - T_j b||²，略掉与位姿无关的常数。
function energy(edges: Prepared[], poses: Pose[]) {
  let total = 0
  for (const e of edges) {
    const a = poses[e.i],
      b = poses[e.j],
      p = move(a, e.ca),
      q = move(b, e.cb)
    total +=
      e.n * ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) +
      4 * e.mag * Math.sin((a.angle - b.angle - e.angle) / 2) ** 2
  }
  return total
}
// Gauss-Newton 正规方程。主图为节点 0，直接移除对应自由度。
function step(edges: Prepared[], poses: Pose[]) {
  const dim = 3 * poses.length,
    r = new Float64Array(dim),
    diag = new Float64Array(dim)
  const blocks = edges.map((e) => {
    const a = poses[e.i],
      b = poses[e.j],
      p = move(a, e.ca),
      q = move(b, e.cb)
    const i = e.i * 3,
      j = e.j * 3,
      n = e.n,
      m = e.mag
    const ax = a.ty - p[1],
      ay = p[0] - a.tx,
      bx = b.ty - q[1],
      by = q[0] - b.tx
    const dx = n * (q[0] - p[0]),
      dy = n * (q[1] - p[1]),
      dr = -m * Math.sin(a.angle - b.angle - e.angle)
    r[i] += dx
    r[i + 1] += dy
    r[i + 2] += ax * dx + ay * dy + dr
    r[j] -= dx
    r[j + 1] -= dy
    r[j + 2] -= bx * dx + by * dy + dr
    diag[i] += n
    diag[i + 1] += n
    diag[i + 2] += n * (ax * ax + ay * ay) + m
    diag[j] += n
    diag[j + 1] += n
    diag[j + 2] += n * (bx * bx + by * by) + m
    return { i, j, n, m, ax, ay, bx, by }
  })
  r.fill(0, 0, 3)
  // 按边施加稀疏矩阵，避免稠密矩阵的平方存储。
  const x = new Float64Array(dim),
    v = new Float64Array(dim),
    w = new Float64Array(dim)
  let rz = 0
  for (let k = 3; k < dim; k++) {
    v[k] = r[k] / diag[k]
    rz += r[k] * v[k]
  }
  const tol = Math.max(1e-24, rz * 1e-20)
  for (let it = 0; it < dim * 2 && rz > tol; it++) {
    w.fill(0)
    for (const { i, j, n, m, ax, ay, bx, by } of blocks) {
      const dx = n * (v[i] - v[j] + ax * v[i + 2] - bx * v[j + 2])
      const dy = n * (v[i + 1] - v[j + 1] + ay * v[i + 2] - by * v[j + 2])
      const dr = m * (v[i + 2] - v[j + 2])
      w[i] += dx
      w[i + 1] += dy
      w[i + 2] += ax * dx + ay * dy + dr
      w[j] -= dx
      w[j + 1] -= dy
      w[j + 2] -= bx * dx + by * dy + dr
    }
    const den = dot(v, w)
    if (!(den > 0)) return null
    const alpha = rz / den
    let next = 0
    for (let k = 3; k < dim; k++) {
      x[k] += alpha * v[k]
      r[k] -= alpha * w[k]
      next += (r[k] * r[k]) / diag[k]
    }
    for (let k = 3; k < dim; k++) v[k] = r[k] / diag[k] + (next / rz) * v[k]
    rz = next
  }
  return Number.isFinite(rz) ? x : null
}
function solve(rows: GraphRow[], links: Link[], options: { tolerance?: number } = {}) {
  const tolerance = options?.tolerance === undefined ? 2 : options.tolerance
  if (!Number.isFinite(tolerance) || tolerance <= 0) return fail("允许误差须为有限正数")
  const limitMm = Math.min(1, tolerance),
    epsilon = 1e-9
  if (!Array.isArray(rows) || rows.length > 500 || rows.some((r) => !id(r?.index)))
    return fail("照片索引不合法或数量超过 500")
  const active = rows.filter((r) => !r.excluded),
    primary = active.filter((r) => r.primary)
  if (active.length < 2 || primary.length !== 1) return fail("至少需要两张照片和唯一主图")
  if (active.some((r) => r.group !== primary[0].group)) return fail("不能跨样板组配准")
  if (
    active.some(
      (r) =>
        r.res?.ok === false ||
        r.res?.layout_error ||
        r.res?.multitarget_error ||
        r.res?.selfcal?.mismatch_suspected ||
        r.res?.mismatch_assessment?.block_mm_output,
    )
  )
    return fail("照片定标失败或几何失配")
  const ordered = [primary[0], ...active.filter((r) => !r.primary).sort((a, b) => a.index - b.index)]
  const indices = new Map(ordered.map((r, i) => [r.index, i]))
  if (indices.size !== active.length) return fail("照片编号重复")
  if (!Array.isArray(links) || !links.length || links.length > 5000) return fail("缺少配准连接或超过 5000 条")
  const adj: Prepared[][] = ordered.map(() => []),
    edges: Prepared[] = [],
    warnings: string[] = []
  let count = 0
  for (const link of links) {
    const e = prepare(link, indices)
    if ("ok" in e) return e
    if ((count += e.n) > 250000) return fail("对应点总数过多")
    if (e.n === 2) warnings.push(`#${link.a + 1} 与 #${link.b + 1} 只有两对点，建议增加独立检核点`)
    adj[e.i].push(e)
    adj[e.j].push(e)
    edges.push(e)
  }
  const poses = [pose(0, 0, 0)],
    queue = [0]
  for (const i of queue)
    for (const e of adj[i]) {
      const j = i === e.i ? e.j : e.i
      if (poses[j]) continue
      poses[j] =
        i === e.i ? propagate(poses[i], e.ca, e.cb, -e.angle) : propagate(poses[i], e.cb, e.ca, e.angle)
      queue.push(j)
    }
  if (queue.length !== ordered.length) return fail("配准图不连通，请补拍或添加跨区域对应点")
  if (edges.length === ordered.length - 1)
    warnings.push("无冗余闭环，长链可能累积漂移，请独立复核全长和对角线")
  if (active.some((r) => r.res?.printScale?.approximate)) warnings.push("纸张比例未经实测，配准仅供预览")
  let cost = energy(edges, poses)
  for (let it = 0; it < 24 && cost > 1e-18; it++) {
    const delta = step(edges, poses)
    if (!delta) return fail("配准求解退化")
    let accepted = false
    for (let f = 1; f >= 1 / 128; f /= 2) {
      const trial = poses.map((p, k) =>
        k === 0
          ? p
          : pose(p.angle + f * delta[3 * k + 2], p.tx + f * delta[3 * k], p.ty + f * delta[3 * k + 1]),
      )
      const next = energy(edges, trial)
      if (next < cost) {
        accepted = cost - next > 1e-14 * Math.max(1, cost)
        cost = next
        for (let i = 1; i < poses.length; i++) poses[i] = trial[i]
        break
      }
    }
    if (!accepted) break
  }
  const seams = []
  let maxMm = 0
  for (const e of edges) {
    const { a: source, b: other, method, pairs } = e.link
    let worst = 0,
      sum = 0
    for (const [a, b] of pairs) {
      const p = move(poses[e.i], a),
        q = move(poses[e.j], b)
      const d = Math.hypot(p[0] - q[0], p[1] - q[1])
      if (!Number.isFinite(d)) return fail("配准坐标无效")
      worst = Math.max(worst, d)
      sum += d * d
    }
    maxMm = Math.max(maxMm, worst)
    seams.push({ source, other, maxMm: worst, rmsMm: Math.sqrt(sum / e.n), count: e.n, method })
  }
  if (maxMm > limitMm + epsilon) {
    const e = seams.find((s) => s.maxMm === maxMm)!
    return fail(
      `#${e.source + 1} 与 #${e.other + 1} 接缝最大偏差 ${maxMm.toFixed(3)} mm 超过 ${limitMm} mm，请复核对应点`,
    )
  }
  const transforms: Record<number, Rigid> = {}
  poses.forEach(({ cos, sin, tx, ty }, i) => {
    transforms[ordered[i].index] = { cos, sin, tx, ty }
  })
  return {
    ok: true as const,
    reason: "配准图通过相对接缝检查，非绝对精度结论",
    transforms,
    seams,
    warnings,
    limitMm,
    maxMm,
  }
}
export const PlateGraph = Object.freeze({ solve })
;(function (root: typeof globalThis) {
  Object.assign(root, { PlateGraph })
})(globalThis)
