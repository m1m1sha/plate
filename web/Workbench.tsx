import {
  MoveRight,
  ArrowRightToLine,
  GitMerge,
  Scissors,
  Archive,
  BoxSelect,
  ChevronDown,
  Crop,
  Crosshair,
  Download,
  Eraser,
  FileDown,
  FileImage,
  FolderOpen,
  Hand,
  Layers,
  MousePointer2,
  PencilLine,
  Redo2,
  RefreshCw,
  RotateCw,
  Save,
  Scan,
  ScanLine,
  SlidersHorizontal,
  Spline,
  Square,
  Undo2,
} from "lucide-react"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Badge } from "@/components/ui/badge"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Field, FieldGroup, FieldLabel, FieldDescription } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Separator } from "@/components/ui/separator"
import { Kbd } from "@/components/ui/kbd"
import { cn } from "@/lib/utils"

const tools = [
  ["browse", "浏览平移", "1", Hand, "中键或空格加左键平移"],
  ["template", "点选模板", "6", BoxSelect, "点击模板内部提取外框和内线"],
  ["pick", "点选线段", "4", MousePointer2, "选择已有线段，或从附近笔画补线"],
  ["outer", "绘制外框", "2", Square, "连续标注外框"],
  ["inner", "绘制内线", "3", Spline, "连续标注内线"],
  ["edit", "编辑端点", "7", PencilLine, "拖动端点，Esc 取消本次拖动"],
  ["delete", "删除线段", "8", Eraser, "删除选中线段"],
  ["crop", "裁剪视图", "5", Crop, "拖动框选裁剪范围"],
] as const

function Calibration() {
  return (
    <details id="wbCalibration" className="collapsible">
      <summary>
        <SlidersHorizontal aria-hidden="true" />
        高级参数 · 实际用纸与允许误差
        <ChevronDown className="ml-auto" aria-hidden="true" />
      </summary>
      <div className="wb-calibration-grid">
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel htmlFor="printMode">单张标靶实际用纸</FieldLabel>
            <NativeSelect defaultValue="auto" id="printMode" aria-describedby="scaleNote">
              <NativeSelectOption value="auto">自动判断</NativeSelectOption>
              <NativeSelectOption value="a4">A4 纸 · 兼容 A3 版式等比缩印</NativeSelectOption>
              <NativeSelectOption value="native">按识别版式原尺寸（含原版 A3）</NativeSelectOption>
              <NativeSelectOption value="measured">实测中心距 · 单轴或双轴</NativeSelectOption>
            </NativeSelect>
            <FieldDescription id="scaleNote">
              有打印留白时建议实测中心距。调整用纸后请重新标定。
            </FieldDescription>
          </Field>
          <Field hidden id="spanField">
            <FieldLabel htmlFor="printedSpan">上排左右角标中心距（mm）</FieldLabel>
            <Input
              type="number"
              id="printedSpan"
              min="1"
              max="1000"
              step="any"
              placeholder="量取中心到中心"
            />
            <FieldLabel htmlFor="printedSpanY">左侧上下角标中心距（mm，横纵偏差不同时请填写）</FieldLabel>
            <Input
              type="number"
              id="printedSpanY"
              min="1"
              max="1000"
              step="any"
              placeholder="留空时按横向等比校准"
            />
          </Field>
        </FieldGroup>
        <FieldGroup className="precision-bar">
          <Field>
            <FieldLabel htmlFor="toleranceMm">允许最大绝对误差（mm）</FieldLabel>
            <Input
              type="number"
              id="toleranceMm"
              min="0.01"
              max="10000"
              step="0.01"
              defaultValue="2.00"
              aria-describedby="toleranceHint"
            />
            <ButtonGroup aria-label="快速填入误差（毫米）" className="precision-presets">
              {[0.5, 1, 2, 3, 5, 10].map((n) => (
                <Button
                  key={n}
                  type="button"
                  variant="outline"
                  size="sm"
                  data-tolerance={n}
                  aria-pressed={n === 2}
                >
                  {n}
                </Button>
              ))}
            </ButtonGroup>
            <FieldDescription id="toleranceHint" role="status" />
          </Field>
        </FieldGroup>
      </div>
    </details>
  )
}

