// 仅本地基准显式开启。默认不创建性能条目，也不附带图片、文件名或标定数据。
export function beginPhase() {
  return (globalThis as typeof globalThis & { __plateTiming?: boolean }).__plateTiming === true
    ? performance.now()
    : undefined
}
export function endPhase(name: string, start: number | undefined) {
  if (start !== undefined) performance.measure("plate:" + name, { start, end: performance.now() })
}
