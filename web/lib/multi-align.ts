import { observationCache } from "./observation-cache.ts"
import type { Features as Descriptor } from "./features.ts"
import { describeAsync, matchAsync, featureStats } from "./feature-tasks.ts"
// 未绘制标注的正射图逐张解码。只缓存描述子和边缘统计，不缓存原片。
export const PlateAlign = (function (root) {
  "use strict"
  type Point = [number, number]
  type Pair = [Point, Point]
  type Anchors = Record<number, Pair[]>
  interface Link {
    a: number
    b: number
    pairs: Pair[]
    method: "features" | "manual"
  }

  type Evidence = import("./edge-quality.ts").Measurement
  interface Observation {
    key: string
    features: Descriptor | null
    evidence: Evidence
  }
  interface Photo {
    index: number
    group: number
    primary: boolean
    excluded?: boolean
    file: File
    frame: string
    H: number[][]
    imgW: number
    imgH: number
    sheets: Point[][]
    imagePlaneBounds?: { minX: number; minY: number; maxX: number; maxY: number }
    snapshot: {
      auto: { outer: Pair[]; modified?: boolean }
      segments: { outer: { points: Point[]; closed: boolean }[] }
    }
    res?: {
      ok?: boolean
      layout_error?: string
      multitarget_error?: string
      mismatch_assessment?: { block_mm_output?: boolean }
      selfcal?: { mismatch_suspected?: boolean }
    }
  }
  interface Options {
    anchors?: Anchors
    tolerance?: number
    signal?: AbortSignal
    progress?: (text: string) => void
    qualityOnly?: boolean
    paperPreview?: boolean
  }
  interface Match {
    ok: boolean
    pairs: Pair[]
    reason: string
  }
  interface Graph {
    ok: boolean
    reason: string
    warnings: string[]
    transforms: Record<number, { cos: number; sin: number; tx: number; ty: number }>
    seams: {
      source: number
      other: number
      method: "features" | "manual"
      count: number
      maxMm: number
      rmsMm: number
    }[]
    limitMm: number
    maxMm: number
  }
  const identity = { cos: 1, sin: 0, tx: 0, ty: 0 }
  function check(rows: Photo[]) {
    if (rows.length < 2 || rows.length > 24) throw Error("自动配准每组支持 2–24 张照片，请分组处理")
    if (
      rows.some(
        (r) =>
          !r.H ||
          r.excluded ||
          !r.res?.ok ||
          r.res.layout_error ||
          r.res.multitarget_error ||
          r.res.mismatch_assessment?.block_mm_output ||
          r.res.selfcal?.mismatch_suspected,
      )
    )
      throw Error("存在未定标或几何失配的照片，请先复核")
    if (rows.some((r) => r.group !== rows[0].group) || rows.filter((r) => r.primary).length !== 1)
      throw Error("请使用同一组并指定唯一主图")
  }
  const cache = observationCache<Observation>()
  async function inspectRow(
    row: Photo,
    signal: AbortSignal | undefined,
    step: number,
    qualityOnly: boolean,
  ): Promise<Observation> {
    signal?.throwIfAborted()
    const key = JSON.stringify([
      step,
      row.index,
      row.frame,
      row.sheets,
      row.snapshot.auto.outer,
      row.snapshot.auto.modified,
      row.snapshot.segments.outer,
    ])
    const cached = cache.get(row.file, key)
    if (cached && (qualityOnly || cached.features)) return cached
    const m = await PlateMosaic.render(
      [row],
      { transforms: { [row.index]: identity } },
      { maxSide: 2048, signal, minMmPerPx: step },
    )
    try {
      signal?.throwIfAborted()
      // 单独比较边缘时不再对 2048 像素底图建立全图描述子。
      const features: Descriptor | null = qualityOnly
        ? null
        : await describeAsync(
            m,
            {
              index: row.index,
              sheets: row.sheets,
              snapshot: {
                auto: { outer: row.snapshot.auto.outer },
                segments: { outer: row.snapshot.segments.outer },
              },
            },
            signal,
          )
      signal?.throwIfAborted()
      const evidence: Evidence = cached?.evidence ?? PlateEdges.measure(m, row)
      const item = { key, features, evidence }
      const size =
        512 +
        2 * key.length +
        evidence.edges.length * 256 +
        (features?.points.reduce((n, p) => n + p.vec.byteLength + 256, 0) ?? 0)
      cache.put(row.file, key, item, size)
      return item
    } finally {
      m.canvas.width = m.canvas.height = 0
    }
  }
  function solve(rows: Photo[], links: Link[], anchors: Anchors = {}, tolerance = 2): Graph {
    check(rows)
    const ref = rows.find((r) => r.primary)!,
      manual: Link[] = []
    for (const r of rows) {
      const pairs = anchors?.[r.index]
      if (r === ref || !pairs?.length) continue
      if (pairs.length < 3) throw Error(`补拍 #${r.index + 1} 的人工点不足三对；请补齐或清空后自动匹配`)
      manual.push({ a: r.index, b: ref.index, pairs, method: "manual" })
    }
    const usable = links.filter(
      (l) => !manual.some((m) => (m.a === l.a && m.b === l.b) || (m.a === l.b && m.b === l.a)),
    )
    const graph = PlateGraph.solve(rows, manual.concat(usable), { tolerance })
    if (!graph.ok) throw Error(graph.reason || "匹配网络无法连接，需增加重叠或对应点")
    return graph
  }
  async function analyze(
    rows: Photo[],
    {
      anchors = {},
      tolerance = 2,
      signal,
      progress = () => {},
      qualityOnly = false,
      paperPreview = false,
    }: Options = {},
  ) {
    signal?.throwIfAborted()
    check(rows)
    const measurements: Record<number, Evidence> = {},
      descriptors = new Map<number, Descriptor>(),
      links: Link[] = [],
      misses: string[] = []
    const pause = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      signal?.throwIfAborted()
    }
    // 匹配图使用同一毫米采样间隔，避免近景补拍的描述窗口与主图尺度不一致。
    let step = 0
    if (!qualityOnly)
      for (const r of rows) {
        const b = r.imagePlaneBounds
        if (!b) continue
        step = Math.max(
          step,
          Math.max(b.maxX - b.minX, b.maxY - b.minY) / Math.min(2048, Math.max(r.imgW, r.imgH)),
        )
      }
    for (const [i, row] of rows.entries()) {
      progress(`分析纹理和边缘 ${i + 1}/${rows.length}`)
      await pause()
      const item = await inspectRow(row, signal, step, qualityOnly)
      measurements[row.index] = item.evidence
      if (item.features) descriptors.set(row.index, item.features)
    }
    if (qualityOnly) return { measurements }
    const total = (rows.length * (rows.length - 1)) / 2
    let progressIndex = 0
    for (let i = 1; i < rows.length; i++)
      for (let j = 0; j < i; j++) {
        const a = rows[i].index,
          b = rows[j].index
        progress(`匹配重叠区域 ${++progressIndex}/${total}`)
        await pause()
        const m: Match = await matchAsync(
          descriptors.get(a)!,
          descriptors.get(b)!,
          Math.min(1, tolerance),
          signal,
        )
        signal?.throwIfAborted()
        if (m.ok) links.push({ a, b, pairs: m.pairs, method: "features" })
        else misses.push(`#${a + 1} ↔ #${b + 1}：${m.reason}`)
      }
    function disconnected() {
      const root = rows.find((r) => r.primary)!.index,
        remaining = new Set(rows.map((r) => r.index)),
        sets: string[] = []
      const edges = links.map((l) => [l.a, l.b])
      for (const r of rows) if (r.index !== root && anchors[r.index]?.length >= 3) edges.push([r.index, root])
      while (remaining.size) {
        const first = remaining.has(root) ? root : [...remaining][0],
          part = new Set([first])
        remaining.delete(first)
        for (const a of part)
          for (const [i, j] of edges) {
            if (a !== i && a !== j) continue
            const b = a === i ? j : i
            if (remaining.delete(b)) part.add(b)
          }
        sets.push(
          [...part]
            .sort((a, b) => a - b)
            .map((i) => `#${i + 1}`)
            .join("、"),
        )
      }
      return sets.length > 1
        ? [`主图侧：${sets[0]}。未连通：${sets.slice(1).join("；")}。请补拍同时包含两侧板面细节的过渡照片`]
        : []
    }
    let graph
    try {
      graph = solve(rows, links, anchors, tolerance)
    } catch (e) {
      const split = paperPreview ? disconnected() : []
      throw Error(
        [
          ...(split.length ? split : [e instanceof Error ? e.message : String(e)]),
          ...misses.slice(0, 3),
          ...(paperPreview
            ? [
                rows
                  .map((r) => {
                    const d = descriptors.get(r.index)
                    return `#${r.index + 1} ${d?.maskedBoard ? "框内" : "未限定外框"} ${d?.points.length ?? 0} 个特征点`
                  })
                  .join("，"),
                "请检查外框是否误圈局部图案。可先勾选「框选板面纹理」再试，或在样板上选至少三对分散的同名点，不要点标靶或背景。",
              ]
            : ["可补充人工点、增加重叠或改用固定靶。"]),
        ].join("；"),
      )
    }
    const unmasked = rows.filter((r) => !descriptors.get(r.index)?.maskedBoard)
    if (unmasked.length)
      graph.warnings.push(
        "未闭合外框的照片可能匹配到背景，请核对样板位置：" +
          unmasked.map((r) => "#" + (r.index + 1)).join("、"),
      )
    return { links, graph, measurements, misses }
  }
  return Object.freeze({
    solve,
    analyze,
    featureStats,
    cacheStats: cache.stats,
    clearCache: cache.clear,
    dropCache: cache.drop,
  })
})(globalThis)
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateAlign })
