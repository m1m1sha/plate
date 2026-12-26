# 为 PLATE 做贡献

普通修复和功能从 `dev` 创建短分支，向 `dev` 提交 Pull Request。`main` 用于稳定发布；由维护者合并经验证的版本。涉及安全问题时请按 [安全政策](SECURITY.md) 私下报告。

## 从源码构建

使用 Node.js 24（含 npm）、Rust 1.100.1、`wasm32-unknown-unknown` 目标与 `wasm-bindgen-cli` 0.2.130。仅使用发行包时无需安装这些工具。以下命令均从仓库根执行：

```sh
rustup toolchain install 1.100.1 --profile minimal --component rustfmt,clippy --target wasm32-unknown-unknown
cargo +1.100.1 install wasm-bindgen-cli --version 0.2.130 --locked
npm --prefix web ci
npm --prefix web run build
```

开发时运行 `npm --prefix web run dev`，打开终端显示的本机地址。修改 Rust 代码后应重新构建，避免验证到旧引擎。

## 提交前验证

```sh
cargo +1.100.1 fmt --all -- --check
cargo +1.100.1 clippy --locked --workspace --all-targets -- -D warnings
cargo +1.100.1 test --locked --workspace
npm --prefix web run typecheck
npm --prefix web run lint
npm --prefix web test
npm --prefix web run build
npm --prefix web exec -- playwright install chromium
npm --prefix web run e2e
```

将算法和文件格式回归放到 `tests/unit/`，交互和离线链路回归放到 `tests/e2e/`。浏览器测试使用 Playwright；如已安装 Edge，可设置 `EDGE_PATH` 指向其可执行文件。不要提交浏览器配置目录、原片、用户工程、编译缓存或分发包。

## 开发约定

- Rust 使用 edition 2024。依赖及特性在根 `Cargo.toml` 的 `[workspace.dependencies]` 声明，成员通过 `workspace = true` 继承。修改依赖时同步更新相关锁文件和 [第三方许可](web/THIRD-PARTY-NOTICES.txt)。
- 修改 `web/` 中的 TypeScript、TSX 和样式源码，不手改构建产物。图纸、标定或项目兼容性发生变化时，在 PR 中说明旧数据处理方式。
- 保持角标角色区段不变：TL 0–3、TR 4–7、BL 8–11、BR 12–15、C 16–19。不要按板长强制限制布局。
- 回归样本应可公开且可复现。报告精度时分别列出模型估计、合成真值验证和独立实测；不可把合成结果写成 2 mm 实测验收。
- 每个 PR 聚焦一个问题。提交标题采用 `fix: 修复单图关闭后重新导入`、`feat: 增加线段修剪` 等格式。说明实际验证结果以及跳过项和原因。

除另有明确约定，向本项目贡献的原创代码按 [MIT](LICENSE-MIT) 或 [Apache-2.0](LICENSE-APACHE) 双许可证提供，由使用者任选其一。第三方材料保留原许可。

## 公开源码清单
新增、移除或改名公开文件时同步更新 `scripts/data/source-files.json`，不要将本机原片或私有评估目录加入清单。角色是维护分类，不代表可单独删除。
- `node scripts/data/check-source.mjs`：核对工作树（包含未忽略的新文件），无需 npm 安装。
- `node scripts/data/check-source.mjs --standalone`：在刚解压的纯源码根目录执行，不调用 Git，不需要 npm 依赖。保留点文件；额外目录（包括 `.git`、依赖、构建产物）、链接、空文件和缺件都会失败。核对的是路径和类型，不证明来源或文件内容真实。
- `node scripts/data/check-source.mjs --index`：核对 Git 索引路径及与工作树的未暂存差异，仅检查不写入。
- `node scripts/data/check-source.mjs --zip`：双构建后检查四个 ZIP 条目与构建目录字节一致，不代替独立源码构建或内容审查。
