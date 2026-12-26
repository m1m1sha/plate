/* 平面正射拼图。输入为已配准的局部毫米坐标；不推测身份或尺度，也不烘焙矢量。 */
export const PlateMosaic = (function () {
  "use strict"
  interface Pose {
    cos: number
    sin: number
    tx: number
    ty: number
    scale?: number
  }
  interface Intrinsics {
    fx: number
    fy: number
    cx: number
    cy: number
  }
  interface Distortion {
    k1: number
    k2: number
    p1: number
    p2: number
  }
  type Camera = Intrinsics & Distortion
  interface ViewRow {
    file: Blob
    index: number
    group: number
    primary?: boolean
    excluded?: boolean
    H: number[][]
    imgW: number
    imgH: number
    sheets?: import("./geometry.ts").Point[][]
    dist?: Partial<Distortion>
    cam?: Intrinsics
  }
  interface Registration {
    ok?: boolean
    reason?: string
    transforms?: Record<number, Pose>
  }
  interface Options {
    maxSide?: number
    minMmPerPx?: number
    maskSheets?: boolean
    retainPaperMask?: boolean
    signal?: AbortSignal
  }
  type View = ReturnType<typeof footprint>
  type Grid = ReturnType<typeof layout>
  const identity = { cos: 1, sin: 0, tx: 0, ty: 0 }
  const pause = () => new Promise((resolve) => setTimeout(resolve, 0))
  function check(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("拼接已取消", "AbortError")
  }
  function inverse(H: number[][]) {
    if (
      !Array.isArray(H) ||
      H.length !== 3 ||
      H.some((a) => !Array.isArray(a) || a.length !== 3 || !a.every(Number.isFinite))
    )
      throw Error("拼接缺少有效单应矩阵")
    const [[a, b, c], [d, e, f], [g, h, i]] = H
    const adj = [
      [e * i - f * h, c * h - b * i, b * f - c * e],
      [f * g - d * i, a * i - c * g, c * d - a * f],
      [d * h - e * g, b * g - a * h, a * e - b * d],
    ]
    const det = a * adj[0][0] + b * adj[1][0] + c * adj[2][0]
    if (!Number.isFinite(det) || Math.abs(det) < 1e-14) throw Error("拼接单应矩阵退化")
    return adj.map((line) => line.map((v) => v / det))
  }
  function lens(row: ViewRow): Camera | null {
    if (!row.dist) return null
    if (!row.cam) throw Error("无效的相机畸变参数")
    const { fx, fy, cx, cy } = row.cam,
      { k1 = 0, k2 = 0, p1 = 0, p2 = 0 } = row.dist
    if (![fx, fy, cx, cy, k1, k2, p1, p2].every(Number.isFinite) || fx <= 0 || fy <= 0)
      throw Error("无效的相机畸变参数")
    return { fx, fy, cx, cy, k1, k2, p1, p2 }
  }
  // 与工作台同源的 Brown–Conrady 模型。复用输出数组，避免逐像素创建临时对象。
  function distort(c: Camera, u: number, v: number, out: number[]) {
    const x = (u - c.cx) / c.fx,
      y = (v - c.cy) / c.fy,
      r = x * x + y * y,
      k = 1 + c.k1 * r + c.k2 * r * r
    out[0] = c.cx + c.fx * (x * k + 2 * c.p1 * x * y + c.p2 * (r + 2 * x * x))
    out[1] = c.cy + c.fy * (y * k + c.p1 * (r + 2 * y * y) + 2 * c.p2 * x * y)
  }
  function undistort(c: Camera | null, u: number, v: number) {
    if (!c) return [u, v]
    const xd = (u - c.cx) / c.fx,
      yd = (v - c.cy) / c.fy
    let x = xd,
      y = yd
    for (let i = 0; i < 14; i++) {
      const r = x * x + y * y,
        k = 1 + c.k1 * r + c.k2 * r * r
      const dx = 2 * c.p1 * x * y + c.p2 * (r + 2 * x * x),
        dy = c.p1 * (r + 2 * y * y) + 2 * c.p2 * x * y
      x = (xd - dx) / k
      y = (yd - dy) / k
    }
    const p = [x * c.fx + c.cx, y * c.fy + c.cy],
      back: number[] = []
    distort(c, p[0], p[1], back)
    if (!(Math.hypot(u - back[0], v - back[1]) < 0.5)) throw Error("图像边缘畸变反解不稳定，请重新标定")
    return p
  }
  function footprint(row: ViewRow, T: Pose | null) {
    const { imgW: w, imgH: h, H } = row
    if (![w, h].every((v) => Number.isInteger(v) && v > 0 && v <= 16384) || w * h > 48000000)
      throw Error("拼接原图尺寸无效或过大")
    if (!T) throw Error("拼接需要无缩放的刚性配准结果")
    const { cos: c, sin: s, tx, ty } = T
    if (
      ![c, s, tx, ty].every(Number.isFinite) ||
      Math.abs(c * c + s * s - 1) > 1e-6 ||
      (T.scale != null && T.scale !== 1)
    )
      throw Error("拼接需要无缩放的刚性配准结果")
    const cam = lens(row),
      [a, b, d] = inverse(H)
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity
    const z0 = (d[0] * w + d[1] * h) / 2 + d[2]
    function add(u: number, v: number) {
      const [x, y] = undistort(cam, u, v),
        z = d[0] * x + d[1] * y + d[2]
      if (!(z > 0 && z0 > 0 && z > z0 / 12)) throw Error("视野接近投影极点，拒绝极端外推")
      const X = (a[0] * x + a[1] * y + a[2]) / z,
        Y = (b[0] * x + b[1] * y + b[2]) / z
      const px = c * X - s * Y + tx,
        py = s * X + c * Y + ty
      minX = Math.min(minX, px)
      maxX = Math.max(maxX, px)
      minY = Math.min(minY, py)
      maxY = Math.max(maxY, py)
    }
    const steps = cam ? 64 : 1
    for (let j = 0; j <= steps; j++) {
      const t = j / steps
      add(t * w, 0)
      add(t * w, h)
      add(0, t * h)
      add(w, t * h)
    }
    // 将主图毫米坐标逆变换至本图，再投影到解码后的照片。
    const projection = H.map(([x, y, z]) => {
      const A = x * c - y * s,
        B = x * s + y * c
      return [A, B, z - A * tx - B * ty]
    })
    return { row, projection, cam, minX, minY, maxX, maxY }
  }
  function layout(views: View[], maxSide: number, minMmPerPx = 0, tiled = false) {
    if (!Number.isFinite(minMmPerPx) || minMmPerPx < 0) throw Error("无效的公共采样间距")
    const minX = Math.min(...views.map((v) => v.minX)),
      minY = Math.min(...views.map((v) => v.minY))
    const dx = Math.max(...views.map((v) => v.maxX)) - minX,
      dy = Math.max(...views.map((v) => v.maxY)) - minY
    const extent = Math.max(dx, dy)
    if (!(dx > 0 && dy > 0 && extent <= 32000)) throw Error("视野并集无效或超过 32 m，请核对配准和标定")
    if (!Number.isInteger(maxSide) || maxSide < 1 || maxSide > (tiled ? 32768 : 4096))
      throw Error("拼接最长边超出允许范围")
    // 受像素预算约束；不把小图平白放大至 2400 px。
    const native = Math.min(
      ...views.map((v) => Math.max(v.maxX - v.minX, v.maxY - v.minY) / Math.max(v.row.imgW, v.row.imgH)),
    )
    const budget = tiled ? 96000000 : 8000000
    let mmPerPx = Math.max(extent / maxSide, Math.sqrt((dx * dy) / budget), native, minMmPerPx)
    // 向上取整后仍要满足总像素预算，不允许单独裁掉一边。
    if (Math.ceil(dx / mmPerPx) * Math.ceil(dy / mmPerPx) > budget) {
      let lo = mmPerPx,
        hi = 2 * lo
      for (let i = 0; i < 32; i++) {
        const mid = (lo + hi) / 2
        if (Math.ceil(dx / mid) * Math.ceil(dy / mid) > budget) lo = mid
        else hi = mid
      }
      mmPerPx = hi
    }
    const width = Math.min(maxSide, Math.ceil(dx / mmPerPx)),
      height = Math.min(maxSide, Math.ceil(dy / mmPerPx))
    const bounds = { minX, minY, maxX: minX + width * mmPerPx, maxY: minY + height * mmPerPx }
    return { bounds, width, height, mmPerPx }
  }
  async function decode(row: ViewRow, signal?: AbortSignal) {
    check(signal)
    let bitmap: ImageBitmap | HTMLImageElement | undefined, url: string | undefined
    const scratch = document.createElement("canvas")
    try {
      if (typeof createImageBitmap === "function") bitmap = await createImageBitmap(row.file)
      else {
        url = URL.createObjectURL(row.file)
        bitmap = new Image()
        bitmap.src = url
        await bitmap.decode()
      }
      check(signal)
      if (bitmap.width !== row.imgW || bitmap.height !== row.imgH)
        throw Error("拼接照片与标定尺寸或方向不一致")
      scratch.width = row.imgW
      scratch.height = row.imgH
      const ctx = scratch.getContext("2d", { willReadFrequently: true })
      if (!ctx) throw Error("无法获取拼接原片画布")
      ctx.drawImage(bitmap, 0, 0)
      return ctx.getImageData(0, 0, row.imgW, row.imgH).data
    } finally {
      if (bitmap && "close" in bitmap) bitmap.close()
      if (url) URL.revokeObjectURL(url)
      scratch.width = scratch.height = 0
    }
  }
  // 反向逐像素采样，按距原片边缘的距离羽化；透明像素不参与覆盖和接缝统计。
  // 理想像平面上的直线经镜头模型变为曲线。每段检查中间三点，防止只检查中点漏掉反曲。
  function curvedBoundary(cam: Camera, quad: number[][]) {
    const path: number[][] = []
    function map(p: number[]) {
      const q: number[] = []
      distort(cam, p[0], p[1], q)
      const back = undistort(cam, q[0], q[1])
      if (!(Math.hypot(back[0] - p[0], back[1] - p[1]) < 0.5)) throw Error("靶纸曲边反投影不稳定")
      return q
    }
    function split(a: number[], b: number[], u: number[], v: number[], depth: number) {
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
        center = map(mid)
      const chord = (t: number) => [u[0] + (v[0] - u[0]) * t, u[1] + (v[1] - u[1]) * t]
      const fine =
        Math.hypot(v[0] - u[0], v[1] - u[1]) <= 64 &&
        [0.25, 0.5, 0.75].every((t) => {
          const p = t === 0.5 ? center : map([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
          const q = chord(t)
          return Math.hypot(p[0] - q[0], p[1] - q[1]) <= 0.125
        })
      if (fine) {
        path.push(u)
        return
      }
      if (depth >= 12) throw Error("靶纸边界无法可靠细分")
      split(a, mid, u, center, depth + 1)
      split(mid, b, center, v, depth + 1)
    }
    quad.forEach((a, i) => {
      const b = quad[(i + 1) % 4]
      split(a, b, map(a), map(b), 0)
    })
    return path
  }
  // 在单幅原片上、插值前排除纸张；不把所有视角的遮挡区域合并。
  function maskPaper(view: View, src: Uint8ClampedArray) {
    const { row, cam } = view
    if (!Array.isArray(row.sheets)) throw Error("缺少逐图靶纸范围")
    const { imgW: w, imgH: h, H } = row
    const masked = new Uint8Array(w * h)
    for (const poly of row.sheets) {
      if (poly.length !== 4) throw Error("靶纸应有四个角")
      const pts = poly.map(([x, y]) => {
        const [u, v, z] = H.map(([a, b, c]) => a * x + b * y + c)
        if (!(z > 1e-9) || !Number.isFinite(u / z) || !Number.isFinite(v / z)) throw Error("靶纸投影无效")
        return [u / z, v / z]
      })
      const turns = pts.map(([x, y], i) => {
        const [u, v] = pts[(i + 1) % 4],
          [a, b] = pts[(i + 2) % 4]
        return (u - x) * (b - y) - (v - y) * (a - x)
      })
      if (!turns.every((n) => n > 1e-8) && !turns.every((n) => n < -1e-8)) throw Error("靶纸范围退化或交叉")
      const edge = cam && (cam.k1 || cam.k2 || cam.p1 || cam.p2) ? curvedBoundary(cam, pts) : pts
      const lower = new Float64Array(h).fill(Infinity),
        upper = new Float64Array(h).fill(-Infinity)
      // 每段只更新触及的行，按像素格向外留一像素保护带。
      for (const [i, [x, y]] of edge.entries()) {
        const [u, v] = edge[(i + 1) % edge.length]
        const top = Math.max(0, Math.floor(Math.min(y, v)) - 1),
          bottom = Math.min(h, Math.ceil(Math.max(y, v)) + 1)
        for (let j = top; j < bottom; j++) {
          const t0 = y === v ? 0 : Math.max(0, Math.min(1, (j - 1 - y) / (v - y))),
            t1 = y === v ? 1 : Math.max(0, Math.min(1, (j + 2 - y) / (v - y)))
          const a = x + t0 * (u - x),
            b = x + t1 * (u - x)
          lower[j] = Math.min(lower[j], a, b)
          upper[j] = Math.max(upper[j], a, b)
        }
      }
      for (let j = 0; j < h; j++) {
        if (lower[j] > upper[j]) continue
        const left = Math.max(0, Math.floor(lower[j]) - 1),
          right = Math.min(w, Math.ceil(upper[j]) + 1)
        for (let i = left; i < right; i++) {
          const p = j * w + i
          if (src[4 * p + 3]) masked[p] = 1
          src[4 * p + 3] = 0
        }
      }
    }
    return masked
  }
  async function blend(
    view: View,
    id: number,
    grid: Grid,
    out: Uint8ClampedArray,
    weights: Float32Array,
    owner: Uint16Array,
    join: (i: number, j: number) => void,
    signal?: AbortSignal,
    source?: Uint8ClampedArray,
    coveredPaper?: Uint8Array,
    tile?: { x: number; y: number },
  ) {
    const {
        row,
        projection: [a, b, d],
        cam,
      } = view,
      { imgW: w, imgH: h } = row
    const src = source ?? (await decode(row, signal))
    const masked = coveredPaper ? maskPaper(view, src) : null
    const { bounds, width, height, mmPerPx: m } = grid,
      uv = [0, 0]
    const ox = tile?.x ?? 0,
      oy = tile?.y ?? 0
    const left = Math.max(0, Math.floor((view.minX - bounds.minX) / m) - ox)
    const right = Math.min(width, Math.ceil((view.maxX - bounds.minX) / m) - ox)
    const top = Math.max(0, Math.floor((view.minY - bounds.minY) / m) - oy)
    const bottom = Math.min(height, Math.ceil((view.maxY - bounds.minY) / m) - oy)
    const fade = Math.max(1, Math.min(w, h) * 0.12)
    const linked = new Set<number>()
    let valid = 0,
      overlap = 0,
      delta = 0,
      peak = 0
    for (let j = top; j < bottom; j++) {
      if ((j - top) % 128 === 0) {
        if (j !== top) await pause()
        check(signal)
      }
      const Y = bounds.minY + (oy + j + 0.5) * m
      const A = a[1] * Y + a[2],
        B = b[1] * Y + b[2],
        D = d[1] * Y + d[2]
      for (let i = left; i < right; i++) {
        const X = bounds.minX + (ox + i + 0.5) * m,
          z = d[0] * X + D
        if (!(z > 1e-9)) continue
        let u = (a[0] * X + A) / z,
          v = (b[0] * X + B) / z
        if (cam) {
          distort(cam, u, v, uv)
          u = uv[0]
          v = uv[1]
        }
        if (!(u >= 0 && u < w && v >= 0 && v < h)) continue
        if (coveredPaper && masked?.[Math.floor(v) * w + Math.floor(u)]) {
          coveredPaper[j * width + i] = 1
          continue
        }
        const weight = Math.min(1, Math.min(u, v, w - u, h - v) / fade + 0.001)
        // WebGL 的 texel 中心在 n+0.5，边界采用 CLAMP_TO_EDGE。
        u = Math.max(0, u - 0.5)
        v = Math.max(0, v - 0.5)
        const x = Math.floor(u),
          y = Math.floor(v),
          dx = u - x,
          dy = v - y
        const p = (y * w + x) * 4,
          q = p + (x + 1 < w ? 4 : 0),
          s = p + (y + 1 < h ? w * 4 : 0),
          t = s + q - p
        const f = (1 - dx) * (1 - dy) * src[p + 3],
          g = dx * (1 - dy) * src[q + 3],
          k = (1 - dx) * dy * src[s + 3],
          l = dx * dy * src[t + 3]
        const alpha = f + g + k + l
        if (alpha < 1) continue
        const n = j * width + i,
          o = n * 4,
          prev = weights[n],
          added = (weight * alpha) / 255
        const ratio = added / (prev + added)
        let diff = 0
        for (let ch = 0; ch < 3; ch++) {
          const value = (src[p + ch] * f + src[q + ch] * g + src[s + ch] * k + src[t + ch] * l) / alpha
          const difference = value - out[o + ch]
          diff += Math.abs(difference)
          out[o + ch] += ratio * difference
        }
        valid++
        if (prev > 0) {
          overlap++
          delta += diff / 3
          peak = Math.max(peak, diff / 3)
          // 每对照片只需一次并集，避免对重叠区的每个像素都执行路径压缩。
          const previous = owner[n]
          if (!linked.has(previous)) {
            linked.add(previous)
            join(id, previous)
          }
        } else owner[n] = id
        out[o + 3] = 255
        weights[n] = prev + added
      }
    }
    if (!valid && !tile) throw Error(`图片 #${row.index + 1} 无有效投影像素，无法拼接`)
    // 差值为当前图与先前合成底图的 RGB 平均绝对差（0–255），不是几何误差。
    return {
      source: row.index,
      validPixels: valid,
      overlapPixels: overlap,
      overlapRatio: valid ? overlap / valid : 0,
      overlapMm2: overlap * m * m,
      meanAbsDiff: overlap ? delta / overlap : null,
      maxAbsDiff: overlap ? peak : null,
    }
  }
  function planGrid(rows: ViewRow[], solution: Registration, options: Options = {}, tiled = false) {
    const { maxSide = 2400, signal } = options
    check(signal)
    if (solution?.ok === false) throw Error(solution.reason || "配准未通过，不能拼接")
    const list = rows.filter((r) => !r.excluded).sort((a, b) => Number(!!b.primary) - Number(!!a.primary))
    if (!list.length) throw Error("没有可拼接的图片")
    if (list.some((r) => r.group !== list[0].group)) throw Error("只允许同组照片拼接")
    if (list.length > 65535 || new Set(list.map((r) => r.index)).size !== list.length)
      throw Error("图片数量超限或编号重复")
    const views = list.map((row) => {
      const T = solution?.transforms?.[row.index] ?? (row.primary || list.length === 1 ? identity : null)
      return footprint(row, T)
    })
    return { views, grid: layout(views, maxSide, options.minMmPerPx, tiled) }
  }
  function outputGrid(rows: ViewRow[], solution: Registration, options: Options = {}) {
    return planGrid(rows, solution, options).grid
  }
  async function render(rows: ViewRow[], solution: Registration, options: Options = {}) {
    const { signal } = options,
      { views, grid } = planGrid(rows, solution, options),
      { width, height, bounds, mmPerPx } = grid
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) throw Error("无法获取拼接画布")
    const image = ctx.createImageData(width, height)
    const coveredPaper = options.maskSheets ? new Uint8Array(width * height) : undefined
    const weights = new Float32Array(width * height),
      owner = new Uint16Array(width * height),
      seams = []
    // 按真实覆盖建立连通分量；输入 A、C、B 时允许最后一幅 B 衔接前两幅。
    const parent = views.map((_, i) => i)
    function find(i: number) {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]]
        i = parent[i]
      }
      return i
    }
    function join(i: number, j: number) {
      if (i !== j) parent[find(i)] = find(j)
    }
    for (let i = 0; i < views.length; i++) {
      check(signal)
      seams.push(
        await blend(views[i], i, grid, image.data, weights, owner, join, signal, undefined, coveredPaper),
      )
    }
    check(signal)
    if (parent.some((_, i) => find(i) !== find(0))) throw Error("有效视野无重叠或不连通，请补拍相邻区域")
    ctx.putImageData(image, 0, 0)
    let paperCoverage
    if (coveredPaper) {
      let pixels = 0,
        missing = 0,
        transparent = 0
      for (let i = 0; i < coveredPaper.length; i++) {
        if (!image.data[i * 4 + 3]) transparent++
        if (!coveredPaper[i]) continue
        pixels++
        if (!image.data[i * 4 + 3]) missing++
      }
      paperCoverage = {
        pixels,
        missing,
        transparent,
        filled: pixels - missing,
        missingMm2: missing * mmPerPx * mmPerPx,
      }
    }
    return {
      canvas,
      bounds,
      mmPerPx,
      seams,
      paperCoverage,
      paperMask: options.retainPaperMask ? coveredPaper : undefined,
    }
  }
  // 同源、同网格的两张正射底图。只读预览不混合两份标定。
  async function compareSheet(
    file: Blob,
    imgW: number,
    imgH: number,
    matrices: number[][][],
    signal: AbortSignal,
  ) {
    if (matrices.length !== 2) throw Error("缺少对照矩阵")
    const views = matrices.map((H, index) => footprint({ file, imgW, imgH, H, index, group: 0 }, identity))
    const grid = layout(views, 1280),
      { width, height } = grid
    const pixels = await decode(views[0].row, signal),
      images: ImageData[] = []
    const weights = new Float32Array(width * height),
      owner = new Uint16Array(width * height)
    for (const view of views) {
      check(signal)
      const im = new ImageData(width, height)
      weights.fill(0)
      owner.fill(0)
      await blend(view, 0, grid, im.data, weights, owner, () => {}, signal, pixels)
      images.push(im)
    }
    check(signal)
    return { images, grid }
  }
  // 旧板面毫米 → 同一原片像素 → 新板面毫米。仅返回独立坐标，绝不沿用旧审计与尺寸缓存。
  function projectDrawing(
    drawing: import("./geometry.ts").Drawing,
    from: number[][],
    to: number[][],
    controls: import("./geometry.ts").Point[] = [],
  ) {
    type Point = import("./geometry.ts").Point
    const src = inverse(from),
      dst = inverse(to)
    function project(h: number[][], [x, y]: Point): Point {
      const row = (i: number) => h[i][0] * x + h[i][1] * y + h[i][2],
        z = row(2)
      if (!Number.isFinite(z) || z <= 1e-9) throw Error("图纸端点越过投影边界")
      const p: Point = [row(0) / z, row(1) / z]
      if (!p.every(Number.isFinite)) throw Error("图纸端点无效")
      return p
    }
    const mapped = new Map<Point, Point>()
    let maxError = 0
    function convert(p: Point): Point {
      const prior = mapped.get(p)
      if (prior) return prior
      const q = project(dst, project(from, p)),
        back = project(src, project(to, q))
      maxError = Math.max(maxError, Math.hypot(p[0] - back[0], p[1] - back[1]))
      if (maxError > 1e-5) throw Error("端点反投影不稳定")
      mapped.set(p, q)
      return q
    }
    function layer(k: "outer" | "inner") {
      const auto = (drawing.auto?.[k] ?? []).map(([a, b]): [Point, Point] => [convert(a), convert(b)])
      const manual = (drawing.segments?.[k] ?? []).map((s) => ({
        closed: !!s.closed,
        points: s.points.map(convert),
      }))
      return { auto, manual }
    }
    const outer = layer("outer"),
      inner = layer("inner")
    return {
      auto: { outer: outer.auto, inner: inner.auto },
      segments: { outer: outer.manual, inner: inner.manual },
      controls: controls.map(convert),
      maxError,
    }
  }
  // 构造独立的双向坐标状态，全部验证后才交给工作台安装。
  function projectTransaction(
    state: import("./geometry.ts").Drawing & {
      sheets: import("./geometry.ts").Point[][]
      viewCenter: import("./geometry.ts").Point
    },
    from: number[][],
    to: number[][],
    image: { width: number; height: number },
  ) {
    type Point = import("./geometry.ts").Point
    if (
      !Number.isFinite(image.width) ||
      !Number.isFinite(image.height) ||
      image.width <= 0 ||
      image.height <= 0
    )
      throw Error("原片尺寸无效")
    const count = state.sheets.reduce((n, s) => n + s.length, 0)
    const pixels: Point[] = [
      [0, 0],
      [image.width, 0],
      [image.width, image.height],
      [0, image.height],
    ]
    const frame = (h: number[][]) => {
      const inv = inverse(h)
      return pixels.map(([x, y]): Point => {
        const [u, v, z] = inv.map(([a, b, c]) => a * x + b * y + c)
        if (!(z > 1e-9) || !Number.isFinite(u / z) || !Number.isFinite(v / z))
          throw Error("原片边界越过投影极点")
        return [u / z, v / z]
      })
    }
    const before = { ...structuredClone(state), H: structuredClone(from), imageHull: frame(from) }
    const mapped = projectDrawing(state, from, to, [...state.sheets.flat(), state.viewCenter])
    let offset = 0
    const sheets = state.sheets.map((s) => mapped.controls.slice(offset, (offset += s.length)))
    const after = {
      H: structuredClone(to),
      auto: mapped.auto,
      segments: mapped.segments,
      sheets,
      viewCenter: mapped.controls[count],
      imageHull: frame(to),
    }
    return { before, after, maxError: mapped.maxError }
  }
  type TileOptions = Options & { tileSize?: number }
  function tilePlan(rows: ViewRow[], solution: Registration, options: TileOptions = {}) {
    const size = options.tileSize ?? 2048
    if (!Number.isInteger(size) || size < 128 || size > 2048) throw Error("图块边长应为 128–2048 像素")
    const { views, grid } = planGrid(rows, solution, { ...options, maxSide: options.maxSide ?? 32768 }, true)
    const count = Math.ceil(grid.width / size) * Math.ceil(grid.height / size)
    if (count > 512) throw Error("图块过多，请增大单块尺寸")
    return { views, grid, size, count }
  }
  function tileGrid(rows: ViewRow[], solution: Registration, options: TileOptions = {}) {
    const { grid, size, count } = tilePlan(rows, solution, options)
    return { ...grid, size, count }
  }
  // 回调仅暂存结果；全部照片通过跨块连通检查后方可对外发布。
  async function renderTiles(
    rows: ViewRow[],
    solution: Registration,
    options: TileOptions,
    emit: (tile: { x: number; y: number; canvas: HTMLCanvasElement }) => Promise<void>,
  ) {
    const { views, grid, size, count } = tilePlan(rows, solution, options),
      { width, height, bounds, mmPerPx: m } = grid,
      { signal } = options
    const parent = views.map((_, i) => i),
      hits = views.map(() => 0)
    function find(i: number) {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]]
        i = parent[i]
      }
      return i
    }
    const join = (i: number, j: number) => {
      parent[find(i)] = find(j)
    }
    let pixels = 0,
      missing = 0,
      transparent = 0
    for (let y = 0; y < height; y += size)
      for (let x = 0; x < width; x += size) {
        check(signal)
        const w = Math.min(width - x, size),
          h = Math.min(height - y, size),
          canvas = document.createElement("canvas")
        canvas.width = w
        canvas.height = h
        try {
          const ctx = canvas.getContext("2d")
          if (!ctx) throw Error("无法创建图块")
          const image = ctx.createImageData(w, h),
            weights = new Float32Array(w * h),
            owner = new Uint16Array(w * h),
            paper = options.maskSheets ? new Uint8Array(w * h) : undefined
          for (const [i, v] of views.entries()) {
            if (
              v.maxX <= bounds.minX + x * m ||
              v.minX >= bounds.minX + (x + w) * m ||
              v.maxY <= bounds.minY + y * m ||
              v.minY >= bounds.minY + (y + h) * m
            )
              continue
            check(signal)
            const stats = await blend(
              v,
              i,
              { ...grid, width: w, height: h },
              image.data,
              weights,
              owner,
              join,
              signal,
              undefined,
              paper,
              { x, y },
            )
            hits[i] += stats.validPixels
          }
          for (let i = 0; i < w * h; i++) {
            const empty = !image.data[4 * i + 3]
            if (empty) transparent++
            if (paper?.[i]) {
              pixels++
              if (empty) missing++
            }
          }
          check(signal)
          ctx.putImageData(image, 0, 0)
          await emit({ x, y, canvas })
          check(signal)
        } finally {
          canvas.width = canvas.height = 0
        }
      }
    if (hits.some((v) => !v) || parent.some((_, i) => find(i) !== find(0)))
      throw Error("图块有效覆盖为空或不连通，请补拍相邻区域")
    return {
      grid,
      count,
      paperCoverage: options.maskSheets
        ? { pixels, missing, filled: pixels - missing, transparent, missingMm2: missing * m * m }
        : undefined,
    }
  }
  // 中心和两侧须来自同一张无遮挡照片；不同照片可分别支撑线的不同段。
  async function checkInk(
    rows: ViewRow[],
    solution: Registration,
    edges: import("./geometry.ts").Segment[],
    step: number,
    signal?: AbortSignal,
    fixed?: { mask: Uint8Array; grid: Grid; donor: number },
  ) {
    if (!edges.length) return []
    if (!Number.isFinite(step) || step <= 0) throw Error("无效的提线间距")
    const { views } = planGrid(rows, solution, { signal })
    const lines = edges.map(([[x, y], [u, v]]) => {
      const d = Math.hypot(u - x, v - y)
      if (!Number.isFinite(d) || d <= 0) throw Error("无效的内线")
      return {
        x,
        y,
        dx: u - x,
        dy: v - y,
        nx: (y - v) / d,
        ny: (u - x) / d,
        support: new Uint8Array(Math.max(12, Math.min(512, Math.ceil(d / step / 2)))),
      }
    })
    for (const view of views) {
      check(signal)
      const {
          row,
          cam,
          projection: [a, b, c],
        } = view,
        src = await decode(row, signal)
      maskPaper(view, src)
      const uv = [0, 0]
      function gray(x: number, y: number) {
        if (fixed) {
          const { width, height, bounds, mmPerPx } = fixed.grid,
            col = Math.floor((x - bounds.minX) / mmPerPx),
            line = Math.floor((y - bounds.minY) / mmPerPx)
          if (
            col < 0 ||
            line < 0 ||
            col >= width ||
            line >= height ||
            !!fixed.mask[line * width + col] !== (row.index === fixed.donor)
          )
            return NaN
        }
        const z = c[0] * x + c[1] * y + c[2]
        if (!(z > 1e-9)) return NaN
        let u = (a[0] * x + a[1] * y + a[2]) / z,
          v = (b[0] * x + b[1] * y + b[2]) / z
        if (cam) {
          distort(cam, u, v, uv)
          ;[u, v] = uv
        }
        if (!(u >= 0 && v >= 0 && u < row.imgW && v < row.imgH)) return NaN
        const i = (Math.floor(v) * row.imgW + Math.floor(u)) * 4
        return src[i + 3] >= 250 ? (src[i] + 2 * src[i + 1] + src[i + 2]) / 4 : NaN
      }
      for (const [k, l] of lines.entries()) {
        if (k % 64 === 0) {
          await pause()
          check(signal)
        }
        for (let j = 0; j < l.support.length; j++) {
          if (l.support[j]) continue
          const t = (j + 0.5) / l.support.length,
            x = l.x + t * l.dx,
            y = l.y + t * l.dy
          const at = (d: number) => gray(x + d * l.nx * step, y + d * l.ny * step)
          const mid = Math.min(at(-0.5), at(0), at(0.5))
          for (const r of [2, 4, 7])
            if (Math.min(at(-r), at(r)) - mid >= 24) {
              l.support[j] = 1
              break
            }
        }
      }
    }
    return lines.map(({ support }) => {
      let hits = 0,
        gap = 0,
        longest = 0
      for (const v of support) {
        hits += v
        gap = v ? 0 : gap + 1
        longest = Math.max(longest, gap)
      }
      return hits >= support.length * 0.7 && longest <= Math.max(3, support.length * 0.12)
    })
  }
  // 坐标版本指纹：标称投影、原片尺寸与逐纸核对输入共同决定，重开时用于确认同一套坐标。
  function coordId(base: number[][], input: unknown): string {
    let h = 0x811c9dc5
    const text = JSON.stringify([base, input])
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return h.toString(16).padStart(8, "0") + (text.length >>> 0).toString(16).padStart(8, "0")
  }
  return Object.freeze({
    render,
    compareSheet,
    projectDrawing,
    outputGrid,
    tileGrid,
    renderTiles,
    checkInk,
    projectTransaction,
    coordId,
  })
})()
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateMosaic })
