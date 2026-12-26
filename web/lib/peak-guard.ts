import { workerRetry } from "./worker-retry.ts"
// 结构校验不能证明票数正确。合法的空集与调用失败（null）必须分开。
export function validatePeaks(data: unknown, diag: number, min: number, count: number): Uint16Array {
  if (
    !(data instanceof Uint16Array) ||
    data.length % 3 !== 0 ||
    data.length > 4800 ||
    !Number.isSafeInteger(diag) ||
    diag < 1 ||
    diag > 8192 ||
    !Number.isFinite(min) ||
    min <= 0 ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > 100000
  )
    throw Error("invalid peak buffer")
  const seen = new Set<number>()
  let lastVotes = Infinity,
    lastSlot = -1
  for (let i = 0; i < data.length; i += 3) {
    const angle = data[i],
      bin = data[i + 1],
      votes = data[i + 2],
      slot = angle * (2 * diag + 2) + bin
    if (
      angle >= 180 ||
      bin < 1 ||
      bin > 2 * diag ||
      votes === 0 ||
      votes < min * 0.48 ||
      votes > count ||
      votes > lastVotes ||
      (votes === lastVotes && slot <= lastSlot) ||
      seen.has(slot)
    )
      throw Error("invalid peak record")
    seen.add(slot)
    lastVotes = votes
    lastSlot = slot
  }
  return data
}
export function peakGuard() {
  const retry = workerRetry()
  let calls = 0,
    skipped = 0,
    failures = 0
  return {
    attempt<T>(compute: () => T): T | null {
      if (retry.unavailable) {
        skipped++
        return null
      }
      calls++
      try {
        const result = compute()
        retry.success()
        return result
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") throw e
        retry.fail(e)
        failures++
        return null
      }
    },
    stats: () => ({ ...retry.status(), calls, skipped, totalFailures: failures }),
  }
}
