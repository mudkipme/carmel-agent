// Bundles the server into a self-contained `dist`, which the Docker image runs
// without node_modules. Development and tests run the sources directly.
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const serverRoot = fileURLToPath(new URL("../", import.meta.url));
const dist = join(serverRoot, "dist");
const resolve = (specifier: string) => fileURLToPath(import.meta.resolve(specifier));

// Path of a source file as the bundle sees it, relative to `dist`. The server's
// own files keep their place, so `../../drizzle/` and the like still resolve;
// dependencies appear under `dist/node_modules/<package>`.
function bundledPath(file: string) {
  const index = toPosix(file).lastIndexOf("/node_modules/");
  return toPosix(index === -1 ? relative(dist, file) : file.slice(index + 1));
}

function toPosix(file: string) {
  return file.replaceAll(sep, "/");
}

function packageRoot(file: string) {
  return file.match(/^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/)?.[0];
}

const packagesReadingOwnFiles = new Set<string>();

// Node starts these by a URL relative to the module that owns them.
const workers = [
  resolve("@earendil-works/pi-codemode/worker"),
  join(dirname(resolve("@earendil-works/pi-durable/images/pi-images/node")), "node-worker.js"),
];

rmSync(dist, { recursive: true, force: true });
const { output } = await build({
  cwd: serverRoot,
  platform: "node",
  input: {
    index: "src/index.ts",
    "create-user": "src/cli/create-user.ts",
    migrate: "src/cli/migrate.ts",
    "check-workers": "src/cli/check-workers.ts",
    ...Object.fromEntries(workers.map((file) => [bundledPath(file).replace(/\.js$/, ""), file])),
  },
  external: ["better-sqlite3", "canvas"],
  plugins: [
    {
      name: "preserve-source-urls",
      transform: {
        filter: { id: /^(?:\/|[A-Z]:).*\.[cm]?[jt]s$/i, code: /import\.meta\.url|\b__dirname\b/ },
        handler(code, id) {
          const root = packageRoot(id);
          if (root) packagesReadingOwnFiles.add(root);
          const url = `new URL(${JSON.stringify(bundledPath(id))}, __DIST_URL__).href`;
          const usesDirname =
            /\b__dirname\b/.test(code) && !/\b(?:const|let|var)\s+__dirname\b/.test(code);
          return (
            (usesDirname
              ? `var __dirname = process.getBuiltinModule("node:url").fileURLToPath(new URL(".", ${url}));`
              : "") + code.replaceAll("import.meta.url", () => url)
          );
        },
      },
    },
  ],
  output: {
    dir: dist,
    format: "esm",
    entryFileNames: "[name].js",
    chunkFileNames: "chunks/[name]-[hash].js",
    banner: (chunk) =>
      `const __DIST_URL__ = new URL("${"../".repeat(chunk.fileName.split("/").length - 1) || "./"}", import.meta.url);`,
  },
});

function copyFromPackage(root: string, files: string[]) {
  for (const file of ["package.json", ...files])
    cpSync(join(root, file), join(dist, bundledPath(root), file), { recursive: true });
}

for (const root of packagesReadingOwnFiles) copyFromPackage(root, []);

const runtimePackages = [
  ["@earendil-works/pi-codemode", "quickjs-wasi/quickjs.wasm"],
  ["@earendil-works/pi-durable/images/pi-images/node", "@earendil-works/pi-images/pi-images.wasm"],
].map(([owner, specifier]) => {
  const file = createRequire(resolve(owner)).resolve(specifier);
  const root = packageRoot(file)!;
  copyFromPackage(root, [relative(root, file)]);
  return root;
});

// better-sqlite3 ships an addon per platform. Open a database to find the one
// this platform loads, and leave the others behind.
const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
new Database(":memory:").close();
const sqliteRoot = packageRoot(require.resolve("better-sqlite3"))!;
const addon = Object.keys(require.cache).find(
  (file) => file.startsWith(sqliteRoot) && file.endsWith(".node"),
)!;
copyFromPackage(sqliteRoot, ["lib", relative(sqliteRoot, addon)]);
runtimePackages.push(sqliteRoot);

const bundledPackages = output.flatMap((item) =>
  item.type === "chunk" ? item.moduleIds.map(packageRoot).filter((root) => root !== undefined) : [],
);
const notices = [...new Set([...bundledPackages, ...runtimePackages])].map((root) => {
  const { name, version, license } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const texts = readdirSync(root)
    .filter((file) => /^(licen[cs]e|copying|notice)/i.test(file))
    .map((file) => readFileSync(join(root, file), "utf8").trim());
  return [`${name}@${version} (${license ?? "see below"})`, ...texts].join("\n\n");
});
writeFileSync(
  join(dist, "THIRD_PARTY_LICENSES.txt"),
  `${notices.sort().join(`\n\n${"-".repeat(80)}\n\n`)}\n`,
);
