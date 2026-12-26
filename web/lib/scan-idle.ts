// 隔离候选：仅在显式创建后启用；像素数是容量的代理，不等同于实际占用。
export function scanIdlePolicy<T extends object>(
  minPixels: number,
  delayMs: number,
  release: (owner: T) => void,
) {
  if (
    !Number.isSafeInteger(minPixels) ||
    minPixels < 1 ||
    !Number.isSafeInteger(delayMs) ||
    delayMs < 1 ||
    delayMs > 2147483647
  )
    throw Error("invalid idle policy")
  let owner: T | undefined,
    high = false,
    timer: number | undefined,
    life = 0,
    generation = 0,
    active = 0,
    holds = 0,
    armedAt: number | null = null,
    lastUnheld: number | null = null
  function disarm() {
    generation++
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined
    armedAt = null
  }
  function reset() {
    life++
    disarm()
    owner = undefined
    active = 0
    high = false
  }
  function arm() {
    if (!owner || active || holds || !high || timer !== undefined) return
    const current = owner,
      token = ++generation
    armedAt = performance.now()
    timer = window.setTimeout(() => {
      if (token !== generation || current !== owner || active || holds) return
      reset()
      release(current)
    }, delayMs)
  }
  return {
    start(next: T, width: number, height: number) {
      if (
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        !Number.isSafeInteger(width * height)
      )
        throw Error("invalid frame size")
      if (next !== owner) {
        reset()
        owner = next
      } else disarm()
      active++
      let finished = false
      const epoch = life
      return (success: boolean) => {
        if (finished || epoch !== life || owner !== next) return
        finished = true
        active--
        if (success && width * height >= minPixels) high = true
        arm()
      }
    },
    drop(previous: T) {
      if (owner === previous) reset()
    },
    hold() {
      disarm()
      holds++
      let done = false
      return () => {
        if (done) return
        done = true
        holds--
        if (!holds) lastUnheld = performance.now()
        arm()
      }
    },
    status: () => ({ high, active, holds, armed: timer !== undefined, armedAt, lastUnheld }),
  }
}
