import type { Drawing, Point, Segment, Path } from "./geometry"
/* ASCII DXF R12 (AC1009) 导出：毫米单位，按图层分色 */
;(function () {
  "use strict"

  type Layer = keyof typeof LAYERS
  const LAYERS = {
    AUTO_OUTER: { color: 1, name: "AUTO_OUTER" },
    AUTO_INNER: { color: 5, name: "AUTO_INNER" },
    OUTER: { color: 1, name: "OUTER" },
    INNER: { color: 5, name: "INNER" },
  }

  function pair(code: number, value: string | number) {
    return String(code) + "\n" + String(value) + "\n"
  }
  function line(x0: number, y0: number, x1: number, y1: number, layer: Layer) {
    var c = (LAYERS[layer] || LAYERS.OUTER).color
    return (
      pair(0, "LINE") +
      pair(8, layer) +
      pair(62, c) +
      pair(10, x0.toFixed(4)) +
      pair(20, y0.toFixed(4)) +
      pair(30, 0.0) +
      pair(11, x1.toFixed(4)) +
      pair(21, y1.toFixed(4)) +
      pair(31, 0.0)
    )
  }
  function build(wb: Drawing) {
    var out = ""
    out += pair(0, "SECTION") + pair(2, "HEADER")
    out += pair(9, "$ACADVER") + pair(1, "AC1009")
    out += pair(9, "$INSUNITS") + pair(70, 4) // 4 = 毫米
    out += pair(9, "$MEASUREMENT") + pair(70, 1)
    out += pair(0, "ENDSEC")
    out += pair(0, "SECTION") + pair(2, "TABLES")
    out += pair(0, "TABLE") + pair(2, "LTYPE") + pair(70, 1)
    out +=
      pair(0, "LTYPE") +
      pair(2, "CONTINUOUS") +
      pair(70, 0) +
      pair(3, "Solid line") +
      pair(72, 65) +
      pair(73, 0) +
      pair(40, 0.0)
    out += pair(0, "ENDTAB")
    out += pair(0, "TABLE") + pair(2, "LAYER") + pair(70, Object.keys(LAYERS).length)
    Object.keys(LAYERS).forEach(function (k) {
      var L = LAYERS[k as Layer]
      out += pair(0, "LAYER") + pair(2, L.name) + pair(70, 0) + pair(62, L.color) + pair(6, "CONTINUOUS")
    })
    out += pair(0, "ENDTAB")
    out += pair(0, "ENDSEC")
    out += pair(0, "SECTION") + pair(2, "ENTITIES")

    var count = 0,
      seen = new Set()
    // 工作台 y 向下，CAD y 向上。按实际输出精度去除零长度及反向重复边。
    function emit(a: Point, b: Point, layer: Layer) {
      if (![a[0], a[1], b[0], b[1]].every(Number.isFinite)) return
      function key(p: Point) {
        return Math.round(p[0] * 1e4) + "," + Math.round(p[1] * 1e4)
      }
      var u = key(a),
        v = key(b),
        k = u < v ? u + ":" + v : v + ":" + u
      if (u === v || seen.has(k)) return
      seen.add(k)
      out += line(a[0], -a[1], b[0], -b[1], layer)
      count++
    }
    function emitSegs(list: (Segment | Path)[] | undefined, layer: Layer) {
      ;(list || []).forEach(function (s) {
        var pts = Array.isArray(s) ? s : s.points
        if (!pts || pts.length < 2) return
        for (var i = 0; i + 1 < pts.length; i++) {
          emit(pts[i], pts[i + 1], layer)
        }
        if (!Array.isArray(s) && s.closed && pts.length > 2) {
          var a = pts[pts.length - 1],
            b = pts[0]
          emit(a, b, layer)
        }
      })
    }
    emitSegs(wb.auto && wb.auto.outer, "AUTO_OUTER")
    emitSegs(wb.auto && wb.auto.inner, "AUTO_INNER")
    emitSegs(wb.segments && wb.segments.outer, "OUTER")
    emitSegs(wb.segments && wb.segments.inner, "INNER")
    out += pair(0, "ENDSEC") + pair(0, "EOF")
    return { content: out, entities: count }
  }

  window.PlateDxf = { build: build, LAYERS: LAYERS }
})()
