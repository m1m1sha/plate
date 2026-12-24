# PLATE · 样板测量与制图工作台

把带标靶的平面样板照片转换为可编辑的毫米图纸。Rust/WASM 在浏览器中完成标定，WebGL2 显示正射底图，Worker 执行识别和特征匹配。无需上传照片或安装后端服务。

## 下载与运行

在 GitHub 仓库的 **Releases** 中选择正式版本，按需要下载：

| 文件 | 用法 |
| --- | --- |
| `plate-<版本>-offline.zip` | 解压后双击 `plate.html`，不需要网络。 |
| `plate-<版本>-web.zip` | 将解压后的 `index.html` 和 `assets/` 一同部署在同一静态目录，支持子路径。 |
| `SHA256SUMS.txt` | 校验下载的两个压缩包。在同一目录运行 `sha256sum -c SHA256SUMS.txt`。 |

推荐使用启用 WebGL2 的新版 Edge 或 Chromium。在线体验地址由正式版发布后的 GitHub Pages 部署任务提供。使用共享设备时请注意本地保存的编辑记录。导出的 `.plate` 文件包含原始照片，请勿直接公开。

## 快速制图

1. 选择 A4 或 A3，在页面生成黑白标靶。按 **100% 实际大小** 打印、关闭适合页面。核对上排左右角标中心距：A4 为 150 mm，A3 为 197 mm。
2. 把纸平贴在被测表面，同一组固定标靶不可移动。保持画面清晰、边缘完整，避免反光。多靶按 TL、TR、BL、BR 角色放置，勿重复使用同一 ID。
3. 导入照片。识别失败时核对角标遮挡、照片清晰度和用纸；缩印请在画布高级参数填写实测中心距并重新标定。
4. 点击模板或补画外框、内线。滚轮缩放，空格拖动平移，按住 B 对比底图，Esc 取消当前操作，Ctrl+Z 撤销。定长延长点击待移动端；两线交接分别点两端；修剪或延至边界先选边界再点待处理段。
5. 多张照片可分组、指定主图、追加补拍或排除。关闭仅移出当前项目，未保存的编辑会丢失。纹理匹配支持相邻接力重叠；检查对应点是否在同一实物上，复核接缝后再导出。
6. 保存编辑或整个项目。输出 DXF、PNG，或按样板组导出 ZIP 与复核清单。

## 精度与限制

默认 2 mm 是复核目标，**不是实物精度保证**。单靶标定估值、缩印比例敏感性、多靶点位 RMS 和接缝一致性分别反映不同风险，不能互相替代。长距离外推、非共面、纸张变形、滚动快门或误提线均可能扩大偏差。加工前请用独立测量的边长、对角线及关键内线核对；长宽复核只覆盖输入项。当前为图片工作台，不包含视频扫描。

## 从源码构建

建议 Node.js 24、Rust 1.100.1，需 `wasm32-unknown-unknown` 和与依赖匹配的 `wasm-bindgen-cli 0.2.130`。在仓库根目录运行：

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm --prefix web ci
npm --prefix web run build
```

构建从 Rust 源码生成 `web/.generated/wasm/`，再由 Vite 输出 `web/dist/site/`、`web/dist/plate.html` 及 `web/dist/release/`。无需根目录 assets、私有数据集或 Python。`npm --prefix web run dev` 启动本地开发；Rust 改动后重启。

## 验证与发布

```sh
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
npm --prefix web run lint
npm --prefix web run typecheck
npm --prefix web test
npm --prefix web exec -- playwright install chromium
npm --prefix web run e2e
```

浏览器测试在内存生成合成样板，覆盖子路径、双击及离线入口。也可设置 `EDGE_PATH` 使用本机 Edge。合成测试不是实物计量验收。

- 日常开发使用 `dev`，稳定发布使用 `main`。首次上线前，仓库 Settings → Pages → Source 设为 **GitHub Actions**，允许 `github-pages` 环境部署正式版标签；为 main 和 v* 设置保护规则。
- 发布前同步 Cargo、Web 与锁文件版本。新标签如 `v1.0.0`、`v1.1.0-rc.1` 触发验证；正式版提交须在 main 历史中。测试通过才发布同一份制品，预发布不更新 Pages。
- 首版说明来自 [CHANGELOG](CHANGELOG.md)，后续按上次可达标签以来的提交自动分组。请使用中文 Conventional Commits 标题。

## 参与项目

[路线图](ROADMAP.md) · [贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [第三方声明](web/THIRD-PARTY-NOTICES.txt)

原创代码可按 [MIT](LICENSE-MIT) **或** [Apache-2.0](LICENSE-APACHE) 任选其一使用。第三方材料遵循各自许可。
