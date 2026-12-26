import type { Point, Segment, Path } from "./geometry.ts"
export type XY = Point
export type Edge = Segment
export type Paper = "A3" | "A4"
export type Line = Path
export type Camera = { fx: number; fy: number; cx: number; cy: number }
export type Distortion = { k1?: number; k2?: number; p1?: number; p2?: number }
export type Drawing = {
  auto?: { outer?: Edge[]; inner?: Edge[]; sizeMm?: XY | null }
  segments?: { outer?: Line[]; inner?: Line[] }
  H?: number[][] | null
  cam?: Camera | null
  dist?: Distortion | null
}
export type Scale = {
  factorY?: number
  mode: string
  factor: number
  note: string
  approximate?: boolean
  classification?: "ambiguous" | "multi" | "nominal" | "legacy-a4" | "reduced" | "enlarged"
  bounds?: number[] | null
  observed?: number[] | null
}
export type Solution = {
  sheets: {
    is_reference: boolean
    translation_mm: XY
    rotation_rad: number
    markers_used: number[]
    cyclic_shift?: number
    rotation_ambiguous?: boolean
  }[]
  plane_to_image?: number[][]
  paper_format?: Paper
  excluded_markers?: number[]
  rms_px: number
}
export type Observation = {
  correction?: XY
  cameraFit?: { rms: number }
  cameraProfile?: import("./camera.ts").CameraProfile
  ok?: boolean
  layout_error?: string | null
  multitarget_error?: string | null
  selfcal_error?: string | null
  paper?: { format?: Paper; ambiguous?: boolean }
  physicalPaperFormat?: Paper
  printScale?: Scale
  mismatch_assessment?: { block_mm_output?: boolean }
  markers?: { id: number; corners_px: XY[] }[]
  multitarget?: Solution | null
  selfcal?: {
    solution?: Solution
    camera?: Camera
    coefficients?: Distortion
    model?: string
    residual_warning?: boolean
    mismatch_suspected?: boolean
    rms_px?: number
    noise_floor_px?: number
  } | null
  accuracy?: {
    single_sheet: boolean
    estimated_max_err_mm?: number | null
    print_warning?: string
    suggest_multi_target?: boolean
    reasons?: string[]
  }
}
export type Sensitivity = { mm: number; label: string; detail: string }
/* 多靶平面点位的一阶敏感性，非最大误差、区间或验收结论。
 * 观测顺序同 plate-core::{paper,multitarget,distortion}。只有接受的角标参与。
 * 线性化投影 = Brown(H(P))，参数为平面小射影增量(8)、非参考纸位姿
 * (各3)和已拟合畸变项。联合求解，避免将未知的各纸间距当成已知基线。 */
