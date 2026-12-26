// 全局 LRU 只保存条目及其桶，不持有原片。预算是负载估计，非浏览器堆上限。
export function observationCache<T>(budget = 8 * 1024 * 1024, capacity = 48) {
  type Entry = { value: T; key: string; bytes: number; bucket: Map<string, Entry> }
  const byFile = new WeakMap<File, Map<string, Entry>>(),
    lru = new Set<Entry>()
  let bytes = 0,
    hits = 0,
    misses = 0,
    evictions = 0,
    skipped = 0
  function remove(item: Entry, evict = false) {
    if (!lru.delete(item)) return
    item.bucket.delete(item.key)
    bytes -= item.bytes
    if (evict) evictions++
  }
  function clear() {
    for (const item of lru) remove(item)
  }
  function drop(file: File) {
    const bucket = byFile.get(file)
    if (bucket) for (const item of bucket.values()) remove(item)
    byFile.delete(file)
  }
  function get(file: File, key: string) {
    const item = byFile.get(file)?.get(key)
    if (!item) {
      misses++
      return
    }
    hits++
    lru.delete(item)
    lru.add(item)
    item.bucket.delete(key)
    item.bucket.set(key, item)
    return item.value
  }
  function put(file: File, key: string, value: T, size: number) {
    const bucket = byFile.get(file) ?? new Map<string, Entry>(),
      old = bucket.get(key)
    if (old) remove(old)
    if (!Number.isSafeInteger(size) || size < 1 || size > budget || capacity < 1) {
      skipped++
      return
    }
    if (bucket.size >= 2) remove(bucket.values().next().value!, true)
    while (lru.size && (lru.size >= capacity || bytes + size > budget))
      remove(lru.values().next().value!, true)
    const item = { bucket, key, value, bytes: size }
    bucket.set(key, item)
    byFile.set(file, bucket)
    lru.add(item)
    bytes += size
  }
  return {
    get,
    put,
    clear,
    drop,
    stats: () => ({
      entries: lru.size,
      estimatedBytes: bytes,
      budget,
      capacity,
      hits,
      misses,
      evictions,
      skipped,
    }),
  }
}
