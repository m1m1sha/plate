// 普通四角标纸：正方像素、主点固定在图像中心、仅估计 k1/k2。
// 正向映射与 Rust 相同。H 将纸面毫米映射到未畸变像素；调用方再作正向畸变采样。
type Point = [number, number]
type Pair = [number, number, number, number]
type Matrix = number[][]
export type CameraProfile = {
  width: number
  height: number
  fx: number
  fy: number
  cx: number
  cy: number
  k1: number
  k2: number
  p1: number
  p2: number
  [key: string]: unknown
}
export type Frame = {
  width: number
  height: number
  format: "A4" | "A3"
  markers: { id: number; corners_px: Point[] }[]
  shift: number
}
const centers: Record<Frame["format"], Point[]> = {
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
const offsets: Point[] = [
  [-19, -19],
  [19, -19],
  [19, 19],
  [-19, 19],
]
const fail = (text: string): never => {
  throw Error(text)
}
function observations(f: Frame): Pair[] {
  if (
    !f ||
    ![f.width, f.height].every((n) => Number.isInteger(n) && n > 0 && n <= 65536) ||
    !["A4", "A3"].includes(f.format) ||
    !Number.isInteger(f.shift) ||
    f.shift < 0 ||
    f.shift > 3
  )
    fail("无效的相机尺寸、纸型或角序")
  if (
    !Array.isArray(f.markers) ||
    f.markers.some((m) => !m) ||
    f.markers.length !== 4 ||
    new Set(f.markers.map((m) => m?.id)).size !== 4
  )
    fail("每张照片需要同一张纸的四个完整角标")
  const role = Math.floor(f.markers[0].id / 4),
    out: Pair[] = []
  for (const { id, corners_px: corners } of f.markers) {
    if (
      !Number.isInteger(id) ||
      id < 0 ||
      id >= 20 ||
      Math.floor(id / 4) !== role ||
      !Array.isArray(corners) ||
      corners.length !== 4
    )
      fail("四个角标必须属于同一张标定纸")
    const [x, y] = centers[f.format][id % 4]
    offsets.forEach(([a, b], i) => {
      const p = corners[(i + f.shift) % 4]
      if (
        !Array.isArray(p) ||
        p.length !== 2 ||
        !p.every(Number.isFinite) ||
        p[0] < 0 ||
        p[1] < 0 ||
        p[0] >= f.width ||
        p[1] >= f.height
      )
        fail("角标缺失或超出画幅，请拍全四角")
      out.push([x + a, y + b, p[0], p[1]])
    })
  }
  return out
}
const zeros = (n: number) => Array<number>(n).fill(0)
const square = (n: number) => Array.from({ length: n }, () => zeros(n))
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0)
const unit = (a: number[]) => a.map((x) => x / Math.hypot(...a))
function solve(M: Matrix, r: number[]): number[] {
  const n = r.length,
    a = M.map((row, i) => [...row, r[i]])
  for (let k = 0; k < n; k++) {
    let p = k
    for (let j = k + 1; j < n; j++) if (Math.abs(a[j][k]) > Math.abs(a[p][k])) p = j
    if (!(Math.abs(a[p][k]) > 1e-12)) fail("标定方程退化，请增加倾角或更换拍摄位置")
    ;[a[k], a[p]] = [a[p], a[k]]
    const scale = a[k][k]
    for (let j = k; j <= n; j++) a[k][j] /= scale
    for (let i = 0; i < n; i++)
      if (i !== k) {
        const c = a[i][k]
        for (let j = k; j <= n; j++) a[i][j] -= c * a[k][j]
      }
  }
  return a.map((row) => row[n])
}
function distort(u: number, v: number, c: CameraProfile): Point {
  const x = (u - c.cx) / c.fx,
    y = (v - c.cy) / c.fy,
    r = x * x + y * y,
    g = 1 + r * (c.k1 + r * c.k2)
  return [
    c.cx + c.fx * (x * g + 2 * c.p1 * x * y + c.p2 * (r + 2 * x * x)),
    c.cy + c.fy * (y * g + c.p1 * (r + 2 * y * y) + 2 * c.p2 * x * y),
  ]
}
function undo(u: number, v: number, c: CameraProfile): Point {
  let x = u,
    y = v
  for (let i = 0; i < 45; i++) {
    const [a, b] = distort(x, y, c)
    if (Math.hypot(a - u, b - v) < 1e-6) return [x, y]
    x += u - a
    y += v - b
  }
  return fail("角标超出镜头模型有效范围，无法逆畸变")
}
function validate(c: CameraProfile, w: number, h: number) {
  if (!c || c.width !== w || c.height !== h) fail("照片分辨率或方向与相机配置不一致")
  const s = Math.max(w, h)
  if (
    ![c.fx, c.fy, c.cx, c.cy, c.k1, c.k2, c.p1, c.p2].every(Number.isFinite) ||
    c.fx < 0.35 * s ||
    c.fx > 3 * s ||
    c.fy !== c.fx ||
    Math.abs(c.cx - w / 2) > 0.51 ||
    Math.abs(c.cy - h / 2) > 0.51 ||
    c.p1 !== 0 ||
    c.p2 !== 0 ||
    Math.abs(c.k1) > 0.65 ||
    Math.abs(c.k2) > 0.55
  )
    fail("相机参数无效，仅支持中心主点、方形像素及双径向系数")
  const rMax = (w * w + h * h) / (4 * c.fx * c.fx)
  for (let i = 0; i <= 100; i++) {
    const r = (i * rMax) / 100,
      g = 1 + 3 * c.k1 * r + 5 * c.k2 * r * r
    if (g < 0.2 || g > 1.95) fail("镜头畸变外推不稳定，请增加边缘覆盖")
  }
}
// 对纸面坐标与像素都做平移、尺度归一化后拟合八自由度单应。
function fit(data: Pair[], c: CameraProfile) {
  const scale = Math.max(c.width, c.height),
    m = square(8),
    r = zeros(8)
  const x0 = data.reduce((s, p) => s + p[0], 0) / data.length,
    y0 = data.reduce((s, p) => s + p[1], 0) / data.length
  function add(a: number[], b: number) {
    for (let i = 0; i < 8; i++) {
      r[i] += a[i] * b
      for (let j = 0; j < 8; j++) m[i][j] += a[i] * a[j]
    }
  }
  for (const [X, Y, U, V] of data) {
    const [u, v] = undo(U, V, c),
      x = (X - x0) / 100,
      y = (Y - y0) / 100,
      a = (u - c.cx) / scale,
      b = (v - c.cy) / scale
    add([x, y, 1, 0, 0, 0, -x * a, -y * a], a)
    add([0, 0, 0, x, y, 1, -x * b, -y * b], b)
  }
  const z = solve(m, r),
    row = (i: number) => [z[i] / 100, z[i + 1] / 100, z[i + 2] - (x0 * z[i] + y0 * z[i + 1]) / 100]
  z.push(1)
  const q = row(6),
    a = row(0),
    b = row(3)
  const H = [a.map((v, i) => v * scale + c.cx * q[i]), b.map((v, i) => v * scale + c.cy * q[i]), q].map(
    (row) => row.map((v) => v / q[2]),
  )
  if (!(z[0] * z[4] - z[1] * z[3] > 1e-7) || !(q[2] > 0.1)) fail("纸面投影退化或镜像，请检查角标方向")
  return H
}
export function applyCamera(frame: Frame, profile: CameraProfile): { H: number[][]; rms: number } {
  const data = observations(frame)
  validate(profile, frame.width, frame.height)
  const H = fit(data, profile)
  let ss = 0,
    worst = 0
  for (const [x, y, u, v] of data) {
    const p = [x, y, 1],
      d = dot(H[2], p)
    if (!(d > 0.05)) fail("投影接近奇点")
    const [a, b] = distort(dot(H[0], p) / d, dot(H[1], p) / d, profile),
      e = Math.hypot(a - u, b - v)
    ss += e * e
    worst = Math.max(worst, e)
  }
  const rms = Math.sqrt(ss / data.length)
  if (!(rms <= 1.5 && worst <= 3)) fail("单靶重投影偏差过大，请核实打印比例、镜头和角标")
  return { H, rms }
}
type Pose = { data: Pair[]; a: number[]; b: number[]; t: number[] }
function initial(data: Pair[], c: CameraProfile): Pose {
  const H = fit(data, c)
  const col = (i: number) => [(H[0][i] - c.cx * H[2][i]) / c.fx, (H[1][i] - c.cy * H[2][i]) / c.fy, H[2][i]]
  const x = col(0),
    y = col(1),
    a = unit(x),
    b = unit(y.map((n, i) => n - dot(a, y) * a[i]))
  return { data, a, b, t: col(2).map((xi) => (2 * xi) / (Math.hypot(...x) + Math.hypot(...y))) }
}
function rotate(v: number[], d: number[]) {
  const [x, y, z] = d,
    l = Math.hypot(x, y, z)
  if (l < 1e-14) return v
  const s = Math.sin(l) / l,
    c = Math.cos(l),
    r = ((1 - c) * (x * v[0] + y * v[1] + z * v[2])) / (l * l)
  return [
    v[0] * c + r * x + s * (y * v[2] - z * v[1]),
    v[1] * c + r * y + s * (z * v[0] - x * v[2]),
    v[2] * c + r * z + s * (x * v[1] - y * v[0]),
  ]
}
function move(p: Pose, d: number[]) {
  return { ...p, a: rotate(p.a, d), b: rotate(p.b, d), t: p.t.map((v, i) => v + d[i + 3]) }
}
// 全局增量为 log f、k1、k2，局部增量为相机坐标系旋转和平移。
function adjust(c: CameraProfile, d: number[]) {
  const f = c.fx * Math.exp(d[0])
  return { ...c, fx: f, fy: f, k1: c.k1 + d[1], k2: c.k2 + d[2] }
}
function errors(p: Pose, c: CameraProfile) {
  const r: number[] = []
  for (const [x, y, u, v] of p.data) {
    const Z = p.t[2] + x * p.a[2] + y * p.b[2]
    if (!(Z > 1)) return zeros(p.data.length * 2).fill(1e8)
    const [a, b] = distort(
      c.cx + (c.fx * (p.t[0] + x * p.a[0] + y * p.b[0])) / Z,
      c.cy + (c.fy * (p.t[1] + x * p.a[1] + y * p.b[1])) / Z,
      c,
    )
    r.push(a - u, b - v)
  }
  return r
}
const energy = (p: Pose, c: CameraProfile) => {
  const r = errors(p, c)
  return dot(r, r)
}
// 逐帧消去外参，只需求解 3×3 的共享内参系统；留出帧只求自身位姿。
function linearize(poses: Pose[], c: CameraProfile, lambda: number) {
  const Q = square(3),
    rhs = zeros(3)
  const blocks = poses.map((p) => {
    const residual = errors(p, c),
      columns = Array.from({ length: 9 }, (_, j) => {
        const h = j < 6 ? 1e-6 : 1e-4,
          step = zeros(9)
        step[j] = h
        const next = j < 3 ? errors(p, adjust(c, step)) : errors(move(p, step.slice(3)), c)
        return next.map((v, i) => (v - residual[i]) / h)
      })
    const A = columns.map((a) => columns.map((b) => dot(a, b))),
      b = columns.map((v) => -dot(v, residual))
    A.forEach((row, i) => (row[i] *= 1 + lambda))
    const local = A.slice(3).map((row) => row.slice(3)),
      offset = solve(local, b.slice(3))
    const coupling = A.slice(0, 3).map((row) => solve(local, row.slice(3)))
    for (let i = 0; i < 3; i++) {
      const row = A[i].slice(3)
      rhs[i] += b[i] - dot(row, offset)
      for (let j = 0; j < 3; j++) Q[i][j] += A[i][j] - dot(row, coupling[j])
    }
    return (d: number[]) =>
      move(
        p,
        offset.map((v, i) => v - coupling[0][i] * d[0] - coupling[1][i] * d[1] - coupling[2][i] * d[2]),
      )
  })
  return { Q, rhs, blocks }
}
function refine(data: Pair[][], seed: CameraProfile, fixed = false) {
  let c = seed,
    poses = data.map((points) => initial(points, c)),
    lambda = 0.001
  const cost = (views: Pose[], cam: CameraProfile) => views.reduce((s, p) => s + energy(p, cam), 0)
  let score = cost(poses, c)
  for (let iter = 0; iter < 55; iter++) {
    const { Q, rhs, blocks } = linearize(poses, c, lambda),
      d = fixed ? zeros(3) : solve(Q, rhs)
    const next = adjust(c, d),
      views = blocks.map((fn) => fn(d)),
      value = cost(views, next)
    if (value < score) {
      const improvement = score - value
      poses = views
      c = next
      score = value
      lambda = Math.max(1e-11, lambda / 4)
      if (improvement < 1e-10 || score < 1e-12) break
    } else if ((lambda *= 10) > 1e10) break
  }
  const rms = Math.sqrt(score / (poses.length * 16)),
    worst = Math.max(...poses.map((p) => Math.sqrt(energy(p, c) / 16)))
  return { c, poses, rms, worst }
}
export function calibrateCamera(frames: Frame[]): CameraProfile {
  if (!Array.isArray(frames) || frames.length < 8 || frames.length > 60)
    fail("需要 8–60 张照片，建议用同一镜头拍摄 12–20 种姿态")
  const sets = frames.map(observations),
    { width, height, format } = frames[0],
    size = Math.max(width, height)
  if (
    frames.some(
      (f) =>
        f.width !== width ||
        f.height !== height ||
        f.format !== format ||
        Math.floor(f.markers[0].id / 4) !== Math.floor(frames[0].markers[0].id / 4),
    )
  )
    fail("必须使用同一张标定纸、同一镜头和相同分辨率方向")
  const train: Pair[][] = [],
    hold: Pair[][] = []
  for (const points of sets) {
    if (
      [...train, ...hold].some((other) =>
        other.every((q, i) => Math.hypot(points[i][2] - q[2], points[i][3] - q[3]) < 1),
      )
    )
      fail("照片几乎重复，请更换姿态")
    if ((train.length + hold.length) % 4 === 3) hold.push(points)
    else train.push(points)
  }
  const X = train.flat().map((p) => p[2] / width),
    Y = train.flat().map((p) => p[3] / height)
  if (Math.min(...X) > 0.25 || Math.max(...X) < 0.75 || Math.min(...Y) > 0.25 || Math.max(...Y) < 0.75)
    fail("画幅覆盖不足，请将纸移向左、右、上、下边缘补拍")
  const seed = {
    width,
    height,
    fx: 0.8 * size,
    fy: 0.8 * size,
    cx: width / 2,
    cy: height / 2,
    k1: 0,
    k2: 0,
    p1: 0,
    p2: 0,
  }
  const { c, poses, rms, worst } = refine(train, seed)
  validate(c, width, height)
  const normals = poses.map(({ a, b }) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ])
  const spread = (axis: number) => {
    const values = normals.map((n) => n[axis])
    return Math.max(...values) - Math.min(...values)
  }
  if (spread(0) < 0.15 || spread(1) < 0.15) fail("拍摄角度变化不足，请向左右及上下倾斜补拍")
  if (!(rms <= 0.8 && worst <= 1.2)) fail("训练残差过大，请核对纸面平整、打印比例或镜头一致性")
  const { Q } = linearize(poses, c, 0),
    relativeStd = Math.sqrt(solve(Q, [1, 0, 0])[0]) * Math.max(0.1, rms)
  if (!(relativeStd < 0.035)) fail("焦距约束不足，请增加近景及斜视照片")
  // 对角半径的畸变校正一阶标准差，固定像素半径；防止中心样本下 k2 不受约束。
  const radius = Math.hypot(width, height) / 2,
    r = (radius / c.fx) ** 2
  const gradient = [-2 * r * c.k1 - 4 * r * r * c.k2, r, r * r].map((a) => a * radius)
  const edgeStdPx = Math.sqrt(dot(gradient, solve(Q, gradient))) * Math.max(0.1, rms)
  if (!(edgeStdPx < 3)) fail("边缘畸变约束不足，请靠近画幅四角采集更多标定照片")
  const validation = refine(hold, c, true)
  if (!(validation.rms <= 1 && validation.worst <= 1.5)) fail("留出验证误差过大，请检查镜头、焦段和标定纸")
  return {
    ...c,
    edgeStdPx,
    model: "center-f-k1-k2",
    format,
    frames: frames.length,
    trainCount: train.length,
    validationCount: hold.length,
    rms,
    trainRms: rms,
    validationRms: validation.rms,
    relativeFocalStd: relativeStd,
  }
}
