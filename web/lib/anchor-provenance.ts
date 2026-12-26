import { reviewAnchors, type RegionAnchor } from "./endpoint-anchors.ts"
import { point, distance } from "./registration-core.ts"
import type { Point } from "./geometry.ts"
type Frame = Parameters<typeof reviewAnchors>[1]
type Registration = Parameters<typeof reviewAnchors>[3]
type Observation = {
  landmark: string
  point: Point
  error: number
  verified: boolean
  purpose: "calibration" | "registration" | "check"
}
type Source = Frame & { capture: string | null; observations: Observation[]; endpointError: number }
type Peer = { photo: Source; registration: Registration }
// 物理地标 ID 与拍摄来源由上游登记，不从名称或不同摘要推测独立性。
export function auditAnchorSources(main: Source, peers: Peer[], limit: number) {
  const frames = [main, ...peers.map((p) => p.photo)],
    fitted = new Set<string>(),
    captures = new Set<string>(),
    digests = new Set<string>()
  if (!Number.isFinite(limit) || limit <= 0) throw Error("invalid tolerance")
  const records = frames.map((f) => {
    if (
      f.group !== main.group ||
      f.revision !== main.revision ||
      !Number.isFinite(f.endpointError) ||
      f.endpointError < 0
    )
      throw Error("invalid frame scope")
    const key = f.digest.toLowerCase(),
      capture = f.capture?.trim()
    if (!capture || captures.has(capture) || digests.has(key) || !/^[a-f0-9]{64}$/.test(key))
      throw Error("unknown or repeated source")
    captures.add(capture)
    digests.add(key)
    const map = new Map<string, Observation>()
    for (const o of f.observations) {
      const id = o.landmark.trim()
      if (
        !id ||
        map.has(id) ||
        !point(o.point) ||
        !Number.isFinite(o.error) ||
        o.error < 0 ||
        !["calibration", "registration", "check"].includes(o.purpose)
      )
        throw Error("invalid observation")
      map.set(id, o)
      if (o.purpose !== "check") fitted.add(id)
    }
    // 同一照片中不同名称的重合地标不得绕过拟合排除。
    const values = [...map.values()]
    for (let i = 0; i < values.length; i++)
      for (let j = 0; j < i; j++) {
        const a = values[i],
          b = values[j]
        if (distance(a.point, b.point) <= a.error + b.error + 1e-7)
          throw Error("overlapping landmark identity")
      }
    return map
  })
  const checks = new Map<string, { p: Point; error: number }[]>(),
    conflicts = new Set<string>()
  const views = peers.map(({ photo, registration: reg }, index) => {
    const anchors: RegionAnchor[] = []
    const { cos: c, sin: s, tx, ty } = reg.pose
    for (const [id, o] of records[index + 1]) {
      const ref = records[0].get(id)
      if (fitted.has(id) || !ref || ref.verified !== true || o.verified !== true) continue
      const [x, y] = o.point,
        p: Point = [c * x - s * y + tx, s * x + c * y + ty]
      const error = o.error + reg.translationMm + 2 * Math.sin(reg.rotationRad / 2) * distance(p, reg.pivot)
      if (!point(p) || !Number.isFinite(error)) throw Error("invalid mapped point")
      const history = checks.get(id) ?? [{ p: ref.point, error: ref.error }]
      if (history.some((a) => distance(p, a.p) > error + a.error + 1e-7)) conflicts.add(id)
      history.push({ p, error })
      checks.set(id, history)
      anchors.push({
        id,
        main: ref.point,
        other: o.point,
        mainError: ref.error,
        otherError: o.error,
        heldOut: true,
        verified: true,
      })
    }
    const decisions = reviewAnchors(
      {
        group: main.group,
        revision: main.revision,
        from: photo.digest,
        to: main.digest,
        anchors,
        mainEndpointError: main.endpointError,
        otherEndpointError: photo.endpointError,
      },
      main,
      photo,
      reg,
      limit,
    )
    return {
      digest: photo.digest,
      ids: anchors.map((a) => a.id).sort(),
      ready: decisions.map((d) => d.status === "candidate" && d.action === "inspect"),
    }
  })
  const actions = main.lines.map((_, i) =>
    !conflicts.size && views.length > 0 && views.every((v) => v.ready[i]) ? "inspect" : "hold",
  )
  return {
    actions,
    fitted: [...fitted].sort(),
    conflicts: [...conflicts].sort(),
    sources: views.map(({ digest, ids }) => ({ digest, ids })),
    manual: false,
    absoluteAccuracy: "not-assessed",
  } as const
}
