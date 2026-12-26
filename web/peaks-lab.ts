import { resolve } from "node:path"
import type { Plugin } from "vite"
// 仅选择后端模块；两份实现均由 tsc 检查，无源码改写。
export function peaksLab(ui: string, trial: boolean): Plugin {
  return {
    name: "plate-peak-backend",
    enforce: "pre",
    resolveId(id) {
      if (id === "virtual:plate-peaks")
        return resolve(ui, trial ? "lib/peak-session.ts" : "lib/peak-disabled.ts")
    },
  }
}
