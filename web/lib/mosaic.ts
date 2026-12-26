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
  function layout(views: View[], maxSide: number, minMmPerPx = 0) {
    if (!Number.isFinite(minMmPerPx) || minMmPerPx < 0) throw Error("无效的公共采样间距")
    const minX = Math.min(...views.map((v) => v.minX)),
      minY = Math.min(...views.map((v) => v.minY))
    const dx = Math.max(...views.map((v) => v.maxX)) - minX,
      dy = Math.max(...views.map((v) => v.maxY)) - minY
    const extent = Math.max(dx, dy)
    if (!(dx > 0 && dy > 0 && extent <= 32000)) throw Error("视野并集无效或超过 32 m，请核对配准和标定")
    if (!Number.isInteger(maxSide) || maxSide < 1 || maxSide > 4096) throw Error("拼接最长边须为 1–4096 像素")
    // 受像素预算约束；不把小图平白放大至 2400 px。
    const native = Math.min(
      ...views.map((v) => Math.max(v.maxX - v.minX, v.maxY - v.minY) / Math.max(v.row.imgW, v.row.imgH)),
    )
    const mmPerPx = Math.max(extent / maxSide, Math.sqrt((dx * dy) / 8000000), native, minMmPerPx)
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
  async function blend(
    view: View,
    id: number,
    grid: Grid,
    out: Uint8ClampedArray,
    weights: Float32Array,
    owner: Uint16Array,
    join: (i: number, j: number) => void,
    signal?: AbortSignal,
  ) {
    const {
        row,
        projection: [a, b, d],
        cam,
      } = view,
      { imgW: w, imgH: h } = row
    const src = await decode(row, signal)
    const { bounds, width, height, mmPerPx: m } = grid,
      uv = [0, 0]
    const left = Math.max(0, Math.floor((view.minX - bounds.minX) / m))
    const right = Math.min(width, Math.ceil((view.maxX - bounds.minX) / m))
    const top = Math.max(0, Math.floor((view.minY - bounds.minY) / m))
    const bottom = Math.min(height, Math.ceil((view.maxY - bounds.minY) / m))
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
      const Y = bounds.minY + (j + 0.5) * m
      const A = a[1] * Y + a[2],
        B = b[1] * Y + b[2],
        D = d[1] * Y + d[2]
      for (let i = left; i < right; i++) {
        const X = bounds.minX + (i + 0.5) * m,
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
    if (!valid) throw Error(`图片 #${row.index + 1} 无有效投影像素，无法拼接`)
    // 差值为当前图与先前合成底图的 RGB 平均绝对差（0–255），不是几何误差。
    return {
      source: row.index,
      validPixels: valid,
      overlapPixels: overlap,
      overlapRatio: overlap / valid,
      overlapMm2: overlap * m * m,
      meanAbsDiff: overlap ? delta / overlap : null,
      maxAbsDiff: overlap ? peak : null,
    }
  }
  async function render(rows: ViewRow[], solution: Registration, options: Options = {}) {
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
    const grid = layout(views, maxSide, options.minMmPerPx),
      { width, height, bounds, mmPerPx } = grid
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) throw Error("无法获取拼接画布")
    const image = ctx.createImageData(width, height)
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
      seams.push(await blend(views[i], i, grid, image.data, weights, owner, join, signal))
    }
    check(signal)
    if (parent.some((_, i) => find(i) !== find(0))) throw Error("有效视野无重叠或不连通，请补拍相邻区域")
    ctx.putImageData(image, 0, 0)
    return { canvas, bounds, mmPerPx, seams }
  }
  return Object.freeze({ render })
})()
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateMosaic })
