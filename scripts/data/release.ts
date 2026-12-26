import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  lstatSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (name: string) => readFileSync(resolve(root, name), "utf8");
const version = read("Cargo.toml")
  .split("[workspace.package]")[1]
  ?.match(/^version *= *"([^"]+)"/m)?.[1];
const pattern =
  /^v(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)(?:-(alpha|beta|rc)[.](0|[1-9][0-9]*))?$/;
const [mode, tag = `v${version}`] = process.argv.slice(2);
const lock = JSON.parse(read("web/package-lock.json"));
if (
  !version ||
  !pattern.test(tag) ||
  tag !== `v${version}` ||
  [
    lock.version,
    lock.packages[""].version,
    JSON.parse(read("web/package.json")).version,
  ].some((v) => v !== version)
)
  throw Error("标签、Cargo、Web 或锁文件版本不一致");
function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8388608,
  }).trim();
}
function notes() {
  if (tag === "v1.0.0")
    return read("CHANGELOG.md")
      .replaceAll("\r", "")
      .split("## 1.0.0\n")[1]
      .split("\n## ")[0]
      .trim();
  const previous =
    git("rev-list", "--count", "HEAD") === "1"
      ? undefined
      : git(
          "tag",
          "--merged",
          "HEAD",
          "--sort=-version:refname",
          "--list",
          "v*",
        )
          .split("\n")
          .find(
            (t) =>
              t !== tag &&
              pattern.test(t) &&
              (tag.includes("-") || !t.includes("-")) &&
              git("rev-parse", `${t}^{commit}`) !== git("rev-parse", "HEAD"),
          );
  const lines = git(
    "log",
    "--no-merges",
    "--format=%h %s",
    previous ? `${previous}..HEAD` : "HEAD",
  )
    .split("\n")
    .filter(Boolean);
  const kinds: Record<string, string> = {
    feat: "新增功能",
    fix: "问题修复",
    perf: "性能优化",
    refactor: "架构调整",
    docs: "文档更新",
    build: "构建改进",
    ci: "自动化",
    test: "测试",
  };
  const groups = new Map<string, string[]>();
  for (const line of lines) {
    const [, hash, subject] = line.match(/^([a-z0-9]+) (.*)$/) ?? [
      "",
      "",
      line,
    ];
    const m = subject.match(/^([a-z0-9]+)(?:[(][^)]*[)])?(!?): *(.+)$/);
    const kind = m?.[2]
      ? "不兼容变更"
      : m && Object.hasOwn(kinds, m[1])
        ? kinds[m[1]]
        : "其他更新";
    const text = (m?.[3] ?? subject)
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll("@", "＠");
    if (!groups.has(kind)) groups.set(kind, []);
    groups.get(kind)!.push(`- ${text} (${hash})`);
  }
  const repo = process.env.GITHUB_REPOSITORY;
  const compare =
    previous && repo
      ? `\n\n[完整变更](https://github.com/${repo}/compare/${previous}...${tag})`
      : "";
  return (
    [...groups].map(([k, v]) => `## ${k}\n\n${v.join("\n")}`).join("\n\n") +
    compare
  );
}
function pack() {
  const { zipSync, unzipSync } = createRequire(
    resolve(root, "web/package.json"),
  )("fflate");
  const dist = resolve(
      root,
      process.env.PLATE_PEAKS_LAB === "1" ? "target/peaks-ui/dist" : "web/dist",
    ),
    dest = resolve(dist, "release");
  const assets = [
    "plate.bundle.js",
    "style.css",
    "plate_wasm.js",
    "plate_wasm_bg.wasm",
    "plate_wasm_data.js",
  ].map((f) => "assets/" + f);
  const names = ["index.html", ...assets];
  const site = resolve(dist, "site");
  const actual = readdirSync(site, { recursive: true, withFileTypes: true });
  if (
    actual.length !== names.length + 1 ||
    actual.some((d) => d.isSymbolicLink())
  )
    throw Error("静态目录含多余内容或链接");
  mkdirSync(dest, { recursive: true });
  const sums = [];
  for (const type of ["offline", "web"]) {
    const files: Record<string, Uint8Array> = {};
    for (const name of type === "web" ? names : ["plate.html"]) {
      const p = resolve(type === "web" ? site : dist, name);
      if (!lstatSync(p).isFile()) throw Error(name);
      files[name] = new Uint8Array(readFileSync(p));
    }
    const bytes = zipSync(files, { level: 9, mtime: new Date(2020, 0, 1) });
    const unpacked = unzipSync(bytes);
    for (const [name, buf] of Object.entries(files))
      if (!Buffer.from(unpacked[name]).equals(buf)) throw Error(name);
    const file = `plate-${version}-${type}.zip`;
    writeFileSync(resolve(dest, file), bytes);
    sums.push(`${createHash("sha256").update(bytes).digest("hex")}  ${file}`);
  }
  writeFileSync(resolve(dest, "SHA256SUMS.txt"), sums.join("\n") + "\n");
  console.log(sums.join("\n"));
}
if (mode === "pack") pack();
else if (mode === "notes") console.log(notes());
else throw Error("release.ts pack | notes vX.Y.Z");
