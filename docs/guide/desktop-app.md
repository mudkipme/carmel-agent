# Desktop app

The desktop app runs Carmel Agent in its own window on Linux, macOS, and Windows. It can run a server on your computer, connect to servers you already have, and switch between them from the bar on the left. The app brings its own interface and uses only a server's API, so a remote server needs no web client. Used only with remote servers, it runs nothing else on your computer.

Installers are attached to each [release](https://github.com/mudkipme/carmel-agent/releases):

| System               | File                                         |
| -------------------- | -------------------------------------------- |
| Linux, x64 or arm64  | `linux-….AppImage` or `linux-…-Setup.tar.gz` |
| macOS, Apple silicon | `macos-arm64-….dmg`                          |
| Windows, x64         | `win-x64-…-Setup.zip`                        |

To try the latest changes before a release, download the [pre-release](https://github.com/mudkipme/carmel-agent/releases/tag/desktop-main), which is rebuilt as `main` changes.

On macOS, drag the app from the disk image to **Applications**. On Linux, the AppImage runs without installation:

```sh
chmod +x linux-x64-CarmelAgent.AppImage
./linux-x64-CarmelAgent.AppImage
```

The archive installs the app and adds it to your applications menu: unpack it and run `./installer`.

Both need glibc 2.38 or later, as in Ubuntu 24.04, Debian 13, and Fedora 39, and WebKitGTK 4.1, which most desktop distributions include or package as `libwebkit2gtk-4.1-0` or `webkit2gtk4.1`.

::: warning Unsigned Windows installer
The Windows installer is not signed yet, so SmartScreen asks for confirmation. The macOS app is signed and notarized.
:::

## Run a server on this computer

Choose **This computer**, then **Set up**. The server is part of the app and starts within seconds. It has one user, so there is no account to create or sign in to. When it is ready, [add a provider](/guide/quick-start#_5-add-a-provider-and-a-model).

Only the app can use this server: it opens no network port, not even on `127.0.0.1`, so there are no API keys and conversations cannot be [shared by link](/guide/chat#sharing-a-conversation). It stops when you close the app, and schedules and messaging apps work only while it is open. For a server that is always on or that other devices can reach, [install it with Compose](/self-hosting/installation) and connect to it as a remote server.

### Container runtime

Commands, Git, the terminal, the browser, stdio MCP servers, and Knowledge run in containers, away from your own files. They need a container runtime. Without one, everything else works, including chat and the agent's file tools.

The app suggests a runtime, offers to install the default one if it is missing, and downloads the runner image in the background while you use the server. The image takes several gigabytes. Choose **None** to skip this; you can pick a runtime later under **Settings → Server**.

| System  | Default runtime                                                                                | Installed for you with                                    | Also works with                      |
| ------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------ |
| Linux   | Rootless Podman                                                                                | Your package manager: `apt`, `dnf`, `pacman`, or `zypper` | Docker, without user namespace remap |
| macOS   | [Apple Container](https://github.com/apple/container), on Apple silicon with macOS 26 or later | Apple's signed installer                                  | Docker or Podman, once running       |
| Windows | [WSL Containers](https://learn.microsoft.com/windows/wsl/) (`wslc`), WSL 3.0.5 or later        | `wsl --install` and `wsl --update`; may need a restart    | Docker or Podman, once running       |

Installing a runtime asks for your administrator password. On image-based Linux systems, such as Fedora Atomic desktops, install Podman yourself if it is missing.

A bar at the top shows the progress. If the runtime cannot be used, its settings show why and let you try again.

### Settings

**Settings**, at the bottom left, has a **Server** section that renames, stops, or deletes the server and changes its container runtime. **Environment variables** accepts one `NAME=value` per line from the [environment variable reference](/reference/environment-variables); saving restarts a running server.

Installing a new version of the app updates the server. **Update runner image** downloads the latest runner; to stay on one version, set `CARMEL_BASH_IMAGE`:

```dotenv
CARMEL_BASH_IMAGE=ghcr.io/mudkipme/carmel-agent-runner:v0.1.0
```

Runners get 2 CPUs and 2 GB of memory unless you set `CARMEL_BASH_CPUS` and `CARMEL_BASH_MEMORY_MB`.

### Data and backups

**Open data folder** shows everything the server stores, and its log in `server.log`. Stop the server before you copy the folder, and keep `secret.key`: saved credentials cannot be read without it.

**Delete server** permanently removes the server and this folder.

### Differences on macOS and Windows

These systems run containers in a virtual machine, so a local server differs from one on Linux:

- [GPU passthrough](/self-hosting/sandbox#gpu-passthrough) is unavailable.
- With WSL Containers, `CARMEL_BASH_PIDS_LIMIT` has no effect.
- On Windows, a [mount](/self-hosting/sandbox#mounts) of `C:\Users\me\notes` appears to the agent as `/mnt/c/Users/me/notes` unless you give it another path.

## Connect to a remote server

Choose **Remote server** and enter its address, such as `https://agent.example.com`. Each server keeps its own sign-in, and single sign-on opens in a separate window. Links open in your default browser, and downloads are saved to your **Downloads** folder.

Use HTTPS for servers on other machines. Plain HTTP also works, but anyone on the network can read your password and conversations.

The app and the server should be the same version, or features that only one of them knows may not work. A server behind a proxy that asks for its own browser sign-in cannot be used, because the app cannot reach its API.
