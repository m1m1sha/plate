import { renderToStaticMarkup } from "react-dom/server"
import { DraftingCompass, FolderOpen, LockKeyhole, Ruler } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Alert } from "@/components/ui/alert"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Separator } from "@/components/ui/separator"
import { Inspector } from "./Inspector"
import { Workbench } from "./Workbench"

// 动态列表及融合工具使用与页面相同的 shadcn 源组件，无须在浏览器运行 React。
function Prototypes() {
  return (
    <template id="ui-prototypes">
      <Button type="button" size="sm" variant="outline" data-proto="button" />
      <Button type="button" size="sm" data-proto="primary" />
      <Button type="button" size="sm" variant="ghost" data-proto="ghost" />
      <Badge variant="secondary" data-proto="badge" />
      <Card data-proto="article" />
      <Input data-proto="input" />
      <Alert data-proto="alert" />
      <NativeSelect data-proto="select" size="sm" className="appearance-auto pr-2" />
    </template>
  )
}

function Page({ version }: { version: string }) {
  return (
    <>
      <header className="sitebar">
        <div className="sitebar-inner">
          <span className="brand-mark">
            <DraftingCompass aria-hidden="true" />
          </span>
          <strong className="tracking-widest">PLATE</strong>
          <Separator orientation="vertical" className="mx-1 h-5" />
          <h1 className="truncate text-sm font-semibold">模板制图工作台</h1>
          <div className="ml-auto flex items-center gap-3">
            <span className="privacy">
              <LockKeyhole aria-hidden="true" /> 本机处理
            </span>
            <Button type="button" variant="outline" size="sm" id="projectOpenStart">
              <FolderOpen data-icon="inline-start" />
              打开项目
            </Button>
          </div>
        </div>
      </header>
      <main className="page">
        <section className="intro">
          <h2>从样板照片生成图纸</h2>
          <p>导入带标靶的照片，核对摊平后的轮廓与内线，再导出 DXF 或 PNG。</p>
        </section>
        <div className="shell">
          <aside id="batchReview" hidden aria-label="批量复核" />
          <Inspector />
          <Workbench />
        </div>
        <footer className="footnote">
          <Ruler aria-hidden="true" />
          <span id="plateVersion">PLATE v{version}</span> · 尺寸单位为毫米。加工前请用独立实测尺寸复核比例。
        </footer>
      </main>
      <Prototypes />
    </>
  )
}
export const renderPlate = (version: string) => renderToStaticMarkup(<Page version={version} />)
