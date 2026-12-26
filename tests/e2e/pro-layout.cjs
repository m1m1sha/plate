// 实验版标靶：不改变生产版标记、页边距、角色或中心距。坐标单位为毫米。
const { PlateTargets } = globalThis;
function layout(fmt, kind) {
  if (
    !["A3", "A4"].includes(fmt) ||
    !["plain", "sparse", "grid"].includes(kind)
  )
    throw Error("未知版式");
  const {
    page_w_mm: w,
    page_h_mm: h,
    margin_mm: [mx, my],
    marker_side_mm: s,
  } = PlateTargets.formats[fmt];
  const step = fmt === "A4" ? 17 : 24,
    r = step / 2,
    points = [],
    blocks = [];
  const add = (x, y) => blocks.push(`<path d="M${x} ${y}h${r}v${r}h-${r}Z"/>`);
  if (kind !== "plain")
    for (let j = -2; j <= 2; j++)
      for (let i = -2; i <= 2; i++) {
        const x = w / 2 + 2 * i * step,
          y = h / 2 + 2 * j * step;
        if (
          Math.min(x, w - x) - r < mx + s + 10 &&
          Math.min(y, h - y) - r < my + s + 10
        )
          throw Error("标记净空不足");
        points.push([x, y]);
        add(x - r, y - r);
        add(x, y);
        if (kind === "grid") {
          if (i < 2) {
            add(x + r, y - r);
            add(x + 2 * r, y);
          }
          if (j < 2) {
            add(x - r, y + r);
            add(x, y + 2 * r);
            if (i < 2) {
              add(x + r, y + r);
              add(x + 2 * r, y + 2 * r);
            }
          }
        }
      }
  const plain = PlateTargets.svg(fmt);
  return {
    w,
    h,
    r,
    points,
    svg:
      kind === "plain"
        ? plain
        : plain.replace(
            "</svg>",
            `<g fill="black">${blocks.join("")}</g></svg>`,
          ),
  };
}
module.exports = { layout };
