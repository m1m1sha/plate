// DICT_4X4_50 的前 16 个码字；高位优先，白色为 1。顺序 BR、BL、TL、TR。
;(function (root) {
  "use strict"
  const codes = [
    0xb532, 0x0f9a, 0x332d, 0x9946, 0x549e, 0x79cd, 0x9e2e, 0xc4f2, 0xfeda, 0xcf56, 0xf991, 0x11a7, 0x0eb7,
    0x2a0f, 0x24b1, 0x263e,
  ]
  const roles = ["TL", "TR", "BL", "BR"]
  const formats = {
    A4: {
      page_w_mm: 210,
      page_h_mm: 297,
      marker_side_mm: 38,
      center_span_mm: [150, 235],
      margin_mm: [11, 12],
    },
    A3: {
      page_w_mm: 297,
      page_h_mm: 420,
      marker_side_mm: 38,
      center_span_mm: [197, 300],
      margin_mm: [31, 41],
    },
  }
  type Paper = keyof typeof formats
  const pt = (x: number) => ((x * 72) / 25.4).toFixed(5)
  function sheet(fmt: Paper, page: number) {
    const g = formats[fmt]
    if (!Object.hasOwn(formats, fmt) || !Number.isInteger(page) || page < 0 || page > 3)
      throw Error("标靶规格或页码无效")
    const {
      page_w_mm: w,
      page_h_mm: h,
      marker_side_mm: s,
      margin_mm: [mx, my],
    } = g
    const rects: [number, number, number][] = []
    for (let i = 0; i < 4; i++) {
      const x = [0, 3].includes(i) ? w - mx - s : mx,
        y = i < 2 ? h - my - s : my,
        code = codes[page * 4 + i]
      for (let r = 0; r < 6; r++)
        for (let c = 0; c < 6; c++) {
          if (r && r < 5 && c && c < 5 && (code >> (15 - 4 * (r - 1) - (c - 1))) & 1) continue
          rects.push([x + (s * c) / 6, y + (s * r) / 6, s / 6])
        }
    }
    const caption = `${fmt} / ${roles[page]} / IDs ${page * 4}-${page * 4 + 3} / 100% / ${g.center_span_mm.join(" x ")} mm`
    return { w, h, rects, caption }
  }
  function svg(fmt: Paper) {
    const { w, h, rects, caption } = sheet(fmt, 0)
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="white"/><path fill="black" d="${rects.map(([x, y, d]) => `M${x} ${y}h${d}v${d}h-${d}Z`).join("")}"/><text x="${w / 2}" y="${h - 5}" text-anchor="middle" font-size="3">${caption}</text></svg>`
  }
  // PDF 全部 ASCII，字符串索引即 xref 字节偏移。每页只做一次填充以消除格缝。
  function pdf(fmt: Paper, multi = false) {
    const count = multi ? 4 : 1,
      objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      ],
      kids = []
    for (let i = 0; i < count; i++) {
      const { w, h, rects, caption } = sheet(fmt, i),
        id = objects.length + 1
      const stream =
        "0 g\n" +
        rects.map(([x, y, d]) => `${pt(x)} ${pt(h - y - d)} ${pt(d)} ${pt(d)} re`).join("\n") +
        `\nf\nBT /F1 9 Tf ${pt(w / 2 - 38)} ${pt(5)} Td (${caption}) Tj ET\n`
      kids.push(`${id} 0 R`)
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pt(w)} ${pt(h)}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
      )
    }
    objects[1] = `<< /Type /Pages /Count ${count} /Kids [${kids.join(" ")}] >>`
    let out = "%PDF-1.4\n",
      refs = "0000000000 65535 f \n"
    objects.forEach((obj, i) => {
      refs += String(out.length).padStart(10, "0") + " 00000 n \n"
      out += `${i + 1} 0 obj\n${obj}\nendobj\n`
    })
    return (
      out +
      `xref\n0 ${objects.length + 1}\n${refs}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`
    )
  }
  root.PlateTargets = Object.freeze({ formats, pdf, svg })
})(globalThis)
