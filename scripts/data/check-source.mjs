import { execFileSync } from "node:child_process";
import { readFileSync, lstatSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, relative } from "node:path";
import { createRequire } from "node:module";
const root = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(
  readFileSync(new URL("source-files.json", import.meta.url), "utf8"),
);
export function compareFiles(expected, actual) {
  const seen = new Set(),
    allowed = new Set(),
    present = new Set(actual);
  for (const p of expected) {
    if (
      !/^[A-Za-z0-9_./-]+$/.test(p) ||
      p.split("/").some((x) => !x || x === ".." || x === ".") ||
      seen.has(p.toLowerCase()) ||
      /^(data|images|assets|docs|target|scripts[/](eval|synth)|web[/](dist|node_modules|[.]generated))[/]|[.](?:jpe?g|png|webp|plate|zip|log)$/i.test(
        p,
      )
    )
      throw Error(`invalid source path: ${p}`);
    seen.add(p.toLowerCase());
    allowed.add(p);
  }
  return {
    missing: expected.filter((p) => !present.has(p)),
    extra: [...present].filter((p) => !allowed.has(p)),
  };
}
// 只检查刚解压的纯源码树。只进入清单列出的目录，不跟随符号链接或联接点。
export function inspectStandalone(base, files) {
  compareFiles(files, []);
  const dirs = new Set(),
    actual = [],
    invalid = [];
  for (const p of files) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++)
      dirs.add(parts.slice(0, i).join("/"));
  }
  function scan(dir) {
    for (const entry of readdirSync(resolve(base, dir), {
      withFileTypes: true,
    })) {
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        invalid.push(name);
        continue;
      }
      if (entry.isDirectory()) {
        if (dirs.has(name)) scan(name);
        else actual.push(name + "/");
        continue;
      }
      if (!entry.isFile()) {
        invalid.push(name);
        continue;
      }
      actual.push(name);
      if (lstatSync(resolve(base, name)).size === 0) invalid.push(name);
    }
  }
  scan("");
  return { ...compareFiles(files, actual.sort()), invalid: invalid.sort() };
}
export function verifyPayload(entries, expected) {
  const names = Object.keys(entries);
  if (
    names.length !== expected.length ||
    expected.some((p) => !Object.hasOwn(entries, p) || !entries[p].length)
  )
    throw Error("unexpected or empty ZIP member");
}
function checkZip() {
  const { unzipSync } = createRequire(
    new URL("../../web/package.json", import.meta.url),
  )("fflate");
  const version = JSON.parse(
    readFileSync(resolve(root, "web/package.json"), "utf8"),
  ).version;
  for (const dir of ["web/dist", "target/peaks-ui/dist"])
    for (const type of ["web", "offline"]) {
      const base = resolve(root, dir),
        file = `plate-${version}-${type}.zip`;
      const entries = unzipSync(readFileSync(resolve(base, "release", file)));
      const expected =
        type === "offline"
          ? ["plate.html"]
          : [
              "index.html",
              "assets/style.css",
              "assets/plate.bundle.js",
              "assets/plate_wasm.js",
              "assets/plate_wasm_bg.wasm",
              "assets/plate_wasm_data.js",
            ];
      verifyPayload(entries, expected);
      for (const name of expected)
        if (
          !readFileSync(
            resolve(base, type === "web" ? "site" : ".", name),
          ).equals(entries[name])
        )
          throw Error(`payload differs: ${name}`);
      console.log(dir, file, expected.length, "entries OK");
    }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const args = process.argv.slice(2);
  const files = Object.values(manifest).flat();
  if (args.includes("--standalone")) {
    if (args.length !== 1)
      throw Error(
        "--standalone requires a clean, extracted source tree; do not combine options",
      );
    const result = inspectStandalone(root, files);
    console.log(
      JSON.stringify({ mode: "standalone", count: files.length, ...result }),
    );
    if (result.missing.length || result.extra.length || result.invalid.length)
      process.exitCode = 1;
  } else {
    if (args.some((x) => !["--index", "--zip"].includes(x)))
      throw Error("unknown option");
    const git = (...a) =>
      execFileSync("git", a, { cwd: root, encoding: "utf8" })
        .split("\0")
        .filter(Boolean);
    if (relative(root, git("rev-parse", "--show-toplevel")[0].trim()))
      throw Error("run in the project checkout");
    const indexed = args.includes("--index");
    const actual = git(
      "ls-files",
      "-z",
      "--cached",
      ...(indexed ? [] : ["--others", "--exclude-standard"]),
    );
    const result = compareFiles(files, actual);
    const changed = indexed ? git("diff", "--name-only", "-z", "--") : [];
    const invalid = files.filter((p) => {
      try {
        return !lstatSync(resolve(root, p)).isFile();
      } catch {
        return true;
      }
    });
    console.log(
      JSON.stringify({
        mode: indexed ? "index-parity" : "worktree",
        count: files.length,
        ...result,
        changed,
        invalid,
      }),
    );
    if (
      result.missing.length ||
      result.extra.length ||
      changed.length ||
      invalid.length
    )
      process.exitCode = 1;
    else if (args.includes("--zip")) checkZip();
  }
}
