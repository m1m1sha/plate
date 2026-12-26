// 每个线程实例组独立计数。取消不记故障，成功清空连续失败次数。
export function workerRetry() {
  let failures = 0,
    reason = ""
  return {
    get unavailable() {
      return failures >= 2
    },
    fail(error: unknown) {
      failures++
      reason = String(error)
    },
    success() {
      failures = 0
      reason = ""
    },
    status() {
      return { failures, reason, unavailable: failures >= 2 }
    },
  }
}