function Options() {
  return (
    <CardFooter className="wb-options flex-col items-stretch gap-3 border-t px-4">
      <div className="tool-group" role="group" aria-label="编辑操作">
        <span className="tool-label">编辑</span>
        <ButtonGroup aria-label="历史操作">
          <Button id="wbUndoBtn" title="Ctrl+Z" type="button" variant="outline" size="sm">
            <Undo2 data-icon="inline-start" />
            撤销
          </Button>
          <Button id="wbRedoBtn" title="Ctrl+Y" type="button" variant="outline" size="sm">
            <Redo2 data-icon="inline-start" />
            重做
          </Button>
        </ButtonGroup>
        <Button type="button" size="sm" variant="outline" id="wbCloseSegBtn">
          结束当前段
        </Button>
        <Button type="button" size="sm" variant="ghost" id="wbClearAnnBtn">
          清空标注
        </Button>
        <FieldLabel htmlFor="wbAutoClose" className="chk">
          <input type="checkbox" id="wbAutoClose" />
          自动闭合
        </FieldLabel>
        <span id="wbCounts" className="tool-counts">
          外框 0 段 / 内线 0 段
        </span>
      </div>
      <div className="tool-group" role="group" aria-label="制图约束">
        <span className="tool-label">约束</span>
        <Button type="button" size="sm" variant="outline" id="wbEndpointBtn" aria-pressed="true">
          端点吸附：开
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbOrthoBtn" aria-pressed="false">
          正交：关
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbSnapBtn" aria-pressed="false">
          线段/网格：关
        </Button>
      </div>
      <div className="tool-group" role="group" aria-label="画布视图">
        <span className="tool-label">视图</span>
        <Button type="button" size="sm" variant="outline" id="wbFitBtn">
          <Scan data-icon="inline-start" />
          适应窗口
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbRotateBtn">
          <RotateCw data-icon="inline-start" />
          旋转 90°
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbCropOnlyBtn" aria-pressed="false">
          仅显示裁剪：关
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbClearCropBtn">
          清除裁剪
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbGridBtn" aria-pressed="false">
          格栅：关
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbLengthsBtn" aria-pressed="false">
          线段长度：关
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          id="riskMapToggle"
          aria-pressed="false"
          aria-controls="riskMapLegend"
        >
          外推风险图：关
        </Button>
      </div>
      <div className="tool-group" role="group" aria-label="图层显示">
        <span className="tool-label">图层</span>
        {[
          ["AutoOuter", "自动外框", "auto-outer"],
          ["AutoInner", "自动内线", "auto-inner"],
          ["Outer", "手绘外框", "outer"],
          ["Inner", "手绘内线", "inner"],
        ].map(([layer, label, tone]) => (
          <Button
            key={layer}
            type="button"
            size="sm"
            variant="outline"
            className="layer-btn"
            id={`wbLayer${layer}Btn`}
            aria-pressed="true"
          >
            <i aria-hidden="true" className={cn("layer-dot", tone)} />
            {label}：显示
          </Button>
        ))}
      </div>
      <div className="tool-group" role="group" aria-label="放大镜与标定">
        <span className="tool-label">放大镜</span>
        <Button type="button" size="sm" variant="outline" id="wbLoupeBtn">
          位置：右下
        </Button>
        <Button type="button" size="sm" variant="outline" id="wbLoupeZoomBtn">
          倍率：2×
        </Button>
        <Button type="button" size="sm" variant="ghost" id="wbRedetectBtn">
          <RefreshCw data-icon="inline-start" />
          重新标定
        </Button>
      </div>
    </CardFooter>
  )
}

