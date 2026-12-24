// 在现有原生控制器接线前，提供由 React 在构建阶段渲染的组件原型。
;(function () {
  "use strict"
  const templates = document.querySelector<HTMLTemplateElement>("#ui-prototypes")!.content
  const prototypes = new Map<string, HTMLElement>()
  for (const node of templates.querySelectorAll<HTMLElement>("[data-proto]")) {
    const key = node.dataset.proto!
    node.removeAttribute("data-proto")
    if (key === "article") {
      const item = document.createElement("article")
      for (const attr of node.attributes) item.setAttribute(attr.name, attr.value)
      prototypes.set(key, item)
    } else prototypes.set(key, node)
  }
  function create(kind: "ghost" | "primary" | "button"): HTMLButtonElement
  function create(kind: string): HTMLElement
  function create(kind: string) {
    const base = prototypes.get(kind)
    if (!base) throw new Error("未知组件: " + kind)
    return base.cloneNode(true) as HTMLElement
  }
  window.PlateUI = Object.freeze({ create })
})()
