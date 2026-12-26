// Electrobun links to a tray icon library that some distributions, such as
// Fedora, do not install. This app has no tray icon, so ship empty functions.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const library = "libayatana-appindicator3.so.1";
const functions = ["new", "set_icon_full", "set_menu", "set_status", "set_title"];

if (process.platform === "linux") {
  const buildDir = process.env.ELECTROBUN_BUILD_DIR!;
  const [app] = readdirSync(buildDir);
  execFileSync(
    "cc",
    [
      "-shared",
      "-fPIC",
      `-Wl,-soname,${library}`,
      "-o",
      join(buildDir, app!, "bin", library),
      "-xc",
      "-",
    ],
    {
      input: functions.map((name) => `void *app_indicator_${name}(void) { return 0; }\n`).join(""),
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
}