export function Workbench() {
  return (
    <>
      <dialog
        id="wbCloseDialog"
        aria-labelledby="wbCloseTitle"
        aria-describedby="wbCloseText"
        aria-modal="true"
      >
        <h2 id="wbCloseTitle">关闭图片</h2>
        <p id="wbCloseText" />
        <p id="wbCloseError" role="alert" />
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" id="wbCloseCancel">
            取消
          </Button>
          <Button type="button" variant="destructive" id="wbCloseDiscard">
            不保存并关闭
          </Button>
          <Button type="button" id="wbCloseSave">
            保存并关闭
          </Button>
        </div>
      </dialog>
      <div className="wb-col">
        <Card
          id="workbenchSection"
          role="region"
          aria-labelledby="wbTitle"
          hidden
          className="workbench-card gap-3 py-4"
        >
          <CardHeader className="gap-3 px-4">
            <div className="wb-heading">
              <CardTitle id="wbTitle" role="heading" aria-level={2} className="flex items-center gap-2">
                <Crosshair aria-hidden="true" className="size-4" />
                摊平画布
              </CardTitle>
              <Button aria-haspopup="dialog" id="wbCloseBtn" type="button" size="sm" variant="outline">
                关闭图片
              </Button>
              <Badge variant="secondary" id="wbStatusPill" className="pill info">
                —
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
              <p className="min-w-0 flex-1 basis-48" id="quickGuide" role="status" />
              <Button type="button" variant="outline" size="sm" id="quickReviewBtn">
                核对尺寸
              </Button>
            </div>
            <details hidden id="sheetCheck" className="collapsible">
              <summary>
                核对打印比例 · 多张标靶
                <ChevronDown className="ml-auto" aria-hidden="true" />
              </summary>
              <div className="flex flex-col gap-3 p-3 text-sm">
                <p>
                  按纸上编号找标靶，先把纸上的文字转正。横向量上排两个黑码的中心距，纵向量左侧两个黑码的中心距。不要量纸边。
                </p>
                <p className="text-muted-foreground">
                  要保留纸距，先点「记住本图纸距」，再保存项目。未记住的修改切图后会丢失。不会自动改图。
                </p>
                <div className="grid gap-3" id="sheetRows" />
                <details id="checkLines" className="rounded-lg border p-3">
                  <summary className="cursor-pointer font-medium">用尺量的长度核对（可选）</summary>
                  <p className="my-2">
                    在原片上点一条长边的两端，再填实际长度。建议横、纵各一条，不要点标靶。点位误差会影响结果。
                  </p>
                  <canvas
                    id="linePhoto"
                    className="block h-auto w-full cursor-crosshair"
                    aria-label="原照片，依次点选两个核对端点"
                  />
                  <div className="my-2 flex flex-wrap items-center gap-2">
                    <Button id="undoCheckBtn" type="button" size="sm" variant="outline">
                      撤回一点
                    </Button>
                    <span role="status" id="linePrompt" />
                  </div>
                  <details id="lineFine" hidden className="rounded-md border p-2">
                    <summary className="cursor-pointer font-medium">放大微调端点</summary>
                    <div className="my-2 flex flex-wrap gap-2">
                      <NativeSelect id="finePoint" aria-label="选择核对端点" />
                      <NativeSelect id="fineScale" defaultValue="8" aria-label="放大倍率">
                        {[4, 8, 16].map((n) => (
                          <NativeSelectOption key={n} value={String(n)}>
                            {n}×
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <Button type="button" id="fineRestoreBtn" variant="outline" size="sm">
                        恢复初选
                      </Button>
                    </div>
                    <canvas
                      id="fineCanvas"
                      tabIndex={0}
                      aria-label="原片放大，点击定位或使用方向键调整"
                      className="block h-auto w-full max-w-80 cursor-crosshair bg-muted focus-visible:ring-2"
                    />
                    <p>点放大图调整十字中心，或用方向键移动 1 个原片像素。按住 Shift 每次移动 0.1 像素。</p>
                    <p id="finePosition" role="status" className="text-muted-foreground" />
                  </details>
                  <div id="lineLengths" className="grid gap-2" />
                </details>
                <p role="status" id="sheetStatus" />
                <div className="flex flex-wrap gap-2">
                  <Button type="button" id="rememberSheetBtn" variant="outline" disabled>
                    记住本图纸距
                  </Button>
                  <Button type="button" id="forgetSheetBtn" variant="ghost" hidden>
                    移除记录
                  </Button>
                </div>
                <p id="memorySheetStatus" role="status" />
                <Button type="button" id="sheetPreviewBtn" disabled>
                  预览横纵变化
                </Button>
                <div id="sheetPreview" hidden className="rounded-lg border p-3 text-sm">
                  <p id="sheetVerdict" role="status" className="font-medium" />
                  <Button id="sheetNextBtn" type="button" size="sm" className="mt-2" hidden />
                  <div id="sheetCopy" hidden className="mt-2">
                    <Button id="sheetCopyBtn" type="button" size="sm">
                      生成校正副本
                    </Button>
                    <Button id="sheetCopyDxfBtn" type="button" size="sm" hidden>
                      导出校正 DXF
                    </Button>
                    <Button type="button" id="sheetCopyProjectBtn" variant="outline" size="sm" hidden>
                      另存本图校正项目
                    </Button>
                    <p id="sheetCopyStatus" role="status" />
                  </div>
                  <details id="sheetPair" hidden className="mt-2">
                    <summary className="cursor-pointer">对比整幅摊平图</summary>
                    <p className="my-2">
                      同一原片、同一比例。只比较纸距，不含镜头校正。叠加线仅供对照，不会改图。
                    </p>
                    <p role="status" id="pairState" />
                    <div id="pairView" hidden>
                      <Button type="button" id="pairCadBtn" variant="outline" size="sm" aria-pressed="false">
                        叠加图纸
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        id="pairRevertBtn"
                        aria-controls="pairAfter"
                      >
                        撤回右图预览
                      </Button>
                      <p id="pairCadNote" className="text-sm" role="status" />
                      <div className="grid gap-2 sm:grid-cols-2">
                        <figure>
                          <figcaption>标称纸距</figcaption>
                          <canvas id="pairBefore" className="w-full h-auto bg-muted" />
                        </figure>
                        <figure>
                          <figcaption id="pairCaption">实测纸距预览</figcaption>
                          <canvas id="pairAfter" className="w-full h-auto bg-muted" />
                        </figure>
                      </div>
                    </div>
                  </details>
                  <details id="sheetNumbers" className="mt-2">
                    <summary className="cursor-pointer">查看计算明细</summary>
                    <p id="sheetBreakdown" className="mt-2 whitespace-pre-line" />
                  </details>
                </div>
                <Button type="button" variant="outline" id="sheetDraftBtn" disabled>
                  下载核对记录
                </Button>
              </div>
            </details>
            <div
              id="wbCoordBar"
              hidden
              className="mb-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span id="wbCoordLabel" role="status" />
                <Button id="wbCoordRollbackBtn" type="button" size="sm" variant="outline">
                  回滚正式校正
                </Button>
              </div>
            </div>
            <div className="wb-head-actions">
              <Button id="wbAutoExtractBtn" type="button" size="sm">
                <ScanLine data-icon="inline-start" />
                重新识别轮廓
              </Button>
              <Button id="wbRedetectTopBtn" type="button" size="sm" variant="outline">
                <RefreshCw data-icon="inline-start" />
                重新标定
              </Button>
              <Button id="wbSaveBtn" type="button" size="sm" title="Ctrl+S">
                <Save data-icon="inline-start" />
                保存编辑
              </Button>
              <ButtonGroup aria-label="图纸导出">
                <Button id="wbDxfBtn" type="button" size="sm" variant="outline">
                  <FileDown data-icon="inline-start" />
                  导出 DXF
                </Button>
                <Button id="wbPngBtn" type="button" size="sm" variant="outline">
                  <FileImage data-icon="inline-start" />
                  导出 PNG
                </Button>
                <Button id="wbExportAllBtn" type="button" size="sm" variant="outline">
                  <Download data-icon="inline-start" />
                  全部导出
                </Button>
              </ButtonGroup>
            </div>
            <Separator />
            <div id="projectTools" role="group" aria-label="项目与批量操作">
              <Button id="projectSave" type="button" size="sm" variant="ghost">
                <Save data-icon="inline-start" />
                保存项目
              </Button>
              <Button id="projectOpen" type="button" size="sm" variant="ghost">
                <FolderOpen data-icon="inline-start" />
                打开项目
              </Button>
              <Button id="batchExport" type="button" size="sm" variant="ghost">
                <Archive data-icon="inline-start" />
                批量导出
              </Button>
              <Button id="fusionOpen" type="button" size="sm" variant="secondary" aria-controls="fusionPanel">
                <Layers data-icon="inline-start" />
                精确测量 · 当前组多图融合
              </Button>
              <Button
                type="button"
                id="copyOpen"
                variant="secondary"
                size="sm"
                aria-controls="fusionPanel"
                hidden
              >
                高清复制 · 多图去靶
              </Button>
              <Button type="button" id="bareOpen" size="sm" variant="secondary" aria-controls="fusionPanel">
                固定机位无靶补拍
              </Button>
            </div>
            <p id="photoGuide" className="text-sm text-muted-foreground" role="status" />
            <section id="fusionPanel" hidden aria-label="多图精测与高清复制" />
            <Calibration />
            <CardDescription id="wbHint">
              滚轮缩放 · 空格拖动平移 · <Kbd>Esc</Kbd> 收段 · 按住 <Kbd>B</Kbd> 对比底图
            </CardDescription>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-2 px-4">
            <div
              className="line-actions flex flex-wrap items-center gap-2"
              role="group"
              aria-label="线段操作"
            >
              {(
                [
                  ["extend", "定长延长", MoveRight],
                  ["reach", "延至边界", ArrowRightToLine],
                  ["meet", "两线交接", GitMerge],
                  ["trim", "修剪", Scissors],
                ] as const
              ).map(([key, title, Icon]) => (
                <Button
                  key={key}
                  type="button"
                  data-tool={key}
                  className="tool"
                  variant="outline"
                  size="sm"
                  aria-pressed="false"
                >
                  <Icon data-icon="inline-start" />
                  {title}
                </Button>
              ))}
              <label className="flex items-center gap-2 text-xs">
                增加量
                <Input
                  id="wbExtendMm"
                  className="w-24"
                  type="number"
                  min="0.001"
                  max="10000"
                  step="any"
                  defaultValue={10}
                />
                mm
              </label>
            </div>
            <div className="wb-layout">
              <div className="wb-tools" role="group" aria-label="画布工具">
                {tools.map(([key, title, hotkey, Icon, hint]) => (
                  <Button
                    key={key}
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={cn("tool", key === "browse" && "active")}
                    data-tool={key}
                    id={key === "edit" ? "wbEditBtn" : key === "delete" ? "wbDeleteBtn" : undefined}
                    title={hint}
                    aria-keyshortcuts={hotkey}
                    aria-pressed={key === "browse"}
                  >
                    <Icon className="tool-icon" data-icon="inline-start" aria-hidden="true" />
                    <span className="tool-text">{title}</span>
                    <Kbd className="tool-key">{hotkey}</Kbd>
                  </Button>
                ))}
              </div>
              <div className="wb-stage" id="wbStage">
                <canvas id="wbGlCanvas" aria-label="摊平模板与可编辑线段" aria-describedby="wbHint" />
                <canvas id="wbOverlayCanvas" aria-hidden="true" />
                <div className="wb-stage-hint" id="wbStageHint" />
              </div>
            </div>
            <Alert id="riskMapLegend" hidden>
              <AlertTitle>局部风险 · 非毫米误差</AlertTitle>
              <AlertDescription>
                <span id="riskAdvice" />
                <span id="riskCursor" />
              </AlertDescription>
            </Alert>
            <div className="wb-statusbar">
              <span id="wbCoord">鼠标：—</span>
              <span id="wbZoom">倍率：—</span>
              <Badge id="wbExtrap" className="pill ok">
                有效标靶区
              </Badge>
              <Badge id="wbSnapState" className="pill info">
                吸附：关
              </Badge>
              <Badge id="wbPickState" className="pill info" hidden>
                点选线段：—
              </Badge>
              <span className="wb-shortcuts">Backspace 退点 · Alt + 单击删除节点</span>
            </div>
            <p className="feedback" id="wbFeedback" role="status" aria-live="polite" />
          </CardContent>
          <div className="wb-batch" id="wbBatchBar" hidden>
            <span id="wbBatchText" role="status">
              批量识别中…
            </span>
            <div className="progress">
              <i id="wbBatchProgress" />
            </div>
            <Button type="button" size="sm" variant="outline" id="wbBatchCancelBtn">
              取消
            </Button>
          </div>
          <Options />
        </Card>
      </div>
    </>
  )
}
