import Electrobun, {
  ApplicationMenu,
  BrowserView,
  BrowserWindow,
  PATHS,
  Utils,
} from "electrobun/main";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DesktopRPC, MenuLabels, Result } from "../shared/types.ts";
import { DesktopApp } from "./desktop-app.ts";
import { toAppError } from "./errors.ts";
import { signInWithProvider } from "./provider-sign-in.ts";
import { detectRuntimes } from "./runtimes.ts";
import { claimSingleInstance } from "./single-instance.ts";

const attempt = async <T>(operation: () => T | Promise<T>): Promise<Result<T>> => {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error: toAppError(error) };
  }
};

if (!(await claimSingleInstance(Utils.paths.userData, () => window.activate()))) process.exit(0);

const app = new DesktopApp({
  dataDir: Utils.paths.userData,
  programDir: join(PATHS.RESOURCES_FOLDER, "app", "server"),
  onChange: (state) => rpc.send.stateChanged(state),
  onApiEvent: (event) => rpc.send.api(event),
});

const rpc = BrowserView.defineRPC<DesktopRPC>({
  handlers: {
    requests: {
      getState: () => app.state,
      detectRuntimes: () => detectRuntimes(),
      addLocal: (params) => attempt(() => app.addLocal(params)),
      addRemote: (params) => attempt(() => app.addRemote(params)),
      updateEnvironment: (params) => attempt(() => void app.update(params)),
      removeEnvironment: ({ id }) => attempt(() => app.remove(id)),
      activate: ({ id }) => void app.activate(id),
      start: ({ id }) => void app.start(id),
      stop: ({ id }) => void app.stop(id),
      prepareRunner: ({ id, ...options }) => void app.prepareRunner(id, options),
      setMenuLabels: (labels) => void setApplicationMenu(labels),
      signInWithProvider: ({ id }) => signInWithProvider(app.serverUrl(id), "Carmel Agent"),
      openExternal: ({ url }) => {
        openExternal(url);
        return undefined;
      },
      openDataDir: ({ id }) => {
        const dir = app.environmentDir(id);
        mkdirSync(dir, { recursive: true });
        Utils.openPath(dir);
        return undefined;
      },
      showFile: ({ file }) => {
        Utils.showItemInFolder(file);
        return undefined;
      },
    },
    messages: {
      api: ({ environmentId, command }) => app.handleApi(environmentId, command),
      download: ({ id, environmentId, path }) =>
        void attempt(() => app.download(environmentId, path, Utils.paths.downloads)).then(
          (result) => rpc.send.downloaded({ id, result }),
        ),
    },
  },
});

function openExternal(link: string) {
  const url = app.publicUrl(link);
  // Pages choose this URL, and other schemes can start local programs.
  if (url && /^https?:\/\//i.test(url)) Utils.openExternal(url);
}

const isMac = process.platform === "darwin";
let quitLabels = { quit: "Quit", confirmQuit: "Quit Carmel Agent?", cancel: "Cancel" };

function setApplicationMenu(labels: MenuLabels) {
  quitLabels = labels;
  ApplicationMenu.setApplicationMenu([
    {
      label: "Carmel Agent",
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "showAll" },
        { type: "separator" },
        isMac ? { label: labels.quit, action: "quit", accelerator: "q" } : { role: "quit" },
      ],
    },
    {
      label: labels.edit,
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: labels.view,
      submenu: [
        { label: labels.reload, action: "reload", accelerator: "r" },
        { role: "toggleFullScreen" },
      ],
    },
    {
      label: labels.window,
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        isMac ? { label: labels.close, action: "close", accelerator: "w" } : { role: "close" },
      ],
    },
  ]);
}

ApplicationMenu.on("application-menu-clicked", (event) => {
  const { action } = (event as { data: { action: string } }).data;
  if (action === "reload") rpc.send.reloadActive(undefined);
  if (action === "close") window.requestClose();
  if (action === "quit") Utils.quit();
});

let quitState: "idle" | "pending" | "ready" = "idle";
Electrobun.events.on("before-quit", (event) => {
  if (quitState === "ready") return;
  event.response = { allow: false };
  if (quitState === "pending") return;
  quitState = "pending";
  void requestQuit().catch((error) => {
    quitState = "idle";
    console.error("Unable to quit:", error);
  });
});

async function requestQuit() {
  if (isMac) {
    const { response } = await Utils.showMessageBox({
      type: "question",
      message: quitLabels.confirmQuit,
      buttons: [quitLabels.quit, quitLabels.cancel],
      cancelId: 1,
    });
    if (response !== 0) {
      quitState = "idle";
      return;
    }
  }
  await app.shutdown().catch((error) => console.error("Unable to stop local servers:", error));
  quitState = "ready";
  Utils.quit();
}

const window = new BrowserWindow({
  title: "Carmel Agent",
  url: "views://main/index.html",
  frame: { x: 80, y: 60, width: 1280, height: 860 },
  // This window can control the app, so no other site may load in it.
  navigationRules: JSON.stringify(["^*", "views://main/*"]),
  rpc,
});
if (isMac) {
  Electrobun.events.on(`will-close-${window.id}`, (event) => {
    if (quitState === "ready") return;
    event.response = { allow: false };
    window.hide();
  });
  Electrobun.events.on("reopen", () => window.show());
}
Electrobun.events.on(`new-window-open-${window.webviewId}`, (event) => {
  const { detail } = (event as { data: { detail: string | { url: string } } }).data;
  openExternal(typeof detail === "string" ? detail : detail.url);
});
app.openActive();
