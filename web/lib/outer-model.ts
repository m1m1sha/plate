import type { Point, Segment, Path } from "./geometry.ts"
import { topology } from "./topology.ts"
type Input = { auto?: { outer?: Segment[] }; segments?: { outer?: Path[] } }
export function outerModel(shape: Input, tolerance = 0.1) {
  const edges: Segment[] = [...(shape.auto?.outer ?? [])]
  for (const { points, closed } of shape.segments?.outer ?? []) {
    for (let i = 1; i < points.length; i++) edges.push([points[i - 1], points[i]])
    if (closed && points.length > 2) edges.push([points[points.length - 1], points[0]])
  }
  const graph = topology(edges, tolerance)
  const sorted = graph.rings
    .slice()
    .sort(
      (a, b) =>
        Number(b.every((i) => Math.abs(i) > (shape.auto?.outer?.length ?? 0))) -
        Number(a.every((i) => Math.abs(i) > (shape.auto?.outer?.length ?? 0))),
    )
  const used = new Set<number>(),
    points: Point[] = [],
    pairs: [number, number][] = [],
    slots: number[] = [],
    groups: number[] = []
  for (const [g, ring] of sorted.entries()) {
    const base = points.length
    for (const [offset, id] of ring.entries()) {
      const index = Math.abs(id) - 1
      used.add(index)
      points.push(edges[index][id > 0 ? 0 : 1])
      slots.push(index)
      groups.push(g)
      pairs.push([base + offset, base + ((offset + 1) % ring.length)])
    }
  }
  const lookup = new Map(points.map((p, i) => [p.join(":"), i]))
  function vertex(p: Point) {
    const k = p.join(":"),
      id = lookup.get(k)
    if (id !== undefined) return id
    lookup.set(k, points.length)
    return points.push(p) - 1
  }
  function append(edge: Segment, i: number) {
    const a = vertex(edge[0]),
      b = vertex(edge[1])
    if (a === b) return
    slots.push(i)
    pairs.push([a, b])
    groups.push(-1)
  }
  edges.forEach((edge, i) => {
    if (!used.has(i)) append(edge, i)
  })
  const complete = sorted.length > 0 && used.size === edges.length && !graph.issues.length
  return { edges, graph, points, pairs, slots, groups, sorted, complete, append }
}