export const PlateUncertainty = (function () {
  "use strict"
  const point = (p: unknown): p is XY => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
  const centers = {
    A4: [
      [180, 266],
      [30, 266],
      [30, 31],
      [180, 31],
    ],
    A3: [
      [247, 360],
      [50, 360],
      [50, 60],
      [247, 60],
    ],
  }
  const offsets = [
    [-19, -19],
    [19, -19],
    [19, 19],
    [-19, 19],
  ]

  // 列缩放后对 JᵀJ 做 Cholesky。拒绝秩亏，不以阻尼掩盖不可辨识的方向。
  function variance(rows: number[][]) {
    const n = rows[0].length,
      L = Array.from({ length: n }, () => new Float64Array(n))
    for (const r of rows) for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) L[i][j] += r[i] * r[j]
    const scale = L.map((r, i) => Math.sqrt(r[i]))
    if (!scale.every((x) => Number.isFinite(x) && x > 0)) return null
    for (let i = 0; i < n; i++)
      for (let j = 0; j <= i; j++) {
        let v = L[i][j] / (scale[i] * scale[j])
        for (let k = 0; k < j; k++) v -= L[i][k] * L[j][k]
        if (i === j && !(v > 1e-10)) return null
        L[i][j] = i === j ? Math.sqrt(v) : v / L[j][j]
      }
    const t = new Float64Array(n)
    return (gradient: Float64Array) => {
      let sum = 0
      for (let i = 0; i < n; i++) {
        let v = gradient[i] / scale[i]
        for (let j = 0; j < i; j++) v -= L[i][j] * t[j]
        t[i] = v / L[i][i]
        sum += t[i] * t[i]
      }
      return sum // gᵀ(JᵀJ)⁻¹g，按单位像素方差
    }
  }

  // 返回原图像素、局部 mm→px 导数、畸变系数导数。
  function project(H: number[][], X: number, Y: number, cam?: Camera | null, d?: Distortion | null) {
    const [a, b, h] = H,
      z = h[0] * X + h[1] * Y + h[2]
    if (!(z / h[2] > 1e-6)) return null
    const u = (a[0] * X + a[1] * Y + a[2]) / z,
      v = (b[0] * X + b[1] * Y + b[2]) / z
    const ux = (a[0] - h[0] * u) / z,
      uy = (a[1] - h[1] * u) / z
    const vx = (b[0] - h[0] * v) / z,
      vy = (b[1] - h[1] * v) / z
    if (!d) return { px: [u, v], D: [ux, uy, vx, vy], K: [[], []] }
    if (!cam) return null
    const { fx, fy, cx, cy } = cam,
      { k1 = 0, k2 = 0, p1 = 0, p2 = 0 } = d
    const x = (u - cx) / fx,
      y = (v - cy) / fy,
      r = x * x + y * y,
      s = 1 + k1 * r + k2 * r * r,
      t = 2 * k1 + 4 * k2 * r
    const xx = s + t * x * x + 2 * p1 * y + 6 * p2 * x,
      yy = s + t * y * y + 6 * p1 * y + 2 * p2 * x
    const xy = t * x * y + 2 * p1 * x + 2 * p2 * y
    if (!(xx > 0 && xx * yy - xy * xy > 1e-6)) return null
    const px = [
      cx + fx * (s * x + 2 * p1 * x * y + p2 * (r + 2 * x * x)),
      cy + fy * (s * y + 2 * p2 * x * y + p1 * (r + 2 * y * y)),
    ]
    const D = [
      xx * ux + ((xy * fx) / fy) * vx,
      xx * uy + ((xy * fx) / fy) * vy,
      yy * vx + ((xy * fy) / fx) * ux,
      yy * vy + ((xy * fy) / fx) * uy,
    ]
    // FullBrown 按求解器约定共用 p1=p2。
    const K = [
      [fx * x * r, fx * x * r * r, fx * (2 * x * y + r + 2 * x * x)],
      [fy * y * r, fy * y * r * r, fy * (2 * x * y + r + 2 * y * y)],
    ]
    return { px, D, K }
  }

  function analyze(res: Observation, g: Drawing): Sensitivity | null {
    if (!res || res.ok === false || res.layout_error || res.multitarget_error || !g) return null
    const sc = res.selfcal,
      sol = sc?.solution ?? res.multitarget,
      sheets = sol?.sheets
    const fmt = sol?.paper_format ?? res.paper?.format,
      k = res.printScale?.factor ?? 1
    if (
      !sol ||
      !fmt ||
      !Array.isArray(sheets) ||
      !sheets.length ||
      sheets.length > 5 ||
      !centers[fmt] ||
      !(Number.isFinite(k) && k > 0)
    )
      return null
    if (
      sheets.filter((s) => s?.is_reference).length !== 1 ||
      !sheets.every((s) => point(s?.translation_mm) && Number.isFinite(s.rotation_rad))
    )
      return null
    const matrix = g.H ?? sol.plane_to_image
    if (!Array.isArray(matrix) || !matrix.every(Array.isArray)) return null
    const H = g.H ?? matrix.map(([a, b, c]) => [a / k, b / k, c])
    if (
      !Array.isArray(H) ||
      H.length !== 3 ||
      !H.every((r) => Array.isArray(r) && r.length === 3 && r.every(Number.isFinite)) ||
      !H[2][2]
    )
      return null
    const cam = g.cam ?? sc?.camera,
      d = g.dist ?? sc?.coefficients
    if (
      d &&
      (!cam || ![cam?.fx, cam?.fy, cam?.cx, cam?.cy].every(Number.isFinite) || cam.fx <= 0 || cam.fy <= 0)
    )
      return null
    const lens = d ? ({ K1Only: 1, RadialK1K2: 2, FullBrown: 3 }[sc?.model ?? ""] ?? 0) : 0
    const base = 8 + 3 * (sheets.length - 1),
      n = base + lens
    if (
      !Array.isArray(sol.excluded_markers ?? []) ||
      !Array.isArray(res.markers ?? []) ||
      res.markers?.some((m) => !m)
    )
      return null
    const excluded = new Set(sol.excluded_markers || []),
      used = new Set<number>(),
      J: number[][] = []
    const detections = new Map((res.markers || []).map((m) => [m.id, m.corners_px]))
    let slot = 8,
      ss = 0,
      count = 0
    for (const s of sheets) {
      const [tx, ty] = s.translation_mm,
        c = Math.cos(s.rotation_rad),
        sn = Math.sin(s.rotation_rad)
      const shift = s.cyclic_shift ?? 0,
        before = J.length
      if (!Array.isArray(s.markers_used) || !Number.isInteger(shift) || shift < 0 || shift > 3) return null
      for (const id of s.markers_used) {
        if (excluded.has(id)) continue
        if (!Number.isInteger(id) || id < 0 || id > 19 || used.has(id)) return null
        used.add(id)
        const obs = detections.get(id),
          [cx, cy] = centers[fmt][id % 4]
        for (let i = 0; i < 4; i++) {
          const x = cx + offsets[i][0],
            y = cy + offsets[i][1]
          const dx = k * (c * x - sn * y),
            dy = k * (sn * x + c * y),
            X = k * tx + dx,
            Y = k * ty + dy
          const q = project(H, X, Y, cam, d)
          if (!q) return null
          if (detections.size) {
            const uv = obs?.[(i + shift) % 4]
            if (!point(uv)) return null
            ss += (q.px[0] - uv[0]) ** 2 + (q.px[1] - uv[1]) ** 2
            count++
          }
          for (let j = 0; j < 2; j++) {
            const a = q.D[2 * j],
              b = q.D[2 * j + 1],
              w = a * X + b * Y
            const row = [a * X, a * Y, a, b * X, b * Y, b, -w * X, -w * Y]
            while (row.length < base) row.push(0)
            if (!s.is_reference) {
              row[slot] = -a * dy + b * dx
              row[slot + 1] = a
              row[slot + 2] = b
            }
            J.push(row.concat(q.K[j].slice(0, lens)))
          }
        }
      }
      if (J.length === before) return null
      if (!s.is_reference) slot += 3
    }
    const dof = J.length - n
    if (dof <= 0 || !Number.isFinite(sol.rms_px) || sol.rms_px < 0) return null
    const quad = variance(J)
    if (!quad) return null
    // Rust rms_px 是二维欧氏残差 RMS，按有效自由度转为单坐标噪声代理。
    const noise = Math.max(
      0.1,
      Math.sqrt((count ? ss : (sol.rms_px ** 2 * J.length) / 2) / dof),
      (sc?.noise_floor_px ?? 0) / Math.SQRT2,
    )
    let peak = 0,
      seen = 0,
      minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity
    const gx = new Float64Array(n),
      gy = new Float64Array(n)
    const sample = ([x, y]: XY) => {
      const p = project(H, x, y, cam, d)
      if (!p) return false
      const [a, b, c, f] = p.D,
        det = a * f - b * c
      if (!(Math.abs(det) > 1e-10)) return false
      // 投影增量与畸变导数每次重写；其余纸位姿项始终为零。
      gx.set([x, y, 1, 0, 0, 0, -x * x, -x * y])
      gy.set([0, 0, 0, x, y, 1, -x * y, -y * y])
      for (let i = 0; i < lens; i++) {
        gx[base + i] = (f * p.K[0][i] - b * p.K[1][i]) / det
        gy[base + i] = (a * p.K[1][i] - c * p.K[0][i]) / det
      }
      const calib = (quad(gx) + quad(gy)) * noise ** 2
      const pick = (0.5 ** 2 * (a * a + b * b + c * c + f * f)) / (det * det)
      peak = Math.max(peak, Math.sqrt(calib + pick))
      seen++
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
      return Number.isFinite(peak)
    }
    function edge(e: Edge) {
      if (!Array.isArray(e) || e.length !== 2 || !e.every(point) || seen >= 30000) return false
      const [[x, y], [u, v]] = e
      return sample([x, y]) && sample([(x + u) / 2, (y + v) / 2]) && sample([u, v])
    }
    for (const layer of ["outer", "inner"] as const) {
      if (!Array.isArray(g.auto?.[layer] ?? []) || !Array.isArray(g.segments?.[layer] ?? [])) return null
      for (const e of g.auto?.[layer] || []) if (!edge(e)) return null
      for (const s of g.segments?.[layer] || []) {
        const pts = s?.points
        if (!Array.isArray(pts) || !pts.every(point)) return null
        for (let i = 1; i < pts.length; i++) if (!edge([pts[i - 1], pts[i]])) return null
        if (s.closed && pts.length > 2 && !edge([pts[pts.length - 1], pts[0]])) return null
      }
    }
    if (!seen || !Number.isFinite(peak) || peak <= 0) return null
    const uncertain =
      res.printScale?.approximate ||
      res.paper?.ambiguous ||
      sc?.mismatch_suspected ||
      res.mismatch_assessment?.block_mm_output ||
      sheets.some((s) => s.rotation_ambiguous)
    const span = Math.hypot(maxX - minX, maxY - minY)
    const label = (sheets.length > 1 ? "多靶" : "单靶") + "点位敏感性（参考）"
    const detail = [
      `${fmt} × ${sheets.length}，${J.length / 2} 个角点；以参考纸为原点，取线端与中点二维 RMS 中的最大值，非最大误差或验收结论。`,
      `按独立同方差、局部线性模型，角点每轴噪声代理 ${noise.toFixed(3)} px（最低 0.1 px），假设取线每轴 0.5 px；固定内参，${lens ? "联估 " + lens + " 项畸变" : "不估计畸变"}。`,
      `按纸张比例 ×${k.toFixed(4)}；若统一缩放偏差 0.1%，图形包围框对角线另差约 ${(span * 0.001).toFixed(2)} mm。未计打印偏差、翘曲、滚动快门、模型偏差和误提线。`,
      uncertain ? "存在尺度、方向或模型风险，仅作条件敏感性分析，请先复测。" : "",
    ].join("")
    return { mm: peak, label, detail }
  }
  return Object.freeze({ analyze })
})()
Object.assign(globalThis, { PlateUncertainty })
