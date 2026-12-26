// 每个页面只安装一对生命周期监听器。隐藏不等于冻结；任务各自扣除已运行时间。
export function scanDeadlines(events: EventTarget) {
  type Task = { pause: () => void; resume: () => void }
  const tasks = new Set<Task>()
  let frozen = false
  events.addEventListener("freeze", () => {
    if (frozen) return
    frozen = true
    for (const job of tasks) job.pause()
  })
  events.addEventListener("resume", () => {
    if (!frozen) return
    frozen = false
    for (const job of tasks) job.resume()
  })
  return function schedule(expire: () => void, budget: number) {
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 2147483647) throw Error("invalid deadline")
    let remaining = budget,
      started = 0,
      timer: number | undefined,
      epoch = 0
    function pause() {
      if (timer === undefined) return
      epoch++
      window.clearTimeout(timer)
      timer = undefined
      remaining = Math.max(0, remaining - Math.max(0, performance.now() - started))
    }
    function stop() {
      if (tasks.delete(job)) pause()
    }
    function resume() {
      if (frozen || timer !== undefined || !tasks.has(job)) return
      const token = ++epoch
      started = performance.now()
      timer = window.setTimeout(() => {
        if (token !== epoch || frozen || !tasks.has(job)) return
        pause()
        if (remaining > 0) {
          resume()
          return
        }
        stop()
        expire()
      }, Math.ceil(remaining))
    }
    const job = { pause, resume }
    tasks.add(job)
    resume()
    return stop
  }
}
