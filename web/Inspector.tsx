import {
  Camera,
  ChevronDown,
  CloudUpload,
  ImagePlus,
  Focus,
  Printer,
  ScanLine,
  SlidersHorizontal,
  Target,
} from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"

function PhotoImport() {
  return (
    <Card className="photo-card" role="region" aria-labelledby="photoTitle">
      <CardHeader>
        <CardTitle id="photoTitle" role="heading" aria-level={2}>
          <Camera aria-hidden="true" />
          导入照片
        </CardTitle>
        <CardDescription>单张直接测量，不用先填参数。多张照片进入批量复核。</CardDescription>
        <CardAction>
          <Badge variant="secondary" id="wasmPill" className="pill info" role="status">
            WASM：未初始化
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Empty
          id="dropzone"
          className="dropzone"
          tabIndex={0}
          role="button"
          aria-label="拖入照片或点击选择图片，可多选"
          aria-controls="photoInput"
        >
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CloudUpload aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>拖入照片，或点击选择</EmptyTitle>
            <EmptyDescription>JPG、PNG、WebP · 每张不超过 80 MB</EmptyDescription>
          </EmptyHeader>
          <Button asChild size="sm">
            <span>
              <ImagePlus data-icon="inline-start" aria-hidden="true" />
              选照片开始测量
            </span>
          </Button>
        </Empty>
        <Input hidden multiple type="file" id="photoInput" accept="image/*" aria-label="选择一张或多张照片" />
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer font-medium text-foreground">
            多图精测、高清去靶，怎么拍？
          </summary>
          <p className="mt-2">
            <strong>精确测量：</strong>
            样板和标靶保持不动，换角度拍摄。可一次选多张，识别后只把同一样板的照片合组。
          </p>
          <p className="mt-2">
            <strong>高清复制：</strong>
            固定手机和样板，先拍带靶图，再移走靶纸补拍。先导入带靶图，再点「固定机位无靶补拍」。
          </p>
          <p className="mt-2">
            如果要换角度，每张都要拍到标靶。移动靶纸露出遮挡处，保留共同纹理，合组后点「高清复制」。
          </p>
        </details>
        <p className="feedback" id="photoFeedback" role="status" aria-live="polite" />
        <div className="photo-row" id="photoRow" hidden>
          <figure className="photo-thumb">
            <img id="photoThumb" alt="当前原始照片" />
            <figcaption className="cap" id="photoCap" />
          </figure>
          <div id="resultCard" hidden>
            <div className="inspection-heading">
              <ScanLine aria-hidden="true" />
              <h3>识别结果</h3>
              <Badge id="resultBadge" variant="secondary" className="pill">
                —
              </Badge>
            </div>
            <p id="resultBrief" role="status" aria-atomic="true" />
            <p id="precisionSummary" aria-live="polite" />
            <details id="dimensionCheck" hidden className="rounded-lg border p-3">
              <summary className="flex items-center justify-between text-sm font-medium">
                几何尺寸与校正
                <ChevronDown className="fold-icon size-4" aria-hidden="true" />
              </summary>
              <div id="dimensionPanel" />
              <div id="outlineMount" className="mt-3 flex flex-col gap-3" />
            </details>
            <details id="resultDetails">
              <summary>
                识别详情与精度说明
                <ChevronDown className="fold-icon" aria-hidden="true" />
              </summary>
              <div className="messages" id="photoMessages" />
              <div className="result-grid" id="resultGrid" />
              <p className="hint" id="resultNote" />
            </details>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

function PaperSettings() {
  return (
    <Card className="paper-card">
      <details id="paperSection" className="inspector-fold">
        <summary>
          <Target aria-hidden="true" />
          纸张规格与更多标靶
          <ChevronDown className="fold-icon" aria-hidden="true" />
        </summary>
        <CardContent className="flex flex-col gap-4">
          <FieldSet className="gap-2">
            <FieldLegend className="sr-only">标靶纸张规格</FieldLegend>
            <div className="paper-options" role="radiogroup" aria-label="标靶纸张规格">
              {(["A4", "A3"] as const).map((fmt) => (
                <label className="paper-choice" key={fmt} htmlFor={`fmt${fmt}`}>
                  <input
                    type="radio"
                    name="paperFmt"
                    id={`fmt${fmt}`}
                    value={fmt}
                    defaultChecked={fmt === "A4"}
                  />
                  <strong>{fmt}</strong>
                  <span>{fmt === "A4" ? "210 × 297" : "297 × 420"} mm</span>
                  <span className="hint" id={`meta${fmt}`} />
                </label>
              ))}
            </div>
          </FieldSet>
          <p className="hint" id="currentSpecLine" />
          <div className="target-info">
            <figure>
              <img id="targetPreview" alt="四角标整纸标靶黑白预览" />
              <figcaption className="cap" id="previewCap" />
            </figure>
            <div className="flex min-w-0 flex-col gap-3">
              <dl className="paper-data">
                <div>
                  <dt>纸面尺寸</dt>
                  <dd id="mPage" />
                </div>
                <div>
                  <dt>角标边长</dt>
                  <dd id="mMarker" />
                </div>
                <div>
                  <dt>角标中心距</dt>
                  <dd id="mSpan" />
                </div>
              </dl>
              <div className="download-group">
                <ButtonGroup aria-label="下载标靶" className="w-full">
                  <Button asChild className="min-w-0 flex-1">
                    <a id="downloadSinglePdf" href="#" download>
                      下载单布靶 PDF
                    </a>
                  </Button>
                  <Button
                    type="button"
                    id="moreDownloads"
                    size="icon"
                    aria-controls="downloadMenu"
                    aria-expanded="false"
                    aria-label="更多下载选项"
                  >
                    <ChevronDown aria-hidden="true" />
                  </Button>
                </ButtonGroup>
                <div id="downloadMenu" hidden>
                  <Button asChild variant="ghost">
                    <a id="downloadPdf" href="#" download>
                      多标靶套 PDF
                    </a>
                  </Button>
                  <Button asChild variant="ghost">
                    <a id="downloadSvg" href="#" download>
                      单页 SVG
                    </a>
                  </Button>
                </div>
              </div>
              <p className="hint" id="specSaveHint">
                自动记住纸张规格。展开下载选项可获取多标靶 PDF 和单页 SVG。
              </p>
            </div>
          </div>
          <Alert role="note" className="print-tips">
            <Printer aria-hidden="true" />
            <AlertTitle>打印与贴纸要点</AlertTitle>
            <AlertDescription>
              <ul className="flex flex-col gap-1">
                <li>
                  白纸黑标，单面打印。选择 <strong>100% 实际大小</strong>，关闭“适合页面”。
                </li>
                <li>复测中心距：A4 为 150 × 235 mm，A3 为 197 × 300 mm，偏差 ≤0.5 mm。</li>
                <li>薄胶压实四角，纸和胶合计推荐 ≤0.20 mm，硬上限 0.44 mm。标靶与待测线必须共面。</li>
                <li>单靶使用 TL 页；大板或需复核时使用 S4 四页，确保四角标靶完整入镜。</li>
              </ul>
            </AlertDescription>
          </Alert>
        </CardContent>
      </details>
      <Separator />
      <p className="px-5 pt-4 text-sm">
        还没有标靶？下载后按 <strong>100% 实际大小</strong> 打印，不要选“适合页面”。
      </p>
      <div className="paper-shortcut">
        <Badge variant="secondary" id="specBadge" className="pill ok">
          默认 A4 单布靶
        </Badge>
        <Button asChild variant="outline" size="sm">
          <a id="quickDownload" href="#" download>
            下载 A4 单布靶 PDF
          </a>
        </Button>
      </div>
    </Card>
  )
}

function CameraSettings() {
  return (
    <Card className="camera-card">
      <details id="advancedSection" className="inspector-fold">
        <summary>
          <SlidersHorizontal aria-hidden="true" />
          高级参数 · 厚度与焦距
          <ChevronDown className="fold-icon" aria-hidden="true" />
        </summary>
        <CardContent>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="thicknessMm">标靶厚度（纸 + 胶，mm）</FieldLabel>
              <Input
                id="thicknessMm"
                name="thicknessMm"
                type="number"
                inputMode="decimal"
                min="0.001"
                max="0.999"
                step="0.001"
                defaultValue="0.20"
                aria-describedby="thicknessHelp thicknessFeedback"
              />
              <Badge variant="secondary" className="pill ok" id="thicknessPill">
                符合推荐 ≤0.20 mm
              </Badge>
              <FieldDescription id="thicknessHelp">
                请输入大于 0、小于 1 的实测值。纸厚 0.20 mm 时，垫高误差约 0.23 mm。
              </FieldDescription>
              <p id="thicknessFeedback" className="feedback" role="status" aria-live="polite" />
            </Field>
            <Field>
              <FieldLabel htmlFor="focalPx">
                <Focus aria-hidden="true" />
                像素焦距（px）
              </FieldLabel>
              <Input
                id="focalPx"
                name="focalPx"
                type="number"
                inputMode="decimal"
                min="100"
                max="20000"
                step="any"
                placeholder="读取 EXIF 或手动填写"
                aria-describedby="focalHelp focalSource"
              />
              <Badge variant="secondary" className="pill info" id="focalSource">
                上传后自动计算
              </Badge>
              <FieldDescription id="focalHelp">
                优先使用 EXIF 等效焦距；缺失时按图宽的 0.77 倍估算。S4 自标定仍需独立核对尺寸。
              </FieldDescription>
            </Field>
          </FieldGroup>
        </CardContent>
      </details>
    </Card>
  )
}

export function Inspector() {
  return (
    <div className="main-col" role="complementary" aria-label="照片与标靶">
      <PhotoImport />
      <PaperSettings />
      <CameraSettings />
    </div>
  )
}
