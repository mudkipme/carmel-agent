// Collects what a local server needs into `dist-server`, which the app ships:
// the built server and web client, the program that hosts them, Node.js, and
// the programs behind the server's search tools.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { build } from "rolldown";
import { download } from "./download.ts";

const platform = `${process.platform}-${process.arch}`;
const downloads: Record<string, Record<"node" | "rg" | "fd", [url: string, sha256: string]>> = {
  "linux-x64": {
    node: [
      "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz",
      "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
    ],
    rg: [
      "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz",
      "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0",
    ],
    fd: [
      "https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-x86_64-unknown-linux-musl.tar.gz",
      "7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694",
    ],
  },
  "linux-arm64": {
    node: [
      "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.gz",
      "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
    ],
    rg: [
      "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-unknown-linux-musl.tar.gz",
      "374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110",
    ],
    fd: [
      "https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-aarch64-unknown-linux-musl.tar.gz",
      "63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a",
    ],
  },
  "darwin-arm64": {
    node: [
      "https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz",
      "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
    ],
    rg: [
      "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-apple-darwin.tar.gz",
      "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1",
    ],
    fd: [
      "https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-aarch64-apple-darwin.tar.gz",
      "81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162",
    ],
  },
  "win32-x64": {
    node: [
      "https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip",
      "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
    ],
    rg: [
      "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip",
      "f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931",
    ],
    fd: [
      "https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-x86_64-pc-windows-msvc.zip",
      "7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6",
    ],
  },
};

const root = join(import.meta.dirname, "..");
const packages = join(root, "..");
const target = join(root, "dist-server");
const windows = process.platform === "win32";

const files = [
  "server/package.json",
  "server/dist",
  "server/drizzle",
  "server/skills",
  // The bundle reads these two from their source paths.
  "server/src/generative-ui/frame.html",
  "server/src/knowledge/worker.mjs",
  "client/dist",
];

rmSync(target, { recursive: true, force: true });
for (const file of files)
  cpSync(join(packages, file), join(target, "packages", file), { recursive: true });

await build({
  cwd: root,
  input: "src/host/main.ts",
  platform: "node",
  moduleTypes: { ".py": "text" },
  output: { file: join(target, "host.mjs"), format: "esm" },
});

mkdirSync(join(target, "bin"));
const suffix = windows ? ".exe" : "";
const { node, rg, fd } = downloads[platform] ?? {};
if (!node || !rg || !fd) throw new Error(`The desktop app does not support ${platform}.`);
await install(node, windows ? "node.exe" : "bin/node", `node${suffix}`);
await install(rg, `rg${suffix}`, `bin/rg${suffix}`);
await install(fd, `fd${suffix}`, `bin/fd${suffix}`);

/** Copies a program and its license out of a release archive. */
async function install([url, sha256]: [string, string], program: string, destination: string) {
  const directory = await downloadArchive(url, sha256);
  cpSync(join(directory, program), join(target, destination));
  for (const file of readdirSync(directory).filter((name) => name.startsWith("LICENSE")))
    cpSync(join(directory, file), join(target, "licenses", `${basename(program, suffix)}-${file}`));
}

async function downloadArchive(url: string, sha256: string) {
  const cache = join(root, ".cache", sha256);
  if (!existsSync(cache)) {
    const content = await download(url, sha256);
    const partial = `${cache}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, "archive"), content);
    // Git for Windows puts a tar that cannot read zip files first.
    const tar = windows ? join(process.env.SystemRoot!, "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-xf", "archive"], { cwd: partial, stdio: "inherit" });
    rmSync(join(partial, "archive"));
    renameSync(partial, cache);
  }
  return join(cache, readdirSync(cache)[0]!);
}
