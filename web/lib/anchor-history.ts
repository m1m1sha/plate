import { auditAnchorSources } from "./anchor-provenance.ts"
type Main = Parameters<typeof auditAnchorSources>[0]
type Peers = Parameters<typeof auditAnchorSources>[1]
type Purpose = Main["observations"][number]["purpose"]
type Use = { id: string; purpose: Purpose; digest: string; group: number; revision: number }
type Log = { version: 1; project: string; labels: [string, string][]; uses: Use[] }
const validId = (s: string) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(s)
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0
// 历史键是项目内不可重用的物理地标 ID，不以照片数组下标、当前组或显示名作为身份。
export function anchorHistory(project: string, snapshot?: unknown) {
  if (!validId(project)) throw Error("invalid project identity")
  const labels = new Map<string, string>(),
    uses: Use[] = [],
    fitted = new Set<string>(),
    pending = new Set<string>(),
    seen = new Set<string>()
  const label = (id: string, name: string) => {
    if (!validId(id) || typeof name !== "string" || !name.trim() || name.length > 128)
      throw Error("invalid landmark")
    labels.set(id, name.trim())
  }
  const key = (x: Use) => JSON.stringify([x.id, x.digest, x.revision, x.group, x.purpose])
  function record(x: Use) {
    if (
      !x ||
      !labels.has(x.id) ||
      !natural(x.revision) ||
      !natural(x.group) ||
      typeof x.digest !== "string" ||
      !/^[a-f0-9]{64}$/i.test(x.digest) ||
      !["check", "registration", "calibration"].includes(x.purpose)
    )
      throw Error("invalid use")
    const entry = {
      id: x.id,
      group: x.group,
      revision: x.revision,
      digest: x.digest.toLowerCase(),
      purpose: x.purpose,
    }
    const k = key(entry)
    if (seen.has(k)) return
    if (uses.length >= 50000) throw Error("usage limit")
    pending.delete(k)
    seen.add(k)
    uses.push(entry)
    if (entry.purpose !== "check") fitted.add(entry.id)
  }
  if (snapshot !== undefined) {
    const s = snapshot as Log
    if (
      !s ||
      s.version !== 1 ||
      s.project !== project ||
      !Array.isArray(s.labels) ||
      !Array.isArray(s.uses) ||
      s.labels.length > 50000 ||
      s.uses.length > 50000
    )
      throw Error("invalid history")
    for (const pair of s.labels) {
      if (!Array.isArray(pair) || pair.length !== 2 || labels.has(pair[0])) throw Error("duplicate identity")
      label(pair[0], pair[1])
    }
    for (const entry of s.uses) record(entry)
  }
  return {
    register(name: string) {
      if (labels.size >= 50000) throw Error("identity limit")
      const id = crypto.randomUUID()
      if (labels.has(id)) throw Error("duplicate identity")
      label(id, name)
      return id
    },
    rename(id: string, name: string) {
      if (!labels.has(id)) throw Error("unknown landmark")
      label(id, name)
    },
    record,
    snapshot(): Log {
      if (pending.size) throw Error("unrecorded fit")
      return { version: 1, project, labels: [...labels], uses: structuredClone(uses) }
    },
    audit(main: Main, peers: Peers, limit: number) {
      const unknown = new Set<string>()
      const excluded = new Set(fitted)
      const frames = [main, ...peers.map((p) => p.photo)]
      for (const f of frames)
        for (const o of f.observations) {
          const id = o.landmark.trim()
          const k = key({
            id,
            digest: f.digest.toLowerCase(),
            group: f.group,
            revision: f.revision,
            purpose: o.purpose,
          })
          if (!seen.has(k)) {
            unknown.add(id)
            if (
              o.purpose !== "check" &&
              labels.has(id) &&
              natural(f.group) &&
              natural(f.revision) &&
              /^[a-f0-9]{64}$/i.test(f.digest) &&
              ["calibration", "registration"].includes(o.purpose)
            )
              pending.add(k)
          }
          if (o.purpose !== "check" && !labels.has(id)) throw Error("unknown fit identity")
        }
      if (pending.size) throw Error("unrecorded fit")
      const filter = (f: Main) => ({
        ...f,
        observations: f.observations.map((o) => ({
          ...o,
          verified: o.verified && !excluded.has(o.landmark.trim()) && !unknown.has(o.landmark.trim()),
        })),
      })
      const report = auditAnchorSources(
        filter(main),
        peers.map((p) => ({ ...p, photo: filter(p.photo) })),
        limit,
      )
      return { ...report, fitted: [...excluded].sort(), unknown: [...unknown].sort() }
    },
  }
}

// 校验与回传分开：保留历史原有顺序、标签和扩展字段，不将旧观测解释为当前结论。
export function readAnchorHistory(value: unknown) {
  if (value === undefined) return undefined
  try {
    const data = value as Log
    anchorHistory(data.project, data)
    return structuredClone(data)
  } catch {
    throw Error("锚点历史损坏或版本不支持，未替换当前项目。")
  }
}
