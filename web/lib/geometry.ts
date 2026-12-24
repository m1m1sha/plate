export type Point = [number, number]
export type Segment = [Point, Point]
export interface Path {
  points: Point[]
  closed?: boolean
}
export interface Drawing {
  auto?: { outer: Segment[]; inner: Segment[] }
  segments?: { outer: Path[]; inner: Path[] }
}
export type Picked = { point: Point; edge: Segment }
export type LineHit = {
  i: number
  edge: Segment
  path: { index: number; pts: Point[]; n: number; closed: boolean } & (
    { auto: true; list: Segment[] } | { auto: false; list: Path[] }
  )
}
export type Change = { ok: true; edges: Segment[]; intersection?: Point } | { ok: false; reason: string }
