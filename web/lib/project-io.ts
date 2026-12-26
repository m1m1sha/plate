type Data = null | boolean | number | string | Data[] | DataRecord
interface DataRecord {
  [field: string]: Data
}
interface Budget {
  nodes: number
  chars: number
}
type SourceInfo = { name: string; size: number; mtime: number; type: string; crc: number }
type ProjectRecord = Record<string, unknown> & {
  index: number
  group: number
  file?: File
  source?: SourceInfo
}
type PhotoInput = { file: File; index: number; group: number }
type ArchiveEntry = { name: string; data: Blob | string }
/* PLATE v1: 8 字节标记、清单长度和 CRC32（小端），UTF-8 清单，顺序原片。
 * 校验和仅检测损坏，不证明来源或标定可靠。按数据读写，绝不运行清单内容。 */
export const PlateProject = (function () {
  "use strict"
  const MiB = 1048576,
    LIMIT = 1024 * MiB,
    MANIFEST = 16 * MiB,
    MAX_ROWS = 500
  const utf8 = new TextEncoder(),
    magic = utf8.encode("PLATE01\n")
  function check(ok: unknown, msg = "项目结构无效"): asserts ok {
    if (!ok) throw new Error(msg)
  }
  const record = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype
  const num = (v: unknown, max = 1e7): v is number =>
    typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max
  const id = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 1e9
  const point = (v: unknown): v is [number, number] =>
    Array.isArray(v) && v.length === 2 && v.every((n) => num(n))
  const list = (v: unknown, max: number): v is unknown[] => Array.isArray(v) && v.length <= max
  const cols =
    "index group primary excluded edited saved state settings sheetDraft sheetCopy coordVersion isolatedCopy snapshot frame res sheets H cam dist imgW imgH fusion fusionPlan plan plans transform transforms registration controlPoints anchors pairs alignment manualTransform manualPairs replacements".split(
      " ",
    )
  const forbidden = new Set(["__proto__", "prototype", "constructor", "toJSON"])
  function copy(v: unknown, budget: Budget, depth = 0): Data {
    check(depth <= 32 && --budget.nodes >= 0, "项目数据太深或过多")
    if (v === null || typeof v === "boolean") return v
    if (typeof v === "string") {
      check(
        v.length <= 65536 && (budget.chars -= v.length) >= 0 && !/^(data|javascript|blob):/i.test(v.trim()),
        "项目文本无效",
      )
      return v
    }
    if (typeof v === "number") {
      check(Number.isFinite(v), "无效数值")
      return v
    }
    if (Array.isArray(v)) {
      check(v.length <= 50000)
      return v.map((x) => copy(x, budget, depth + 1))
    }
    check(record(v), "仅允许普通数据对象")
    const o: DataRecord = {}
    for (const k of Object.keys(v)) {
      check(k.length <= 128 && !forbidden.has(k) && !/[\x00-\x1f]/.test(k), "项目字段非法")
      const d = Object.getOwnPropertyDescriptor(v, k)
      check(d && "value" in d, "无效属性")
      if (d.value !== undefined) o[k] = copy(d.value, budget, depth + 1)
    }
    if ("cos" in o || "sin" in o)
      check(
        num(o.cos, 1.001) &&
          num(o.sin, 1.001) &&
          Math.abs(Math.hypot(o.cos, o.sin) - 1) < 1e-5 &&
          num(o.tx) &&
          num(o.ty),
        "刚性变换无效",
      )
    return o
  }
  function edge(e: unknown) {
    return list(e, 2) && e.length === 2 && e.every(point)
  }
  function matrix(m: unknown) {
    check(
      list(m, 3) &&
        m.length === 3 &&
        m.every((row) => list(row, 3) && row.length === 3 && row.every((n) => num(n, 1e12))),
      "无效投影矩阵",
    )
    const [[a, b, c], [d, e, f], [g, h, i]] = m as number[][]
    check(a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g) !== 0, "退化投影矩阵")
  }
  function geometry(s: unknown) {
    check(record(s) && record(s.auto) && record(s.segments), "缺少几何快照")
    check(
      Object.keys(s).every((k) =>
        [
          "auto",
          "segments",
          "crop",
          "theta",
          "active",
          "activeLayer",
          "layers",
          "cropOnly",
          "viewCenter",
          "scale",
        ].includes(k),
      ),
      "未知快照字段",
    )
    for (const k of ["inner", "outer"]) {
      check(list(s.auto[k], 10000) && s.auto[k].every(edge), "无效自动线段")
      check(
        list(s.segments[k], 10000) &&
          s.segments[k].every(
            (a) =>
              record(a) &&
              list(a.points, 10000) &&
              a.points.length >= 2 &&
              a.points.every(point) &&
              (a.closed === undefined || typeof a.closed === "boolean"),
          ),
        "无效手绘线段",
      )
    }
    const audit = s.auto.audit
    if (audit != null) {
      check(
        record(audit) &&
          typeof audit.key === "string" &&
          list(audit.checks, 4096) &&
          [audit.sx, audit.sy].every((v) => num(v, 2) && v >= 0.5),
        "外框核对参数无效",
      )
      if (audit.locked != null)
        check(
          list(audit.locked, 4096) &&
            audit.locked.every((k) => typeof k === "string" && /^[0-9]{1,3}:[0-9]{1,3}$/.test(k)),
          "校准记录损坏",
        )
      if (audit.applied != null) check(typeof audit.applied === "boolean", "校正记录损坏")
      const ids = new Set<string>()
      for (const item of audit.checks) {
        check(
          record(item) &&
            id(item.a) &&
            id(item.b) &&
            item.a < 512 &&
            item.b < 512 &&
            item.a !== item.b &&
            num(item.mm) &&
            item.mm > 0 &&
            (item.use === "fit" || item.use === "check"),
          "实测距离无效",
        )
        const key = [item.a, item.b].sort().join(":")
        check(!ids.has(key), "同一距离不可重复使用")
        ids.add(key)
      }
    }
    const size = s.auto.sizeMm
    check(size == null || (point(size) && size.every((n) => n > 0)))
    if (s.crop != null)
      check(
        list(s.crop, 4) &&
          s.crop.length === 4 &&
          s.crop.every((n) => num(n)) &&
          s.crop[2] > s.crop[0] &&
          s.crop[3] > s.crop[1],
      )
    if (s.theta !== undefined) check(num(s.theta))
    if (s.active !== undefined) check(list(s.active, 10000) && s.active.every(point))
    if (s.activeLayer != null)
      check(typeof s.activeLayer === "string" && ["inner", "outer"].includes(s.activeLayer))
    if (s.layers != null)
      check(record(s.layers) && Object.values(s.layers).every((n) => typeof n === "boolean"))
    if (s.viewCenter != null) check(point(s.viewCenter))
    if (s.scale != null) check(num(s.scale) && s.scale > 0)
    if (s.cropOnly != null) check(typeof s.cropOnly === "boolean")
  }
  function rowData(
    row: unknown,
    budget: Budget,
    indices: Set<number>,
    primaries: Set<number>,
  ): ProjectRecord {
    check(record(row))
    const r: Record<string, unknown> = {}
    for (const k of cols) if (Object.hasOwn(row, k) && row[k] !== undefined) r[k] = copy(row[k], budget)
    check(id(r.index) && id(r.group) && !indices.has(r.index), "照片序号无效或重复")
    indices.add(r.index)
    for (const k of ["primary", "excluded", "edited", "saved"]) if (k in r) check(typeof r[k] === "boolean")
    if (r.primary) {
      check(!r.excluded && !primaries.has(r.group), "主图状态冲突")
      primaries.add(r.group)
    }
    if (r.state != null)
      check(
        typeof r.state === "string" &&
          [
            "none",
            "high",
            "medium",
            "unknown",
            "failed",
            "cancelled",
            "pending",
            "running",
            "ok",
            "ready",
          ].includes(r.state),
      )
    if ("isolatedCopy" in r) check(r.isolatedCopy === true, "副本隔离标记无效")
    if (r.sheetCopy !== undefined) r.isolatedCopy = true
    if ("sheetDraft" in r) {
      const draft = r.sheetDraft
      check(
        record(draft) &&
          Object.keys(draft).length === 4 &&
          draft.version === 1 &&
          draft.applied === false &&
          (draft.format === "A3" || draft.format === "A4") &&
          list(draft.sheets, 5) &&
          draft.sheets.length >= 2,
        "逐纸记录版本、版式或状态无效",
      )
      const [w, h] = draft.format === "A4" ? [150, 235] : [197, 300],
        roles = new Set<string>()
      for (const s of draft.sheets) {
        check(
          record(s) &&
            Object.keys(s).length === 3 &&
            typeof s.role === "string" &&
            ["TL", "TR", "BL", "BR", "C"].includes(s.role) &&
            !roles.has(s.role) &&
            num(s.xMm, 1000) &&
            num(s.yMm, 1000) &&
            s.xMm >= 1 &&
            s.yMm >= 1 &&
            Math.abs(s.yMm / h / (s.xMm / w) - 1) <= 0.1,
          "逐纸记录编号重复或中心距无效",
        )
        roles.add(s.role)
      }
    }
    if (r.coordVersion != null) {
      const v = r.coordVersion
      check(
        record(v) &&
          Object.keys(v).length === 3 &&
          v.version === 1 &&
          v.kind === "sheet-measured" &&
          typeof v.id === "string" &&
          /^[0-9a-f]{16}$/.test(v.id) &&
          r.sheetCopy != null &&
          r.sheetDraft != null &&
          r.snapshot != null,
        "坐标版本记录无效",
      )
    }
    if ("sheetCopy" in r) {
      const v = r.sheetCopy
      check(
        record(v) &&
          Object.keys(v).length === 4 &&
          v.version === 1 &&
          v.width === r.imgW &&
          v.height === r.imgH &&
          typeof v.width === "number" &&
          typeof v.height === "number" &&
          Number.isInteger(v.width) &&
          Number.isInteger(v.height) &&
          v.width > 0 &&
          v.height > 0 &&
          r.sheetDraft &&
          r.snapshot &&
          list(v.lines, 4) &&
          v.lines.length >= 2,
        "校正副本需要原图尺寸、图纸和核对线",
      )
      const { width, height } = v
      for (const line of v.lines) {
        check(
          record(line) &&
            Object.keys(line).length === 4 &&
            point(line.a) &&
            point(line.b) &&
            point(line.radii) &&
            line.radii.every((n) => n >= 1) &&
            num(line.mm) &&
            line.mm >= 0.001,
          "副本核对线无效",
        )
        check(
          [line.a, line.b].every(([x, y]) => x >= 0 && x < width && y >= 0 && y < height) &&
            Math.hypot(line.a[0] - line.b[0], line.a[1] - line.b[1]) >= 3,
          "副本核对点越界或重合",
        )
      }
    }
    if (r.snapshot != null) geometry(r.snapshot)
    if (r.settings != null) {
      const s = r.settings
      check(record(s))
      if (s.mode != null)
        check(
          typeof s.mode === "string" &&
            (["auto", "a4", "native"].includes(s.mode) ||
              (/^measured:[0-9.]+(?::[0-9.]+)?$/.test(s.mode) &&
                s.mode
                  .split(":")
                  .slice(1)
                  .every((x) => Number(x) >= 1 && Number(x) <= 1000))),
          "无效标定尺度",
        )
      if (s.profile != null) {
        const p = s.profile
        check(
          record(p) &&
            ["width", "height", "fx", "fy", "cx", "cy", "k1", "k2", "p1", "p2"].every((k) => num(p[k], 1e6)),
          "相机配置无效",
        )
      }
      if (s.manual != null) check(typeof s.manual === "boolean")
      for (const k of ["focal", "thickness"])
        if (s[k] != null) check(["string", "number"].includes(typeof s[k]) && num(Number(s[k])))
    }
    if (r.frame != null) check(typeof r.frame === "string")
    if (r.transform != null) check(record(r.transform) && num(r.transform.cos) && num(r.transform.sin))
    if (r.H != null) matrix(r.H)
    if (r.sheets != null)
      check(list(r.sheets, 64) && r.sheets.every((q) => list(q, 4) && q.length === 4 && q.every(point)))
    if (r.imgW != null || r.imgH != null)
      check(
        id(r.imgW) &&
          id(r.imgH) &&
          [r.imgW, r.imgH].every((n) => id(n) && n > 0 && n <= 32768) &&
          r.imgW * r.imgH <= 100000000,
        "图片尺寸太大",
      )
    if (r.cam != null)
      check(
        record(r.cam) &&
          num(r.cam.fx) &&
          num(r.cam.fy) &&
          [r.cam.fx, r.cam.fy, r.cam.cx, r.cam.cy].every((n) => num(n)) &&
          r.cam.fx > 0 &&
          r.cam.fy > 0,
      )
    const dist = r.dist
    if (dist != null)
      check(record(dist) && ["k1", "k2", "p1", "p2"].every((k) => !(k in dist) || num(dist[k])))
    if (r.res != null) {
      check(record(r.res))
      if (r.res.markers != null)
        check(
          list(r.res.markers, 512) &&
            r.res.markers.every(
              (m) =>
                record(m) &&
                id(m.id) &&
                list(m.corners_px, 4) &&
                m.corners_px.length === 4 &&
                m.corners_px.every(point),
            ),
        )
      for (const sol of [r.res.multitarget, record(r.res.selfcal) ? r.res.selfcal.solution : undefined])
        if (sol != null) {
          check(record(sol))
          if (sol.plane_to_image != null) matrix(sol.plane_to_image)
          if (sol.sheets != null)
            check(
              list(sol.sheets, 64) &&
                sol.sheets.every((t) => record(t) && (!t.translation_mm || point(t.translation_mm))),
            )
        }
    }
    return r as ProjectRecord
  }
  const table = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0)
    return n
  })
  function crc(data: Uint8Array, x = 0) {
    x = ~x
    for (const b of data) x = (x >>> 8) ^ table[(x ^ b) & 255]
    return ~x >>> 0
  }
  async function checksum(file: Blob) {
    let x = 0
    for (let off = 0; off < file.size; off += MiB)
      x = crc(new Uint8Array(await file.slice(off, off + MiB).arrayBuffer()), x)
    return x
  }
  function filename(s: unknown): asserts s is string {
    check(
      typeof s === "string" &&
        s.trim() &&
        utf8.encode(s).length <= 255 &&
        !/[\x00-\x1f\x7f<>:"|?*\/\\\u202a-\u202e\u2066-\u2069]/.test(s) &&
        !/[. ]$/.test(s) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])([.]|$)/i.test(s),
      "不安全的文件名",
    )
  }
  async function mime(blob: Blob) {
    check(blob instanceof Blob && blob.size > 0 && blob.size <= 80 * MiB, "原片大小无效或超过 80 MiB")
    const a = new Uint8Array(await blob.slice(0, 32).arrayBuffer())
    const starts = (...bytes: number[]) => bytes.every((v, i) => a[i] === v)
    if (starts(255, 216, 255)) return "image/jpeg"
    if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return "image/png"
    if (starts(66, 77)) return "image/bmp"
    if (starts(82, 73, 70, 70) && String.fromCharCode(...a.slice(8, 12)) === "WEBP") return "image/webp"
    if (starts(71, 73, 70, 56)) return "image/gif"
    throw Error("原片不是支持的 JPG、PNG、WebP、BMP 或 GIF")
  }
  function manifest(rows: unknown, meta: unknown) {
    check(list(rows, MAX_ROWS) && rows.length > 0 && record(meta), "项目须包含 1–500 张照片和有效参数")
    const budget = { nodes: 600000, chars: MANIFEST },
      seen = new Set<number>(),
      heads = new Set<number>()
    const safe = copy(meta, budget)
    check(record(safe))
    for (const k of ["target", "tolerance", "toleranceMm"])
      if (k in safe) {
        const value = safe[k]
        check(num(value, 10000) && value > 0, "无效误差目标")
      }
    return { meta: safe, rows: rows.map((row) => rowData(row, budget, seen, heads)) }
  }
  async function pack(rows: PhotoInput[], meta: Record<string, unknown> = {}) {
    const doc = manifest(rows, meta),
      files = rows.map((r) => r.file)
    let total = 16
    for (const file of files) {
      check(file instanceof Blob, "缺少原片")
      filename(file.name)
      total += file.size
      check(total <= LIMIT, "项目超过 1 GiB")
    }
    for (const [i, f] of files.entries()) {
      doc.rows[i].source = {
        name: f.name,
        size: f.size,
        mtime: f.lastModified || 0,
        type: await mime(f),
        crc: await checksum(f),
      }
    }
    const bytes = utf8.encode(JSON.stringify(doc))
    check(bytes.length <= MANIFEST && total + bytes.length <= LIMIT, "项目或清单过大")
    const h = new DataView(new ArrayBuffer(16))
    new Uint8Array(h.buffer).set(magic)
    h.setUint32(8, bytes.length, true)
    h.setUint32(12, crc(bytes), true)
    return new Blob([h, bytes, ...files], { type: "application/octet-stream" })
  }
  async function unpack(file: Blob) {
    check(file instanceof Blob && file.size >= 16 && file.size <= LIMIT, "项目大小无效")
    const h = new DataView(await file.slice(0, 16).arrayBuffer())
    check(
      magic.every((v, i) => h.getUint8(i) === v),
      "未知项目格式或版本",
    )
    const n = h.getUint32(8, true)
    let start = 16 + n
    check(n > 0 && n <= MANIFEST && start <= file.size, "项目清单长度无效")
    const bytes = new Uint8Array(await file.slice(16, start).arrayBuffer())
    check(crc(bytes) === h.getUint32(12, true), "项目清单损坏")
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    check(record(data) && list(data.rows, MAX_ROWS))
    const doc = manifest(data.rows, data.meta)
    for (const [i, r] of doc.rows.entries()) {
      const row = data.rows[i]
      check(record(row))
      const s = row.source
      check(record(s))
      filename(s.name)
      check(
        id(s.size) &&
          s.size > 0 &&
          s.size <= 80 * MiB &&
          start + s.size <= file.size &&
          typeof s.mtime === "number" &&
          Number.isSafeInteger(s.mtime),
        "原片长度或时间无效",
      )
      const blob = file.slice(start, start + s.size)
      start += s.size
      check(
        typeof s.type === "string" && s.type === (await mime(blob)) && s.crc === (await checksum(blob)),
        "原片类型不符或数据损坏",
      )
      r.file = new File([blob], s.name, { type: s.type, lastModified: s.mtime })
    }
    check(start === file.size, "项目包含多余数据")
    return doc
  }
  // 标准 ZIP32：UTF-8 路径、STORE，无压缩及数据描述符。
  async function zip(entries: ArchiveEntry[]) {
    check(list(entries, 4096) && entries.length > 0, "ZIP 条目数无效")
    const parts: BlobPart[] = [],
      central: BlobPart[] = [],
      seen = new Set<string>()
    let offset = 0,
      cdSize = 0
    for (const entry of entries) {
      check(record(entry) && typeof entry.name === "string" && entry.name.length <= 512)
      const { name, data } = entry
      name.split("/").forEach(filename)
      const key = name.normalize("NFC").toLowerCase()
      check(!seen.has(key), "ZIP 文件重名")
      seen.add(key)
      check(data instanceof Blob || typeof data === "string", "ZIP 数据必须是 Blob 或字符串")
      const blob = typeof data === "string" ? new Blob([data]) : data,
        bytes = utf8.encode(name)
      const next = offset + 30 + bytes.length + blob.size
      cdSize += 46 + bytes.length
      check(next + cdSize + 22 <= LIMIT, "ZIP 超过 1 GiB")
      const local = new DataView(new ArrayBuffer(30)),
        cd = new DataView(new ArrayBuffer(46))
      local.setUint32(0, 0x04034b50, true)
      local.setUint16(4, 20, true)
      local.setUint16(6, 0x800, true)
      local.setUint16(12, 33, true)
      local.setUint32(14, await checksum(blob), true)
      local.setUint32(18, blob.size, true)
      local.setUint32(22, blob.size, true)
      local.setUint16(26, bytes.length, true)
      cd.setUint32(0, 0x02014b50, true)
      cd.setUint16(4, 20, true)
      new Uint8Array(cd.buffer, 6, 26).set(new Uint8Array(local.buffer, 4))
      cd.setUint32(42, offset, true)
      parts.push(local, bytes, blob)
      central.push(cd, bytes)
      offset = next
    }
    const end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true)
    end.setUint16(8, entries.length, true)
    end.setUint16(10, entries.length, true)
    end.setUint32(12, cdSize, true)
    end.setUint32(16, offset, true)
    return new Blob([...parts, ...central, end], { type: "application/zip" })
  }
  return Object.freeze({ pack, unpack, zip })
})()
Object.assign(typeof window === "undefined" ? globalThis : window, { PlateProject })
