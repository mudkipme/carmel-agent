// Packs the app that Electrobun built for Linux into an AppImage.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { download } from "./download.ts";

const releases = "https://github.com/AppImage";
const tools: Record<string, { arch: string; tool: string; runtime: string }> = {
  x64: {
    arch: "x86_64",
    tool: "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0",
    runtime: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
  },
  arm64: {
    arch: "aarch64",
    tool: "f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158",
    runtime: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444",
  },
};

if (process.platform === "linux") {
  const { arch, tool, runtime } = tools[process.arch]!;
  const artifacts = join(import.meta.dirname, "..", "artifacts");
  const platform = `linux-${process.arch}`;
  const dir = mkdtempSync(join(tmpdir(), "carmel-appimage-"));
  try {
    const [toolFile, runtimeFile] = [join(dir, "appimagetool"), join(dir, "runtime")];
    const [toolContent, runtimeContent] = await Promise.all([
      download(
        `${releases}/appimagetool/releases/download/1.9.1/appimagetool-${arch}.AppImage`,
        tool,
      ),
      download(`${releases}/type2-runtime/releases/download/20251108/runtime-${arch}`, runtime),
    ]);
    writeFileSync(toolFile, toolContent, { mode: 0o755 });
    writeFileSync(runtimeFile, runtimeContent);

    const archive = join(artifacts, `stable-${platform}-CarmelAgent.tar.zst`);
    execFileSync("tar", ["--zstd", "-xf", archive, "-C", dir], { stdio: "inherit" });
    const app = join(dir, "CarmelAgent");
    rmSync(join(app, "Resources", "uninstall"));
    symlinkSync(join("bin", "launcher"), join(app, "AppRun"));
    symlinkSync(join("Resources", "appIcon.png"), join(app, "appIcon.png"));

    const output = join(artifacts, `${platform}-CarmelAgent.AppImage`);
    execFileSync(toolFile, ["--no-appstream", "--runtime-file", runtimeFile, app, output], {
      env: { ...process.env, ARCH: arch, APPIMAGE_EXTRACT_AND_RUN: "1", TMPDIR: dir },
      stdio: "inherit",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
