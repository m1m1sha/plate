/* 标靶基准摊平 + 模板外框/内线自动提取（纯前端，无第三方依赖；几何来自核心 WASM）
 * 支持：整纸屏蔽标靶、模板主方向估计与旋正、文字/碎片过滤、跨越标靶纸断口、点击点选模板 */
import type { Peak, PeakFinder } from "./peak-types.ts"
import { beginPhase, endPhase } from "./timing.ts"
import { directionBins, peakRange, voteDirection } from "./stroke-votes.ts"
import { strokeCandidates } from "./stroke-candidates.ts"
export const PlateTemplateExtract = (function () {
  "use strict"
  type Point = [number, number]
  type Segment = [Point, Point]
  type Polygon = Point[]
  type Bounds = { minX: number; minY: number; maxX: number; maxY: number }
  type Matrix = number[][]
  type CanvasSource =
    HTMLCanvasElement | OffscreenCanvas | { width: number; height: number; rgba: Uint8ClampedArray }
  type Camera = { fx: number; fy: number; cx: number; cy: number }
  type Distortion = { k1?: number; k2?: number; p1?: number; p2?: number }
  interface Projection {
    sourceCanvas: CanvasSource
    H: Matrix
    cam?: Camera | null
    dist?: Distortion | null
  }
  interface TemplateView extends Projection {
    res?: { markers?: { corners_px: Point[] }[]; printScale?: { factor?: number; factorY?: number } }
    auto?: { outer: Segment[] }
    sheets?: Polygon[]
    imagePlaneBounds?: Bounds | null
    nominalView?: TemplateView | null
  }
  interface RasterOptions extends Projection {
    bounds: Bounds
    mmPerPx?: number
    maxSide?: number
    data?: Uint8ClampedArray | Uint8Array
  }
  interface Raster {
    w: number
    h: number
    origin: Point
    mmPerPx: number
    tint: Int16Array
    gray: Uint8Array
    valid: Uint8Array
  }
  type Masked = Raster & { skip: Uint8Array }
  interface Scan {
    axis: string
    a0: number
    a1: number
    m: number
    thickness: number
  }
  interface Candidate {
    xL: number
    xR: number
    yTop: number
    yBot: number
    area: number
    score: number
    insideCnt: number
    edgeLen: number
    segs: Segment[]
    sizeMm: Point
  }
  interface TemplateOptions {
    cleanMosaic?: boolean
    clickPlane?: Point
    orientationDeg?: number
    markerPolys?: Polygon[]
    sheetPolys?: Polygon[]
    minLenMm?: number
    sensitivity?: number
  }
  interface TemplateResult {
    outer: Segment[]
    inner: Segment[]
    sizeMm: Point | null
    quality: number
    candidates: number
    orientationDeg?: number
    bounds?: Bounds
    mmPerPx?: number
    w?: number
    h?: number
  }
  type TemplateCache = { H: Matrix; poly: Polygon; fine: Masked; result: TemplateResult; raw: Segment[] }
  function pixels(src: CanvasSource) {
    if ("rgba" in src) return src.rgba
    const ctx = src.getContext("2d", { willReadFrequently: true })
    if (!ctx) throw Error("无法读取摊平图像")
    return ctx.getImageData(0, 0, src.width, src.height).data
  }

  function boundsOf(polyList: Polygon[], padRatio?: number) {
    var xs: number[] = [],
      ys: number[] = []
    ;(polyList || []).forEach(function (poly) {
      ;(poly || []).forEach(function (p) {
        xs.push(p[0])
        ys.push(p[1])
      })
    })
    if (xs.length < 3) return null
    var minX = Math.min.apply(null, xs),
      maxX = Math.max.apply(null, xs)
    var minY = Math.min.apply(null, ys),
      maxY = Math.max.apply(null, ys)
    var pad = padRatio || 0.12
    var dx = Math.max(1, maxX - minX),
      dy = Math.max(1, maxY - minY)
    return { minX: minX - dx * pad, maxX: maxX + dx * pad, minY: minY - dy * pad, maxY: maxY + dy * pad }
  }

  // 按与 WebGL 相同的 H + 前向 Brown–Conrady 采样源图，得到毫米坐标对齐的正视灰度图
  function rectify(opts: RasterOptions): Raster {
    const timing = beginPhase()
    var src = opts.sourceCanvas,
      H = opts.H,
      cam = opts.cam,
      dist = opts.dist
    var bounds = opts.bounds,
      maxSide = opts.maxSide || 1400
    var mmPerPx = opts.mmPerPx || 0.5
    var w = Math.ceil((bounds.maxX - bounds.minX) / mmPerPx)
    var h = Math.ceil((bounds.maxY - bounds.minY) / mmPerPx)
    if (w > maxSide || h > maxSide) {
      var k = Math.max(w / maxSide, h / maxSide)
      mmPerPx *= k
      w = Math.ceil((bounds.maxX - bounds.minX) / mmPerPx)
      h = Math.ceil((bounds.maxY - bounds.minY) / mmPerPx)
    }
    w = Math.max(16, Math.min(maxSide, w))
    h = Math.max(16, Math.min(maxSide, h))
    var sdata = opts.data || pixels(src)
    var sw = src.width,
      sh = src.height
    var tint = new Int16Array(w * h)
    var valid = new Uint8Array(w * h)
    var gray = new Uint8Array(w * h)
    for (var j = 0; j < h; j++) {
      var py = bounds.minY + (j + 0.5) * mmPerPx
      for (var i = 0; i < w; i++) {
        var px = bounds.minX + (i + 0.5) * mmPerPx
        var z = H[2][0] * px + H[2][1] * py + H[2][2]
        if (z <= 1e-9) {
          gray[j * w + i] = 255
          continue
        }
        var u = (H[0][0] * px + H[0][1] * py + H[0][2]) / z
        var v = (H[1][0] * px + H[1][1] * py + H[1][2]) / z
        if (dist && cam) {
          var nx = (u - cam.cx) / cam.fx,
            ny = (v - cam.cy) / cam.fy
          var r2 = nx * nx + ny * ny
          var rad = 1 + (dist.k1 || 0) * r2 + (dist.k2 || 0) * r2 * r2
          var dx = 2 * (dist.p1 || 0) * nx * ny + (dist.p2 || 0) * (r2 + 2 * nx * nx)
          var dy = (dist.p1 || 0) * (r2 + 2 * ny * ny) + 2 * (dist.p2 || 0) * nx * ny
          u = cam.fx * (nx * rad + dx) + cam.cx
          v = cam.fy * (ny * rad + dy) + cam.cy
        }
        if (u < 0 || u >= sw - 1 || v < 0 || v >= sh - 1) {
          gray[j * w + i] = 255
          continue
        }
        valid[j * w + i] = 1
        var x0 = Math.floor(u),
          y0 = Math.floor(v),
          fx = u - x0,
          fy = v - y0
        var idx = (y0 * sw + x0) * 4
        var r =
          sdata[idx] * (1 - fx) * (1 - fy) +
          sdata[idx + 4] * fx * (1 - fy) +
          sdata[idx + sw * 4] * (1 - fx) * fy +
          sdata[idx + sw * 4 + 4] * fx * fy
        var g =
          sdata[idx + 1] * (1 - fx) * (1 - fy) +
          sdata[idx + 5] * fx * (1 - fy) +
          sdata[idx + sw * 4 + 1] * (1 - fx) * fy +
          sdata[idx + sw * 4 + 5] * fx * fy
        var b =
          sdata[idx + 2] * (1 - fx) * (1 - fy) +
          sdata[idx + 6] * fx * (1 - fy) +
          sdata[idx + sw * 4 + 2] * (1 - fx) * fy +
          sdata[idx + sw * 4 + 6] * fx * fy
        tint[j * w + i] = b - r
        gray[j * w + i] = (0.299 * r + 0.587 * g + 0.114 * b) | 0
      }
    }
    endPhase("rectify", timing)
    return { tint, valid, gray: gray, w: w, h: h, mmPerPx: mmPerPx, origin: [bounds.minX, bounds.minY] }
  }
  function integral(gray: Uint8Array, w: number, h: number) {
    var sum = new Float64Array((w + 1) * (h + 1))
    for (var y = 0; y < h; y++) {
      var row = 0
      for (var x = 0; x < w; x++) {
        row += gray[y * w + x]
        sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row
      }
    }
    return sum
  }
  function boxSum(sum: Float64Array, w: number, x0: number, y0: number, x1: number, y1: number) {
    x0 = Math.max(0, x0)
    y0 = Math.max(0, y0)
    x1 = Math.min(w, x1)
    y1 = Math.min(sum.length / (w + 1) - 1, y1)
    return sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0]
  }
  function toMm(rect: Raster, x0: number, y0: number, x1: number, y1: number): Segment {
    return [
      [rect.origin[0] + x0 * rect.mmPerPx, rect.origin[1] + y0 * rect.mmPerPx],
      [rect.origin[0] + x1 * rect.mmPerPx, rect.origin[1] + y1 * rect.mmPerPx],
    ]
  }
  function segLen(s: Segment) {
    return Math.hypot(s[1][0] - s[0][0], s[1][1] - s[0][1])
  }

  // 估计模板主方向候选（角度制，[-45,45]）：直线方向上的暗像素在法向投影形成尖锐峰值；
  // 返回多个峰 + 0° 供后续按「模板内线密度」择优，避免背景板边界抢走主方向
  function detectOrientation(mask: Uint8Array, w: number, h: number, mmPerPx: number, roi?: number[] | null) {
    var pts = []
    var stride = Math.max(1, Math.floor(Math.sqrt((w * h) / 22000)))
    var x0 = 0,
      x1 = w,
      y0 = 0,
      y1 = h
    if (roi) {
      x0 = Math.max(0, Math.floor(roi[0] - roi[2]))
      x1 = Math.min(w, Math.ceil(roi[0] + roi[2]))
      y0 = Math.max(0, Math.floor(roi[1] - roi[2]))
      y1 = Math.min(h, Math.ceil(roi[1] + roi[2]))
    }
    for (var y = y0; y < y1; y += stride) {
      for (var x = x0; x < x1; x += stride) {
        if (mask[y * w + x]) pts.push([x, y])
      }
    }
    if (pts.length < 60) return [0]
    var bin = Math.max(2, Math.round(3 / mmPerPx))
    var scores = []
    for (var deg = -45; deg <= 45; deg += 1) {
      var rad = (deg * Math.PI) / 180,
        sn = Math.sin(rad),
        cs = Math.cos(rad)
      var bins: Record<string, number> = {}
      for (var i = 0; i < pts.length; i++) {
        var v = Math.round((-pts[i][0] * sn + pts[i][1] * cs) / bin)
        bins[v] = (bins[v] || 0) + 1
      }
      let first = 0,
        second = 0,
        third = 0
      for (const key in bins) {
        const n = bins[key]
        if (n > first) {
          third = second
          second = first
          first = n
        } else if (n > second) {
          third = second
          second = n
        } else if (n > third) third = n
      }
      scores.push({ deg, score: first + second * 0.6 + third * 0.3 })
    }
    scores.sort(function (a, b) {
      return b.score - a.score
    })
    var chosen = [0]
    scores.forEach(function (s) {
      if (
        s.deg !== 0 &&
        chosen.length < 6 &&
        chosen.every(function (d) {
          return Math.abs(d - s.deg) >= 4
        })
      ) {
        chosen.push(s.deg)
      }
    })
    return chosen
  }

  // 将掩码旋正（输出 = 输入旋转 -deg），同时返回旋转后尺寸
  function rotateMask(mask: Uint8Array, w: number, h: number, deg: number) {
    if (deg === 0) return { mask, w, h, cs: 1, sn: 0 }
    var rad = (deg * Math.PI) / 180,
      cs = Math.cos(rad),
      sn = Math.sin(rad)
    var nw = Math.ceil(Math.abs(w * cs) + Math.abs(h * sn))
    var nh = Math.ceil(Math.abs(w * sn) + Math.abs(h * cs))
    var out = new Uint8Array(nw * nh)
    for (var j = 0; j < nh; j++) {
      var dy = j - nh / 2
      for (var i = 0; i < nw; i++) {
        var dx = i - nw / 2
        var ix = Math.round(cs * dx - sn * dy + w / 2)
        var iy = Math.round(sn * dx + cs * dy + h / 2)
        if (ix >= 0 && ix < w && iy >= 0 && iy < h) out[j * nw + i] = mask[iy * w + ix]
      }
    }
    return { mask: out, w: nw, h: nh, cs: cs, sn: sn }
  }
  function rotBack(pt: number[], w: number, h: number, rot: ReturnType<typeof rotateMask>): Point {
    var dx = pt[0] - rot.w / 2,
      dy = pt[1] - rot.h / 2
    return [rot.cs * dx - rot.sn * dy + w / 2, rot.sn * dx + rot.cs * dy + h / 2]
  }

  // 扫描线游程合并：可在被屏蔽的标靶区域跨越断口，并用填充率/厚度过滤文字与粗块
  function scanLines(
    mask: Uint8Array,
    excluded: Uint8Array,
    w: number,
    h: number,
    horizontal: boolean,
    minPx: number,
    smallGap: number,
    bigGap: number,
  ) {
    var out: Scan[] = [],
      runs: number[][][] = []
    var major = horizontal ? w : h,
      minor = horizontal ? h : w
    for (var m = 0; m < minor; m++) {
      var row: number[][] = []
      var start = -1,
        lastDark = -1,
        gapStart = -1
      var idxAt = function (a: number) {
        return horizontal ? m * w + a : a * w + m
      }
      for (var a = 0; a < major; a++) {
        var idx = idxAt(a)
        if (mask[idx]) {
          if (start < 0) start = a
          lastDark = a
          gapStart = -1
        } else if (start >= 0) {
          if (gapStart < 0) gapStart = a
          var gapLen = a - gapStart
          var canBridge = gapLen <= bigGap && gapLen > smallGap
          if (canBridge) {
            for (var g = gapStart; g < a; g++) {
              if (!excluded[idxAt(g)]) {
                canBridge = false
                break
              }
            }
          }
          if (gapLen > smallGap && !canBridge) {
            if (lastDark - start + 1 >= minPx) row.push([start, lastDark])
            start = -1
            gapStart = -1
          }
        }
      }
      if (start >= 0 && lastDark - start + 1 >= minPx) row.push([start, lastDark])
      var merged: number[][] = []
      row.forEach(function (r) {
        if (merged.length && r[0] - merged[merged.length - 1][1] <= smallGap * 2) {
          merged[merged.length - 1][1] = r[1]
        } else merged.push(r.slice())
      })
      runs.push(merged)
    }
    var clusters: { minA: number; maxA: number; lastM: number; sumM: number; count: number }[] = []
    for (var m2 = 0; m2 < minor; m2++) {
      var cur = runs[m2] || []
      var used = new Array(cur.length).fill(false)
      clusters.forEach(function (cl) {
        var best = -1,
          bestOv = 0
        for (var k = 0; k < cur.length; k++) {
          if (used[k]) continue
          var ov = Math.min(cur[k][1], cl.maxA) - Math.max(cur[k][0], cl.minA)
          if (ov > bestOv && ov >= Math.min(cur[k][1] - cur[k][0], cl.maxA - cl.minA) * 0.5) {
            bestOv = ov
            best = k
          }
        }
        if (best >= 0 && m2 - cl.lastM <= 3) {
          used[best] = true
          cl.minA = Math.min(cl.minA, cur[best][0])
          cl.maxA = Math.max(cl.maxA, cur[best][1])
          cl.sumM += m2
          cl.count++
          cl.lastM = m2
        }
      })
      for (var k2 = 0; k2 < cur.length; k2++) {
        if (!used[k2]) clusters.push({ minA: cur[k2][0], maxA: cur[k2][1], sumM: m2, count: 1, lastM: m2 })
      }
    }
    clusters.forEach(function (cl) {
      if (cl.count > 5) return // 过厚的粗块/文字行
      var len = cl.maxA - cl.minA + 1
      if (len < minPx) return
      var mPos = cl.sumM / cl.count
      // 填充率：真实直边沿长度方向连续，文字笔画稀疏
      var dark = 0
      for (var a2 = cl.minA; a2 <= cl.maxA; a2++) {
        var base = horizontal ? Math.round(mPos) * w + a2 : a2 * w + Math.round(mPos)
        if (mask[base] || (excluded[base] && cl.count >= 2)) dark++
      }
      if (dark / len < 0.7) return
      out.push({ axis: horizontal ? "h" : "v", a0: cl.minA, a1: cl.maxA, m: mPos, thickness: cl.count })
    })
    return out
  }

  function mergeCollinear(lines: Scan[], tol: number) {
    var sorted = lines.slice().sort(function (a, b) {
      return a.m - b.m
    })
    var out: Scan[] = []
    sorted.forEach(function (l) {
      var hit = null
      for (var i = 0; i < out.length; i++) {
        if (out[i].axis !== l.axis || Math.abs(out[i].m - l.m) > tol) continue
        var ov = Math.min(out[i].a1, l.a1) - Math.max(out[i].a0, l.a0)
        if (ov > 0.4 * Math.min(out[i].a1 - out[i].a0, l.a1 - l.a0)) {
          hit = out[i]
          break
        }
      }
      if (hit) {
        hit.a0 = Math.min(hit.a0, l.a0)
        hit.a1 = Math.max(hit.a1, l.a1)
        hit.m = (hit.m + l.m) / 2
      } else out.push(Object.assign({}, l))
    })
    return out
  }

  // 单次固定角度提取：屏蔽标靶 → 旋正 → 提线 → 选外框/内线 → 旋回毫米坐标
  function inkMask(rect: Raster, opts: TemplateOptions) {
    opts = opts || {}
    var w = rect.w,
      h = rect.h,
      gray = rect.gray,
      mmPerPx = rect.mmPerPx
    var sum = integral(gray, w, h)
    var rad = Math.max(6, Math.round(16 / (mmPerPx * 20)))
    var sens = opts.sensitivity == null ? 14 : opts.sensitivity
    var mask = new Uint8Array(w * h),
      excluded = new Uint8Array(w * h)
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = y * w + x,
          g = gray[i]
        if (g > 195) continue
        var cnt = (2 * rad + 1) * (2 * rad + 1)
        var mean = boxSum(sum, w, x - rad, y - rad, x + rad + 1, y + rad + 1) / cnt
        if (g < mean - sens) mask[i] = 1
      }
    }
    // 整张标靶纸与角标区域屏蔽（并标记为可跨越断口）
    ;(opts.markerPolys || []).concat(opts.sheetPolys || []).forEach(function (poly) {
      var xs = poly.map(function (p) {
        return (p[0] - rect.origin[0]) / mmPerPx
      })
      var ys = poly.map(function (p) {
        return (p[1] - rect.origin[1]) / mmPerPx
      })
      var pad = Math.ceil(6 / mmPerPx)
      var x0 = Math.max(0, Math.floor(Math.min.apply(null, xs)) - pad)
      var x1 = Math.min(w - 1, Math.ceil(Math.max.apply(null, xs)) + pad)
      var y0 = Math.max(0, Math.floor(Math.min.apply(null, ys)) - pad)
      var y1 = Math.min(h - 1, Math.ceil(Math.max.apply(null, ys)) + pad)
      for (var yy = y0; yy <= y1; yy++)
        for (var xx = x0; xx <= x1; xx++) {
          mask[yy * w + xx] = 0
          excluded[yy * w + xx] = 1
        }
    })
    return { mask, excluded }
  }
  function extractOnce(
    rect: Raster,
    opts: TemplateOptions,
    deg: number,
    mask: Uint8Array,
    excluded: Uint8Array,
  ): TemplateResult {
    const { w, h, mmPerPx } = rect
    var rot = rotateMask(mask, w, h, deg)
    var rotEx = rotateMask(excluded, w, h, deg)
    var rw = rot.w,
      rh = rot.h,
      rmask = rot.mask
    var clean = new Uint8Array(rw * rh)
    for (var y2 = 1; y2 < rh - 1; y2++) {
      for (var x2 = 1; x2 < rw - 1; x2++) {
        var i2 = y2 * rw + x2
        if (!rmask[i2]) continue
        var n =
          rmask[i2 - 1] +
          rmask[i2 + 1] +
          rmask[i2 - rw] +
          rmask[i2 + rw] +
          rmask[i2 - rw - 1] +
          rmask[i2 - rw + 1] +
          rmask[i2 + rw - 1] +
          rmask[i2 + rw + 1]
        if (n >= 2) clean[i2] = 1
      }
    }
    var minLenMm = opts.minLenMm || 30 // 文字笔画通常 <30 mm
    var minPx = Math.max(18, Math.round(minLenMm / mmPerPx))
    var smallGap = Math.max(2, Math.round(3 / mmPerPx))
    var bigGap = Math.round(60 / mmPerPx) // 标靶纸遮挡造成的断口可跨越
    var horiz = mergeCollinear(
      scanLines(clean, rotEx.mask, rw, rh, true, minPx, smallGap, bigGap),
      Math.max(1, 2.5 / mmPerPx),
    )
    var vert = mergeCollinear(
      scanLines(clean, rotEx.mask, rw, rh, false, minPx, smallGap, bigGap),
      Math.max(1, 2.5 / mmPerPx),
    )
    var segs = horiz.concat(vert).map(function (l) {
      var p0 = l.axis === "h" ? [l.a0, l.m] : [l.m, l.a0]
      var p1 = l.axis === "h" ? [l.a1, l.m] : [l.m, l.a1]
      var a = rotBack(p0, w, h, rot),
        b = rotBack(p1, w, h, rot)
      return {
        seg: toMm(rect, a[0], a[1], b[0], b[1]),
        line: l,
        len: segLen(toMm(rect, a[0], a[1], b[0], b[1])),
      }
    })
    segs.sort(function (a, b) {
      return b.len - a.len
    })
    var hs = segs.filter(function (s) {
      return s.line.axis === "h"
    })
    var vs = segs.filter(function (s) {
      return s.line.axis === "v"
    })
    var rects: Candidate[] = []
    var intersectTol = 12 / mmPerPx
    for (var a3 = 0; a3 < Math.min(14, hs.length); a3++) {
      for (var b3 = a3 + 1; b3 < Math.min(14, hs.length); b3++) {
        var yTop = Math.min(hs[a3].line.m, hs[b3].line.m),
          yBot = Math.max(hs[a3].line.m, hs[b3].line.m)
        if ((yBot - yTop) * mmPerPx < 30) continue
        for (var c3 = 0; c3 < Math.min(14, vs.length); c3++) {
          for (var d3 = c3 + 1; d3 < Math.min(14, vs.length); d3++) {
            var xL = Math.min(vs[c3].line.m, vs[d3].line.m),
              xR = Math.max(vs[c3].line.m, vs[d3].line.m)
            if ((xR - xL) * mmPerPx < 30) continue
            var okH = [hs[a3], hs[b3]].every(function (s) {
              return s.line.a0 <= xL + intersectTol && s.line.a1 >= xR - intersectTol
            })
            var okV = [vs[c3], vs[d3]].every(function (s) {
              return s.line.a0 <= yTop + intersectTol && s.line.a1 >= yBot - intersectTol
            })
            if (!okH || !okV) continue
            var area = Math.max(1, (xR - xL) * (yBot - yTop))
            var margin = 6 / mmPerPx
            var insideCnt = 0
            segs.forEach(function (s) {
              var p0 = [
                s.line.axis === "h" ? s.line.a0 : s.line.m,
                s.line.axis === "h" ? s.line.m : s.line.a0,
              ]
              var p1 = [
                s.line.axis === "h" ? s.line.a1 : s.line.m,
                s.line.axis === "h" ? s.line.m : s.line.a1,
              ]
              if (
                Math.min(p0[0], p1[0]) > xL + margin &&
                Math.max(p0[0], p1[0]) < xR - margin &&
                Math.min(p0[1], p1[1]) > yTop + margin &&
                Math.max(p0[1], p1[1]) < yBot - margin
              ) {
                insideCnt++
              }
            })
            var edgeLen = hs[a3].len + hs[b3].len + vs[c3].len + vs[d3].len
            var score =
              (Math.sqrt(area) * mmPerPx) /
              (1 + Math.abs(edgeLen / (2 * mmPerPx * (xR - xL + yBot - yTop)) - 1))
            var corners = [
              [xL, yTop],
              [xR, yTop],
              [xR, yBot],
              [xL, yBot],
            ].map(function (p): Point {
              var q = rotBack(p, w, h, rot)
              return [rect.origin[0] + q[0] * mmPerPx, rect.origin[1] + q[1] * mmPerPx]
            })
            if (
              (opts.sheetPolys || []).some((s) =>
                inside(
                  s.reduce((a, p) => [a[0] + p[0] / s.length, a[1] + p[1] / s.length], [0, 0]),
                  corners,
                ),
              )
            )
              continue
            rects.push({
              xL: xL,
              xR: xR,
              yTop: yTop,
              yBot: yBot,
              area: area,
              score: score,
              insideCnt: insideCnt,
              edgeLen: edgeLen,
              segs: [
                [corners[0], corners[1]],
                [corners[1], corners[2]],
                [corners[2], corners[3]],
                [corners[3], corners[0]],
              ],
              sizeMm: [(xR - xL) * mmPerPx, (yBot - yTop) * mmPerPx],
            })
          }
        }
      }
    }
    var outer = null,
      sizeMm = null
    if (opts.clickPlane && rects.length) {
      var cx = (opts.clickPlane[0] - rect.origin[0]) / mmPerPx
      var cy = (opts.clickPlane[1] - rect.origin[1]) / mmPerPx
      var cs2 = Math.cos((-deg * Math.PI) / 180),
        sn2 = Math.sin((-deg * Math.PI) / 180)
      var rx = cs2 * (cx - w / 2) - sn2 * (cy - h / 2) + rw / 2
      var ry = sn2 * (cx - w / 2) + cs2 * (cy - h / 2) + rh / 2
      var containing = rects.filter(function (r) {
        return (
          rx >= r.xL - 4 && rx <= r.xR + 4 && ry >= r.yTop - 4 && ry <= r.yBot + 4 && r.edgeLen > 4 * minLenMm
        )
      })
      if (containing.length) {
        containing.sort(function (a, b) {
          return b.score - a.score
        })
        outer = containing[0]
      } else {
        return { outer: [], inner: [], quality: 0, candidates: segs.length, sizeMm: null }
      }
      sizeMm = outer.sizeMm
    } else {
      rects.sort(function (a, b) {
        return b.score - a.score
      })
      if (rects.length) {
        outer = rects[0]
        sizeMm = outer.sizeMm
      }
    }
    var outerSegs = outer ? outer.segs : []
    var innerSegs: Segment[] = []
    if (!outer) return { outer: [], inner: [], quality: 0, candidates: segs.length, sizeMm: null }
    segs.forEach(function (s) {
      if (
        outerSegs.some(function (o) {
          var sameH = Math.abs(o[0][1] - s.seg[0][1]) < 2.5 && Math.abs(o[1][1] - s.seg[1][1]) < 2.5
          var sameV = Math.abs(o[0][0] - s.seg[0][0]) < 2.5 && Math.abs(o[1][0] - s.seg[1][0]) < 2.5
          return sameH || sameV
        })
      )
        return
      innerSegs.push(s.seg)
    })
    if (outer && outerSegs.length) {
      var ox: number[] = [],
        oy: number[] = []
      outerSegs.forEach(function (s) {
        ox.push(s[0][0], s[1][0])
        oy.push(s[0][1], s[1][1])
      })
      var minX = Math.min.apply(null, ox) - 6,
        maxX = Math.max.apply(null, ox) + 6
      var minY = Math.min.apply(null, oy) - 6,
        maxY = Math.max.apply(null, oy) + 6
      var innerMinLen = Math.max(minLenMm, 0.08 * Math.max(...outer.sizeMm))
      innerSegs = innerSegs.filter(function (s) {
        return (
          segLen(s) >= innerMinLen &&
          s.every(function (p) {
            return p[0] >= minX && p[0] <= maxX && p[1] >= minY && p[1] <= maxY
          })
        )
      })
    }
    return {
      outer: outerSegs,
      inner: innerSegs,
      sizeMm: sizeMm,
      orientationDeg: deg,
      quality: outer ? outer.score : 0,
      candidates: segs.length,
      mmPerPx: mmPerPx,
      w: w,
      h: h,
    }
  }

  // 多方向择优：在若干主方向峰上分别提取，选模板密度最高（最能代表真实模板）的结果
  function extract(rect: Raster, opts: TemplateOptions = {}): TemplateResult {
    // 旋转之前的二值化及纸张屏蔽对每个候选方向相同，只做一次。
    const { mask, excluded } = inkMask(rect, opts)
    var roi = opts.clickPlane
      ? [
          (opts.clickPlane[0] - rect.origin[0]) / rect.mmPerPx,
          (opts.clickPlane[1] - rect.origin[1]) / rect.mmPerPx,
          Math.round(700 / rect.mmPerPx),
        ]
      : null
    var degs =
      opts.orientationDeg != null
        ? [opts.orientationDeg]
        : detectOrientation(mask, rect.w, rect.h, rect.mmPerPx, roi)
    let best: TemplateResult | null = null
    for (const d of degs) {
      var r = extractOnce(rect, opts, d, mask, excluded)
      if (!best || r.quality > best.quality + 1e-6) best = r
    }
    return best ?? empty()
  }

  function markerPolysInPlane(wb: TemplateView): Polygon[] {
    var res = wb.res,
      H = wb.H,
      out: Polygon[] = []
    if (!res || !res.markers || !H) return out
    const Hi = (function () {
      var a = H[0][0],
        b = H[0][1],
        c = H[0][2],
        d = H[1][0],
        e = H[1][1],
        f = H[1][2],
        g = H[2][0],
        h = H[2][1],
        i = H[2][2]
      var A = e * i - f * h,
        B = f * g - d * i,
        C = d * h - e * g,
        det = a * A + b * B + c * C
      if (!isFinite(det) || Math.abs(det) < 1e-12) return null
      return [
        [A / det, (c * h - b * i) / det, (b * f - c * e) / det],
        [B / det, (a * i - c * g) / det, (c * d - a * f) / det],
        [C / det, (b * g - a * h) / det, (a * e - b * d) / det],
      ]
    })()
    if (!Hi) return out
    res.markers.forEach(function (m) {
      var poly = (m.corners_px || []).map(function (pt): Point {
        var u = pt[0],
          v = pt[1]
        if (wb.dist && wb.cam) {
          var cam = wb.cam,
            d = wb.dist
          var xd = (u - cam.cx) / cam.fx,
            yd = (v - cam.cy) / cam.fy
          var xu = xd,
            yu = yd
          for (var it = 0; it < 14; it++) {
            var r2 = xu * xu + yu * yu,
              rr = 1 + (d.k1 || 0) * r2 + (d.k2 || 0) * r2 * r2
            if (!isFinite(rr) || Math.abs(rr) < 1e-9) break
            var dx = 2 * (d.p1 || 0) * xu * yu + (d.p2 || 0) * (r2 + 2 * xu * xu)
            var dy = (d.p1 || 0) * (r2 + 2 * yu * yu) + 2 * (d.p2 || 0) * xu * yu
            xu = (xd - dx) / rr
            yu = (yd - dy) / rr
          }
          u = xu * cam.fx + cam.cx
          v = yu * cam.fy + cam.cy
        }
        var z = Hi[2][0] * u + Hi[2][1] * v + Hi[2][2]
        return [(Hi[0][0] * u + Hi[0][1] * v + Hi[0][2]) / z, (Hi[1][0] * u + Hi[1][1] * v + Hi[1][2]) / z]
      })
      if (poly.length === 4) out.push(poly)
    })
    return out
  }

  function footprint(wb: TemplateView) {
    if (wb.imagePlaneBounds) return wb.imagePlaneBounds
    const [[a, b, c], [d, e, f], [g, h, i]] = wb.H
    const { width: w, height: t } = wb.sourceCanvas
    const pts = [
      [0, 0],
      [w, 0],
      [w, t],
      [0, t],
    ].map(([x, y]) => {
      const z = (d * h - e * g) * x + (b * g - a * h) * y + a * e - b * d
      return [
        ((e * i - f * h) * x + (c * h - b * i) * y + b * f - c * e) / z,
        ((f * g - d * i) * x + (a * i - c * g) * y + c * d - a * f) / z,
      ]
    })
    return {
      minX: Math.min(...pts.map((p) => p[0])),
      maxX: Math.max(...pts.map((p) => p[0])),
      minY: Math.min(...pts.map((p) => p[1])),
      maxY: Math.max(...pts.map((p) => p[1])),
    }
  }
  const len = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])
  const edges = (p: Polygon): Segment[] => p.map((a, i): Segment => [a, p[(i + 1) % p.length]])
  const cross = (a: Point, b: Point, c: Point) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
  function inside([x, y]: Point, poly: Polygon) {
    let hit = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [a, b] = poly[i],
        [c, d] = poly[j]
      if (b > y !== d > y && x < ((c - a) * (y - b)) / (d - b) + a) hit = !hit
    }
    return hit
  }
  function simplify(points: Polygon, eps: number, depth = 0): Polygon {
    if (depth > 80) return points
    const a = points[0],
      b = points.at(-1)!,
      l = len(a, b)
    let best = eps,
      idx = 0
    for (let i = 1; i < points.length - 1; i++) {
      const d = l ? Math.abs(cross(a, b, points[i])) / l : len(a, points[i])
      if (d > best) {
        best = d
        idx = i
      }
    }
    if (!idx) return [a, b]
    return simplify(points.slice(0, idx + 1), eps, depth + 1)
      .slice(0, -1)
      .concat(simplify(points.slice(idx), eps, depth + 1))
  }
  function masks(r: Raster, polys: Polygon[]) {
    const { w, h, origin, mmPerPx: m } = r,
      skip = new Uint8Array(w * h)
    for (const p of polys) {
      const v = p.map((a) => a.map((x, i) => (x - origin[i]) / m) as Point)
      const xs = v.map((a) => a[0]),
        ys = v.map((a) => a[1])
      for (let y = Math.max(0, Math.floor(Math.min(...ys) - 4)); y < Math.min(h, Math.max(...ys) + 4); y++)
        for (let x = Math.max(0, Math.floor(Math.min(...xs) - 4)); x < Math.min(w, Math.max(...xs) + 4); x++)
          if (inside([x, y], v)) skip[y * w + x] = 1
    }
    return skip
  }
  // Four-connected component; follow its exterior grid edges, not its convex hull.
  function contours(r: Masked, level: number, stride = 3, cleanMosaic = false) {
    const { w, h, gray, valid, skip } = r,
      W = Math.floor(w / stride),
      H = Math.floor(h / stride)
    const map = new Uint8Array(W * H),
      q = new Int32Array(map.length),
      result = []
    for (let y = 1; y < H - 1; y++)
      for (let x = 1; x < W - 1; x++) {
        const t = (y * stride + 1) * w + x * stride + 1
        if (!valid[t] || skip[t]) continue
        const v = (gray[t] + gray[t - 1] + gray[t + 1] + gray[t - w] + gray[t + w]) / 5
        map[y * W + x] =
          level < 40
            ? +(
                r.tint[t] > level &&
                v > 62 &&
                Math.max(Math.abs(gray[t + 1] - gray[t - 1]), Math.abs(gray[t + w] - gray[t - w])) < 32
              )
            : +(v > level)
      }
    // Close small gaps from ink strokes while keeping the paper excluded.
    const orig = map.slice()
    for (let i = W * 2; i < map.length - W * 2; i++)
      if (!orig[i] && i % W > 1 && i % W < W - 2) {
        if ((orig[i - 2] && orig[i + 2]) || (orig[i - W * 2] && orig[i + W * 2])) map[i] = 1
      }
    const offsets = [1, W, -1, -W]
    for (let i = W; i < map.length - W; i++) {
      if (map[i] !== 1) continue
      let n = 1
      q[0] = i
      map[i] = 2
      for (let j = 0; j < n; j++)
        for (const d of offsets) {
          const k = q[j] + d
          if (map[k] === 1) {
            map[k] = 2
            q[n++] = k
          }
        }
      if (n > map.length * 0.012 && n < map.length * (cleanMosaic ? 0.96 : 0.56)) {
        const path: Polygon = []
        let pos = i,
          dir = 0
        const right = [0, -1, -W - 1, -W],
          left = [-W, 0, -1, -W - 1]
        do {
          path.push([(pos % W) * stride, Math.floor(pos / W) * stride])
          pos += offsets[dir]
          if (map[pos + left[dir]] === 2) dir = (dir + 3) % 4
          else if (map[pos + right[dir]] !== 2) dir = (dir + 1) % 4
        } while (pos !== i && path.length <= 4 * n)
        if (pos === i && path.length > 10) {
          path.push(path[0])
          const poly = simplify(path, Math.max(6, Math.sqrt(n) * stride * 0.055)).slice(0, -1)
          result.push({ poly, area: n * stride * stride, level })
        }
      }
      for (let j = 0; j < n; j++) map[q[j]] = 3
    }
    return result
  }
  function frame([a, b]: Segment) {
    const L = len(a, b),
      u = (b[0] - a[0]) / L,
      v = (b[1] - a[1]) / L
    return { L, u, v, at: (t: number, d = 0): Point => [a[0] + u * t - v * d, a[1] + v * t + u * d] }
  }
  function distance(p: Point, e: Segment) {
    const { L, u, v, at } = frame(e)
    return len(p, at(Math.max(0, Math.min(L, (p[0] - e[0][0]) * u + (p[1] - e[0][1]) * v))))
  }
  function intersect([a, b]: Segment, [c, d]: Segment): Point | null {
    const x = cross(c, d, a),
      y = cross(c, d, b)
    if (Math.abs(x - y) < 1e-7) return null
    return a.map((v, i) => v + (x / (x - y)) * (b[i] - v)) as Point
  }
  function cleanOutline(poly: Polygon, r: Masked) {
    let p = poly.slice()
    // Reject a protrusion only when a continuous edge runs behind it.
    for (let i = 0; i < p.length; i++) {
      const seq = p.slice(i).concat(p.slice(0, i))
      for (let j = Math.min(6, p.length - 3); j >= 2; j--) {
        const { at, L } = frame([seq[0], seq[j]])
        if (L < 25 || seq.slice(1, j).some((a) => cross(seq[0], seq[j], a) > L * 6)) continue
        let n = 0
        for (let k = 0; k < 40; k++) {
          const sample = (d: number) => {
            const [x, y] = at(((k + 0.5) * L) / 40, d)
            return r.gray[Math.round(y) * r.w + Math.round(x)]
          }
          let c = 0
          for (let d = -5; d <= 5; d++) c = Math.max(c, sample(d + 2) - sample(d - 1))
          if (c > 26) n++
        }
        if (n >= 29) {
          p = [seq[0], ...seq.slice(j)]
          i = -1
          break
        }
      }
    }
    // Join pieces of the same side across clutter if their extensions and the image agree.
    for (let i = 0; i < p.length && p.length > 4; i++) {
      const seq = p.slice(i).concat(p.slice(0, i))
      for (let j = Math.min(7, p.length - 3); j >= 3; j--) {
        const a = seq[0],
          b = seq[j],
          L = len(a, b)
        if (L < 50 || Math.abs(cross(a, b, seq[1])) > L * 9 || Math.abs(cross(a, b, seq[j - 1])) > L * 9)
          continue
        if (fitSide([a, b], r, 7).support < 0.56) continue
        const reduced = [a, ...seq.slice(j)]
        if (simple(reduced)) {
          p = reduced
          i = -1
          break
        }
      }
    }
    return p
  }
  // Fit normal offsets along a side. Consensus rejects shadows, writing and occlusions.
  function fitSide(e: Segment, r: Masked, range: number): { edge: Segment; support: number } {
    const { L, at } = frame(e),
      points = []
    const n = Math.min(400, Math.floor(L))
    for (let i = 0; i < n; i++) {
      const t = L * (0.04 + (0.92 * (i + 0.5)) / n)
      let score = 9,
        off = null
      function sample(d: number) {
        const [x, y] = at(t, d),
          k = Math.round(y) * r.w + Math.round(x)
        if (x < 1 || x >= r.w - 1 || !r.valid[k] || r.skip[k]) return NaN
        return r.gray[k] + r.tint[k] * 0.45
      }
      for (let d = -range; d <= range; d++) {
        const diff = sample(d + 1) - sample(d - 1) - Math.abs(d) * 0.8
        if (diff > score) {
          score = diff
          off = d
        }
      }
      if (off !== null) points.push([t, off])
    }
    let best: number[][] = [],
      a = 0,
      b = 0
    for (let i = 0; i < Math.min(48, points.length); i++) {
      const [x, y] = points[(i * 19) % points.length],
        [z, w] = points[(i * 31 + Math.floor(points.length / 2)) % points.length]
      if (Math.abs(z - x) < L * 0.18) continue
      const slope = (w - y) / (z - x),
        offset = y - x * slope
      const inliers = points.filter(([t, d]) => Math.abs(t * slope + offset - d) < 2)
      if (inliers.length > best.length) best = inliers
    }
    if (best.length < Math.max(6, n * 0.24)) return { edge: e, support: 0 }
    let x = 0,
      y = 0,
      xx = 0,
      xy = 0
    for (const [t, d] of best) {
      x += t
      y += d
      xx += t * t
      xy += t * d
    }
    const m = best.length
    a = (m * xy - x * y) / (m * xx - x * x)
    b = (y - a * x) / m
    return { edge: [at(0, b), at(L, a * L + b)], support: m / n }
  }
  function refine(p: Polygon, r: Masked, range: number) {
    const fits = edges(p).map((e) => fitSide(e, r, range))
    const poly = p.map((a, i) => {
      const hit = intersect(fits[(i + p.length - 1) % p.length].edge, fits[i].edge)
      return hit && len(hit, a) < range * 2.8 ? hit : a
    })
    const support = fits.reduce((s, f) => s + f.support, 0) / fits.length
    return { poly, support }
  }
  function bbox(p: Polygon) {
    const xs = p.map((a) => a[0]),
      ys = p.map((a) => a[1])
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  }
  function simple(p: Polygon) {
    const es = edges(p)
    return (
      p.length >= 3 &&
      es.every(
        ([a, b]) =>
          len(a, b) > 2 &&
          !es.some(([c, d]) => cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0),
      )
    )
  }
  // When glare has cut off a corner, intersect the two adjacent fitted sides only
  // if the missing parts have measurable gradient support in the source raster.
  function restoreCorners(p: Polygon, r: Masked) {
    if (p.length < 5) return p
    for (let i = 0; i < p.length; i++) {
      const seq = p.slice(i).concat(p.slice(0, i))
      const [a, b, c, d] = seq,
        q = intersect([a, b], [c, d])
      if (!q || len(b, c) > Math.min(r.w, r.h) * 0.18 || len(a, q) < len(a, b) || len(d, q) < len(d, c))
        continue
      if (Math.max(len(q, b), len(q, c)) > len(b, c) * 1.25 || len(q, b) < 12 || len(q, c) < 12) continue
      const before = fitSide([b, c], r, 5)
      if (before.support > 0.45) continue
      function support(e: Segment) {
        const f = frame(e)
        let hits = 0
        for (let k = 0; k < 100; k++) {
          const sample = (t: number) => {
            const [x, y] = f.at((f.L * k) / 100, t)
            return r.gray[Math.round(y) * r.w + Math.round(x)]
          }
          for (let j = -4; j <= 4; j++)
            if (Math.abs(sample(j + 1) - sample(j - 1)) > 15) {
              hits++
              break
            }
        }
        return hits
      }
      const alt = [a, q, ...seq.slice(3)]
      if (support([b, q]) > 60 && support([q, c]) > 60 && simple(alt)) return alt
    }
    return p
  }
  function select(r: Masked, seed?: Point, cleanMosaic = false) {
    const out = []
    for (const level of [2, 7, 11, 14, 85, 105, 140, 180, 205])
      for (const c of contours(r, level, 3, cleanMosaic)) {
        if (c.poly.length > 24 || c.poly.length < 3) continue
        const p = cleanOutline(c.poly, r)
        if (!simple(p) || (seed && !inside(seed, p))) continue
        const { poly, support } = refine(p, r, 14)
        if (!simple(poly) || support < 0.5 || (seed && !inside(seed, poly))) continue
        const score = (support * Math.pow(c.area / (r.w * r.h), 0.36)) / (1 + 0.07 * poly.length)
        out.push({ poly, support, score, level })
      }
    return out.sort((a, b) => b.score - a.score)
  }
  // Symmetric dark ridge response: prefer the stroke centre over either edge.
  function strokes(r: Masked, poly: Polygon, find?: PeakFinder): Segment[] {
    const { gray: g, w, h } = r,
      border = edges(poly)
    const [x0, y0, x1, y1] = bbox(poly)
    const margin = Math.max(5, Math.min(x1 - x0, y1 - y0) * 0.012)
    const { pts, map } = strokeCandidates(r, poly, margin)
    if (!pts.length || pts.length > 100000) return []
    const diag = Math.ceil(Math.hypot(w, h)),
      hist = new Uint16Array(diag * 2 + 2)
    const min = Math.max(26, Math.max(x1 - x0, y1 - y0) * 0.064)
    const peaks: Peak[] = []
    const provided = find?.(pts, diag, min)
    if (provided) peaks.push(...provided)
    else {
      const bins = directionBins(pts)
      for (let i = 0; i < 180; i++) {
        const c = Math.cos((i * Math.PI) / 180),
          s = Math.sin((i * Math.PI) / 180)
        hist.fill(0)
        voteDirection(bins, i, c, s, diag, hist)
        for (let j = 1; j < hist.length - 1; j++) {
          if (hist[j] < min * 0.48 || hist[j] < hist[j - 1] || hist[j] <= hist[j + 1]) continue
          peaks.push({ c, s, d: j - diag, n: hist[j] })
        }
      }
    }
    const found: { e: Segment; score: number }[] = []
    for (const { c, s, d } of peaks.sort((a, b) => b.n - a.n).slice(0, 1600)) {
      const point = (t: number): Point => [d * c - s * t, d * s + c * t]
      let clean = 0
      let start: number | null = null,
        end = 0,
        count = 0,
        contrast = 0
      function finish() {
        if (start === null) return
        const length = end - start + 1
        if (
          length >= min &&
          count >= length * 0.77 &&
          contrast / count > 15 &&
          clean > length * (length > min * 2.5 ? 0.53 : 0.67)
        ) {
          const e: Segment = [point(start), point(end)]
          const mid = point((start + end) / 2)
          if (border.some((b) => distance(mid, b) < margin * 2.3)) {
            start = null
            clean = count = contrast = 0
            return
          }
          if (inside(e[0], poly) && inside(e[1], poly)) found.push({ e, score: count + contrast / 180 })
        }
        start = null
        clean = count = contrast = 0
      }
      const [firstStep, lastStep] = peakRange(w, h, diag, c, s, d)
      for (let t = firstStep; t <= lastStep; t++) {
        const x = Math.round(d * c - s * t),
          y = Math.round(d * s + c * t)
        if (x < 3 || y < 3 || x >= w - 3 || y >= h - 3) continue
        const k = y * w + x,
          v = Math.max(map[k], map[k + 1], map[k - 1], map[k + w], map[k - w])
        if (!v) continue
        if (t - end > 6) finish()
        const sample = (a: number) => g[k + Math.round(c * a) + w * Math.round(s * a)]
        const side = Math.min(sample(-6), sample(6))
        const mid = Math.min(sample(-2), sample(-1), sample(0), sample(1), sample(2))
        if (side - mid > 12 && Math.abs(sample(-6) - sample(6)) < 30) clean++
        if (start === null) start = t
        end = t
        count++
        contrast += v
      }
      finish()
    }
    const lines: Segment[] = []
    for (const { e } of found.sort((a, b) => b.score - a.score)) {
      const f = frame(e)
      if (
        lines.some((b) => {
          const u = frame(b)
          return (
            Math.abs(f.u * u.v - f.v * u.u) < 0.14 &&
            [0.25, 0.5, 0.75].filter((t) => distance(f.at(t * f.L), b) < 5).length >= 2
          )
        })
      )
        continue
      lines.push(e)
    }
    return lines
  }
  function lineQuality(r: Masked, e: Segment) {
    const { at, L } = frame(e),
      g = r.gray
    let hit = 0,
      noise = 0,
      mid = 0,
      steady = 0
    for (let i = 0; i < 100; i++) {
      const sample = (d: number) => {
        const [x, y] = at(((i + 0.5) * L) / 100, d)
        return g[Math.round(y) * r.w + Math.round(x)]
      }
      const a = sample(-7),
        b = sample(7),
        c = Math.min(sample(-1), sample(0), sample(1))
      if (Math.min(a, b) - c >= 12) hit++
      mid += Math.max(0, Math.min(a, b) - c)
      if (Math.abs(a - b) > 16 || Math.abs(sample(-10) - a) > 16 || Math.abs(sample(10) - b) > 16) noise++
      if (Math.min(a, b) - sample(0) > 10) steady++
    }
    return [hit, steady, noise, Math.round(mid / 100)]
  }
  const mm = (r: Raster, p: Point): Point => p.map((v, i) => r.origin[i] + (v + 0.5) * r.mmPerPx) as Point
  const pixel = (r: Raster, p: Point): Point => p.map((v, i) => (v - r.origin[i]) / r.mmPerPx - 0.5) as Point
  function clipInk(lines: Segment[], ring: Polygon): Segment[] {
    const result: Segment[] = []
    for (const e of lines.sort((a, b) => len(...b) - len(...a))) {
      const { at, L } = frame(e)
      if (!inside(at(L / 2), ring)) continue
      const clipped = e.map((a, i) => {
        if (inside(a, ring)) return a
        const hits = edges(ring)
          .map((b) => intersect(e, b))
          .filter((q): q is Point => !!q && distance(q, e) < 0.01)
        return hits.sort((b, c) => len(a, b) - len(a, c))[0] || a
      })
      if ([...edges(ring), ...result].some((b) => [0.15, 0.5, 0.85].every((t) => distance(at(L * t), b) < 5)))
        continue
      if (clipped.every((p) => inside(p, ring) || edges(ring).some((b) => distance(p, b) < 0.01)))
        result.push(clipped as Segment)
    }
    return result
  }
  const cache = new WeakMap<CanvasSource, TemplateCache>()
  function empty() {
    return { outer: [], inner: [], sizeMm: null, quality: 0, candidates: 0 }
  }
  function spans(poly: Polygon): Point | null {
    let best = Infinity,
      size: Point | null = null
    for (const edge of edges(poly)) {
      const { u, v } = frame(edge)
      const [x, y, X, Y] = bbox(poly.map(([a, b]) => [a * u + b * v, b * u - a * v]))
      if ((X - x) * (Y - y) < best) {
        best = (X - x) * (Y - y)
        size = [Math.max(X - x, Y - y), Math.min(X - x, Y - y)]
      }
    }
    return size
  }
  function contained(e: Segment, p: Polygon) {
    return (
      e.every((a) => inside(a, p)) &&
      !edges(p).some(
        ([a, b]) => cross(a, b, e[0]) * cross(a, b, e[1]) < 0 && cross(...e, a) * cross(...e, b) < 0,
      )
    )
  }
  // Search both ways from an actual ink ridge. Do not connect across a material boundary.
  function traceRidge(
    r: Masked,
    poly: Polygon,
    p: Point,
    tol: number,
    preferred: ReturnType<typeof frame> | null = null,
  ): Segment | null {
    const { gray: g, w, h, skip } = r
    function value(x: number, y: number) {
      if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return NaN
      const k = Math.round(y) * w + Math.round(x)
      return skip[k] ? NaN : g[k]
    }
    let best = 0,
      chosen = null
    const gap = Math.max(2, Math.round(5 / r.mmPerPx))
    for (let a = 0; a < 180; a++) {
      const u = Math.cos((a * Math.PI) / 180),
        v = Math.sin((a * Math.PI) / 180)
      if (preferred && Math.abs(u * preferred.v - v * preferred.u) > 0.055) continue
      const at = (t: number, d: number): Point => [p[0] + u * t - v * d, p[1] + v * t + u * d]
      const sample = (t: number, d: number) => value(p[0] + u * t - v * d, p[1] + v * t + u * d)
      function dark(t: number, d: number) {
        return Math.min(sample(t, d - 6), sample(t, d + 6)) - sample(t, d)
      }
      for (let d = -tol; d <= tol; d++) {
        if (!(dark(0, d) > 9)) continue
        let score = 0,
          hits = 0
        const ends = []
        for (const sign of [-1, 1]) {
          let last = 0
          for (let i = 1; i - last <= gap && i < Math.max(w, h) * 1.5; i++) {
            const t = i * sign,
              z = Math.max(dark(t, d), dark(t, d - 1), dark(t, d + 1))
            if (!(z > 8)) continue
            if (!inside(at(t, d), poly)) break
            last = i
            score += Math.min(z, 32)
            hits++
          }
          ends.push(last * sign)
        }
        const L = ends[1] - ends[0]
        if (L < 24 || hits < L * 0.85 || score < hits * 13) continue
        const e: Segment = [at(ends[0], d), at(ends[1], d)]
        if (!contained(e, poly) || edges(poly).some((b) => e.every((q) => distance(q, b) < 9))) continue
        const weight = score / (1 + Math.abs(d) * 0.12)
        if (weight > best) {
          best = weight
          chosen = e
        }
      }
    }
    return chosen
  }
  function finishLines(r: Masked, poly: Polygon, raw: Segment[]) {
    // Look for other long cuts parallel to verified edges using interior probes.
    const [x, y, X, Y] = bbox(poly)
    for (const side of edges(poly)) {
      const f = frame(side)
      if (f.L < Math.min(X - x, Y - y) * 0.5) continue

      const reach = Math.ceil(Math.hypot(X - x, Y - y))
      for (let d = 22; d < reach; d += 2) {
        const q = f.at(f.L / 2, d)
        if (!inside(q, poly)) continue
        const k = Math.round(q[1]) * r.w + Math.round(q[0])
        const j = Math.round(6 * f.u) * r.w - Math.round(6 * f.v)
        if (Math.min(r.gray[k - j], r.gray[k + j]) - r.gray[k] < 8) continue
        const line = traceRidge(r, poly, q, 3, f)
        if (!line || len(...line) < Math.max(80, Math.min(X - x, Y - y) * 0.64)) continue
        const [h, s, n] = lineQuality(r, line)
        if (h < 56 || n > 27 || s < 36) continue
        raw.push(line)
      }
    }
    const accepted: Segment[] = []
    for (const e of raw) {
      const [hits, steady, noise, depth] = lineQuality(r, e)
      const { L, at } = frame(e)
      const long = L > Math.max(r.w, r.h) * 0.17
      if (
        hits < (long ? 58 : 76) ||
        steady < (long ? 38 : 57) ||
        noise > 38 ||
        depth < (long ? 14 : 17) ||
        !contained(e, poly)
      )
        continue
      if (edges(poly).some((b) => [0.2, 0.5, 0.8].every((t) => distance(at(t * L), b) < 20))) continue
      if (accepted.some((b) => [0.3, 0.7].every((t) => distance(at(t * L), b) < 8))) continue
      accepted.push(e)
    }
    // Snap nearby terminating strokes only if the intersection remains in the board.
    for (const e of accepted)
      for (let i = 0; i < 2; i++) {
        let best = 27,
          hit = null
        for (const b of accepted) {
          if (b === e) continue
          const q = intersect(e, b)
          if (q && len(q, e[i]) < best && Math.min(...b.map((a) => len(a, q))) < 27 && inside(q, poly)) {
            best = len(q, e[i])
            hit = q
          }
        }
        if (hit) e[i] = hit
      }
    return accepted.filter((e) => contained(e, poly))
  }
  function autoDetect(
    wb: TemplateView,
    opts: TemplateOptions = {},
    find?: PeakFinder,
  ): TemplateResult | null {
    if (!wb.H || !wb.sourceCanvas) return null
    const bounds = footprint(wb),
      sheets = wb.sheets || [],
      click = opts.clickPlane
    if (
      !Object.values(bounds).every(Number.isFinite) ||
      bounds.maxX <= bounds.minX ||
      bounds.maxY <= bounds.minY
    )
      return null
    if (click && sheets.some((s) => inside(click, s))) return empty()
    const previous = cache.get(wb.sourceCanvas)
    if (previous && previous.H === wb.H && click && inside(click, previous.poly))
      return structuredClone(previous.result)
    const reading = beginPhase()
    const data = pixels(wb.sourceCanvas)
    endPhase("readPixels", reading)
    const raster = (b: Bounds, mmPerPx: number, maxSide: number) =>
      rectify({ ...wb, data, bounds: b, mmPerPx, maxSide })
    const coarse = raster(bounds, 0.5, 1250)
    const r = { ...coarse, skip: masks(coarse, sheets) }
    const choices = select(r, click && pixel(r, click), opts.cleanMosaic)
    const chosen = choices[0]
    // Printed line drawings on a uniform backing require the ink frame, not the backing edge.
    if (click && !chosen && previous && previous.H === wb.H) return empty()
    if (
      !chosen ||
      (sheets.length > 1 &&
        sheets.every(
          (s) => inside(pixel(r, s[0]), chosen.poly) || s.some((a) => inside(pixel(r, a), chosen.poly)),
        ))
    ) {
      const result = extract(raster(bounds, 0.5, 1400), {
        ...opts,
        sheetPolys: sheets,
        markerPolys: markerPolysInPlane(wb),
      })
      const ring = result.outer.map((e) => e[0])
      if (!simple(ring) || (click && !inside(click, ring))) return empty()
      result.inner = clipInk(result.inner, ring)
      return result
    }
    const seed = restoreCorners(chosen.poly, r).map((p) => mm(r, p))
    const [x, y, X, Y] = bbox(seed),
      pad = 16 * r.mmPerPx
    const detail = raster({ minX: x - pad, minY: y - pad, maxX: X + pad, maxY: Y + pad }, r.mmPerPx / 2, 2500)
    const fine = { ...detail, skip: masks(detail, sheets) }
    const initial = seed.map((p) => pixel(fine, p))
    const fitted = refine(initial, fine, 6)
    const poly = simple(fitted.poly) ? fitted.poly : initial
    const ring = poly.map((p) => mm(fine, p))
    if (click && !inside(click, ring)) return empty()
    const raw = strokes(fine, poly, find)
    const inner = finishLines(fine, poly, raw).map((e) => e.map((a) => mm(fine, a)) as Segment)
    const longest = edges(ring).sort((a, b) => len(...b) - len(...a))[0]
    const { u, v } = frame(longest)
    const result = {
      outer: edges(ring),
      inner,
      sizeMm: spans(ring),
      quality: fitted.support,
      orientationDeg: (((Math.atan2(v, u) * 180) / Math.PI + 225) % 90) - 45,
      candidates: raw.length,
      bounds,
    }
    cache.set(wb.sourceCanvas, {
      H: wb.H,
      poly: ring,
      fine,
      result: structuredClone(result),
      raw: raw.map((e) => e.map((a) => mm(fine, a)) as Segment),
    })
    return result
  }
  function pickLine(wb: TemplateView, point: Point, tolerance = 6): Segment | null {
    const record = cache.get(wb.sourceCanvas),
      poly = wb.auto?.outer?.map((e) => e[0])
    if (!poly || !simple(poly) || !inside(point, poly)) return null
    const near = record?.H === wb.H ? record.raw : []
    let hit = null,
      best = Math.min(25, tolerance)
    for (const e of near) {
      const d = distance(point, e)
      if (d < best && contained(e, poly)) {
        best = d
        hit = e
      }
    }
    if (hit) return structuredClone(hit)
    if (!record?.fine || record.H !== wb.H) return null
    const r = record.fine
    const edge = traceRidge(
      r,
      poly.map((a) => pixel(r, a)),
      pixel(r, point),
      Math.min(10, Math.ceil(best / r.mmPerPx)),
    )
    return edge ? (edge.map((a) => mm(r, a)) as Segment) : null
  }
  // 固定检测栅格在版式坐标中，打印比例只变换物理量，不改变图像采样、候选或点击缓存。
  function physicalAuto(wb: TemplateView, opts: TemplateOptions = {}): TemplateResult | null {
    const v = wb.nominalView,
      k = wb.res?.printScale?.factor || 1,
      ky = wb.res?.printScale?.factorY ?? k
    if (!v || (k === 1 && ky === 1)) return autoDetect(wb, opts)
    const result = autoDetect(v, {
      ...opts,
      clickPlane: opts.clickPlane?.map((x, i) => x / (i ? ky : k)) as Point | undefined,
    })
    return scaledResult(result, k, ky)
  }
  function scaledResult(result: TemplateResult | null, k: number, ky: number): TemplateResult | null {
    if (!result) return null
    const scale = ([x, y]: Point): Point => [x * k, y * ky],
      lines = (list: Segment[]) => list.map((e) => e.map(scale) as Segment)
    return {
      ...result,
      outer: lines(result.outer),
      inner: lines(result.inner),
      sizeMm:
        k !== ky ? spans(result.outer.map((e) => scale(e[0]))) : result.sizeMm ? scale(result.sizeMm) : null,
      bounds:
        result.bounds &&
        (Object.fromEntries(
          Object.entries(result.bounds).map(([a, b]) => [a, b * (a.endsWith("Y") ? ky : k)]),
        ) as Bounds),
    }
  }
  function physicalPick(wb: TemplateView, point: Point, tolerance = 6): Segment | null {
    const v = wb.nominalView,
      k = wb.res?.printScale?.factor || 1,
      ky = wb.res?.printScale?.factorY ?? k
    if (!v || (k === 1 && ky === 1)) return pickLine(wb, point, tolerance)
    const inv = ([x, y]: Point): Point => [x / k, y / ky]
    const e = pickLine(
      { ...v, auto: { outer: wb.auto?.outer.map((edge) => edge.map(inv) as Segment) ?? [] } },
      inv(point),
      tolerance / k,
    )
    return e ? (e.map((p) => p.map((x, i) => x * (i ? ky : k)) as Point) as Segment) : null
  }
  function fromPixels(
    input: Omit<Projection, "sourceCanvas"> & {
      width: number
      height: number
      rgba: Uint8ClampedArray
      res: TemplateView["res"]
      sheets: Polygon[]
      imagePlaneBounds: Bounds | null
    },
    find?: PeakFinder,
  ) {
    const { width, height, rgba, ...geometry } = input
    if (rgba.byteLength !== width * height * 4) throw Error("无效模板像素缓冲")
    const sourceCanvas = { width, height, rgba }
    const result = autoDetect({ ...geometry, sourceCanvas }, {}, find)
    const record = cache.get(sourceCanvas)
    cache.delete(sourceCanvas)
    return { result, record }
  }
  function restoreWorker(view: TemplateView, packet: ReturnType<typeof fromPixels>) {
    const target = view.nominalView ?? view
    if (packet.record) cache.set(target.sourceCanvas, { ...packet.record, H: target.H })
    else cache.delete(target.sourceCanvas)
    const k = view.res?.printScale?.factor ?? 1,
      ky = view.res?.printScale?.factorY ?? k
    return view.nominalView ? scaledResult(packet.result, k, ky) : packet.result
  }
  const PlateTemplateExtract = {
    fromPixels,
    restoreWorker,
    rectify,
    extract,
    autoDetect: physicalAuto,
    pickLine: physicalPick,
    markerPolysInPlane,
    spans,
    boundsOf,
    detectOrientation,
  }
  return PlateTemplateExtract
})()
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateTemplateExtract })
