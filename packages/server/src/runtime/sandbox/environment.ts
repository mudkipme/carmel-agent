export const containerWorkspace = "/workspace";
export const containerHome = "/home/agent";
export const containerVenv = `${containerHome}/.venvs/default`;
export const containerPath = `${containerVenv}/bin:${containerHome}/.npm-global/bin:${containerHome}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

export const runnerEnvironment = {
  HOME: containerHome,
  VIRTUAL_ENV: containerVenv,
  PATH: containerPath,
  NPM_CONFIG_PREFIX: `${containerHome}/.npm-global`,
  TERM: "xterm-256color",
  LANG: "C.UTF-8",
  AGENT_BROWSER_SESSION: "carmel",
  // Folders shared from Windows belong to root in the container, which Git would refuse to use.
  ...(process.platform === "win32"
    ? {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "*",
      }
    : {}),
};

// Chromium's process locks refer to the previous container's PID/hostname; the
// rest of the profile is persistent. Only run in a freshly started container
// after the previous one is confirmed removed.
const cleanBrowserProfileBody = String.raw`for (const name of ['SingletonCookie', 'SingletonSocket', 'SingletonLock']) {
  const file = path.join(profile, name);
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) throw new Error('Unexpected browser profile lock type: ' + name);
    fs.unlinkSync(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}`;

export const prepareBrowserProfileScript = `const fs = require('node:fs');\nconst path = require('node:path');\nconst profile = process.argv[1];\n${cleanBrowserProfileBody}\n`;

// Run before executing any agent code. Bind mounts hide directories created in
// the image, so initialize the Python environment and clear stale Chromium
// singleton links here as the sandbox user.
export const prepareRunnerScript = `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const [uid, gid, workspace, ownership] = process.argv.slice(1);
if (process.getuid() !== Number(uid) || process.getgid() !== Number(gid) || process.getuid() === 0) throw new Error('Sandbox user mapping did not take effect');
for (const dir of [workspace, '/tmp', process.env.HOME]) {
  fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
}
for (const dir of ownership === 'any-owner' ? [] : ['/tmp', process.env.HOME]) {
  const stat = fs.statSync(dir);
  if (stat.uid !== Number(uid) || stat.gid !== Number(gid)) throw new Error('Incorrect owner of ' + dir + '; check the host UID/GID and existing data ownership');
}
const venv = process.env.VIRTUAL_ENV;
const check = spawnSync('/usr/bin/python3', ['-c', 'import sys; print(str(sys.version_info.major) + "." + str(sys.version_info.minor))'], { encoding: 'utf8' });
if (check.status !== 0) throw new Error('Runner image requires Python 3 and python3-venv');
const version = check.stdout.trim();
const marker = venv + '/.carmel-python-version';
if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() !== version) throw new Error('Runner Python version changed; move aside ' + venv + ' and reinstall its packages');
if (!fs.existsSync(marker)) {
  const result = spawnSync('/usr/bin/python3', ['-m', 'venv', venv], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Cannot initialize the agent Python environment; rebuild the runner with python3-venv');
  fs.writeFileSync(marker, version);
}
const ready = spawnSync(venv + '/bin/python', ['-m', 'pip', '--version'], { stdio: 'inherit' });
if (ready.status !== 0) throw new Error('The persistent Python environment is incomplete; move aside ' + venv + ' and reinstall its packages');
const profile = path.join(process.env.HOME, '.agent-browser/profile');
${cleanBrowserProfileBody}
`;
