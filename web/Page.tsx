import { renderToStaticMarkup } from "react-dom/server"
import { Camera, DraftingCompass, FolderOpen, LockKeyhole, Ruler } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Alert } from "@/components/ui/alert"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Separator } from "@/components/ui/separator"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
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

function CameraPanel() {
  return (
    <dialog id="cameraPanel" aria-labelledby="cameraTitle" aria-describedby="cameraLimits">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold" id="cameraTitle">
          相机标定中心
        </h2>
        <Button type="button" variant="ghost" size="sm" id="cameraClose">
          关闭
        </Button>
      </div>
      <p id="cameraLimits" className="hint">
        默认普通模式，不自动套用。仅用于同设备、同镜头、同焦段、同分辨率与方向的原片。不得裁切、变焦或切换防抖，标定不保证
        0.5 mm 精度。
      </p>
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor="cameraSelect">选择相机配置</FieldLabel>
          <NativeSelect id="cameraSelect">
            <option value="">普通模式 · 不应用配置</option>
          </NativeSelect>
          <FieldDescription id="cameraDetails" />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" id="cameraApply">
            应用选择
          </Button>
          <Button type="button" size="sm" variant="outline" id="cameraImport">
            导入配置
          </Button>
          <Input type="file" hidden id="cameraImportFile" accept=".platecam" aria-label="相机配置文件" />
          <Button type="button" size="sm" variant="outline" id="cameraExport" disabled>
            导出配置
          </Button>
          <Button type="button" size="sm" variant="outline" id="cameraDelete" disabled>
            删除配置
          </Button>
        </div>
        <Separator />
        <Field>
          <FieldLabel htmlFor="cameraName">新建配置 · 设备与拍摄模式</FieldLabel>
          <Input id="cameraName" maxLength={60} placeholder="例如：手机主摄 1× 横拍 12MP" />
        </Field>
        <Field>
          <FieldLabel htmlFor="cameraFrames">多姿态标定照片</FieldLabel>
          <FieldDescription>
            同一张平整的 A4 或 A3 原尺寸标靶，完整拍到四个角标。建议拍 12–20
            张，改变倾角并覆盖中央、四边及四角；另留独立样本验证。核对时请使用未参与标定的实物尺寸。
          </FieldDescription>
          <Input id="cameraFrames" type="file" accept="image/*" multiple />
        </Field>
        <progress hidden id="cameraProgress" aria-label="标定照片处理进度" className="w-full" />
        <div className="flex flex-wrap gap-2">
          <Button id="cameraCalibrate" type="button" size="sm">
            标定并保存配置
          </Button>
          <Button id="cameraStop" type="button" variant="outline" size="sm" hidden>
            停止
          </Button>
        </div>
      </FieldGroup>
      <p className="hint">配置保存在本机浏览器，不含原片。更换浏览器或离线文件前请导出 .platecam 备份。</p>
      <p role="status" id="cameraStatus" className="feedback" />
    </dialog>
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
            <Button
              type="button"
              variant="outline"
              size="sm"
              id="cameraOpen"
              aria-controls="cameraPanel"
              aria-haspopup="dialog"
            >
              <Camera data-icon="inline-start" />
              <span id="cameraMode">相机标定</span>
            </Button>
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
      <CameraPanel />
      <Prototypes />
    </>
  )
}
export const renderPlate = (version: string) => renderToStaticMarkup(<Page version={version} />)
