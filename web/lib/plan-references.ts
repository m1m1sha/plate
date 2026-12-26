// 只检查融合引用。相片的原始字段和几何形状由项目格式层检查。
type Row = {
  index: number
  group: number
  excluded?: boolean
  primary?: boolean
  snapshot?: { auto: { outer: unknown[] }; segments: { outer: { points: unknown[]; closed?: boolean }[] } }
}
type Link = { edge: number; source: number; sourceEdge: number }
type Plan = { key: string; anchors: Record<number, unknown[]>; replacements: Link[] }
export function checkPlanReferences(rows: Row[], plans: [number, Plan][] | undefined, active?: number) {
  if (active != null && (!Number.isSafeInteger(active) || !rows[active])) throw Error("项目当前照片序号无效")
  const seen = new Set<number>()
  for (const [id, plan] of plans ?? []) {
    if (seen.has(id)) throw Error("项目存在重复融合方案")
    seen.add(id)
    const group = rows.filter((r) => r.group === id && !r.excluded),
      heads = group.filter((r) => r.primary),
      head = heads[0]
    if (!group.length || heads.length !== 1) throw Error("融合方案缺少所属样板或唯一主图")
    let key: unknown
    try {
      key = JSON.parse(plan.key)
    } catch {
      throw Error("融合方案照片索引损坏")
    }
    if (
      !Array.isArray(key) ||
      key.length !== group.length ||
      key.some(
        (r, i) => !Array.isArray(r) || r.length !== 3 || r[0] !== group[i].index || r[1] !== group[i].primary,
      )
    )
      throw Error("融合方案与当前组照片或主图不匹配")
    const source = (index: number) => {
      const r = rows[index]
      if (!r || r.index !== index || r.group !== id || r.excluded || r.primary || !r.snapshot)
        throw Error("控制点或替边必须引用同组有效补拍照片")
      return r.snapshot
    }
    for (const k of Object.keys(plan.anchors)) {
      if (String(Number(k)) !== k) throw Error("控制点照片编号无效")
      source(Number(k))
    }
    const used = new Set<number>(),
      counts = new Map<number, number>()
    for (const { edge, source: i, sourceEdge } of plan.replacements) {
      const drawing = source(i)
      if (!counts.has(i))
        counts.set(
          i,
          drawing.auto.outer.length +
            drawing.segments.outer.reduce(
              (n, s) => n + s.points.length - 1 + Number((s.closed && s.points.length >= 3) || false),
              0,
            ),
        )
      if (
        !head.snapshot ||
        !Number.isSafeInteger(edge) ||
        edge < 0 ||
        edge >= head.snapshot.auto.outer.length ||
        !Number.isSafeInteger(sourceEdge) ||
        sourceEdge < 0 ||
        sourceEdge >= counts.get(i)!
      )
        throw Error("替边序号超出当前图纸范围")
      if (used.has(edge)) throw Error("同一主边指定了多个替边来源")
      used.add(edge)
    }
  }
}
