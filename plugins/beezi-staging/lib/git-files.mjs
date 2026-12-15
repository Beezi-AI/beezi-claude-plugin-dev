import fs from 'fs';
import os from 'os';
import path from 'path';
import { discoveryEnvSet as envSet, exists as existsWith } from './repo-root-fast.mjs';

// Git-free readers of a checkout's own git files. Each answers only when it is sure to match what
// git itself would print; otherwise it returns undefined/null and the caller asks git as before.

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// { gitDir, commonDir } for a working-tree root, or null. `.git` directory: both are it. `.git` file
// (`gitdir: X`, relative to the root): gitDir is X; commonDir follows X/commondir when present
// (linked worktree), else is X itself (submodule).
export function gitDirsOf(root) {
  try {
    const dotGit = path.join(root, '.git');
    if (fs.statSync(dotGit).isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    const m = fs.readFileSync(dotGit, 'utf-8').match(/^gitdir:\s*(.+)\s*$/m);
    if (!m) return null;
    let gitDir = m[1].trim();
    if (!path.isAbsolute(gitDir)) gitDir = path.resolve(root, gitDir);
    let commonDir = gitDir;
    try {
      const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf-8').trim();
      commonDir = path.isAbsolute(rel) ? rel : path.resolve(gitDir, rel);
    } catch { /* submodule, or a worktree without commondir: refs live in the git dir */ }
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

// True when an env var may point git's discovery somewhere other than the checkout's own `.git`.
function discoveryEnvSet(deps) {
  return envSet(deps.env == null ? process.env : deps.env);
}

function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

// Env vars that make git read config from a place none of configFiles() covers.
const CONFIG_ENV = ['GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'];

// The config files `git remote get-url origin` reads for this checkout, by role (the system-wide one aside).
function configFiles(dirs, env) {
  const home = env.HOME == null || env.HOME === '' ? os.homedir() : env.HOME;
  const xdg = env.XDG_CONFIG_HOME == null || env.XDG_CONFIG_HOME === '' ? path.join(home, '.config') : env.XDG_CONFIG_HOME;
  return {
    local: path.join(dirs.commonDir, 'config'),
    worktree: path.join(dirs.gitDir, 'config.worktree'),
    global: path.join(home, '.gitconfig'),
    xdg: path.join(xdg, 'git', 'config'),
  };
}

// Size and mtime of the files git's reflog and origin answers are read from: `logs/HEAD` in the git
// dir, and each config file git reads (each null when unreadable). Null when git may look elsewhere;
// `config` null when git reads config no stamp sees.
export function gitFileStamps(root, deps = {}) {
  if (discoveryEnvSet(deps)) return null;
  const dirs = gitDirsOf(root);
  if (dirs == null) return null;
  const env = deps.env == null ? process.env : deps.env;
  let config = null;
  if (!CONFIG_ENV.some((key) => env[key] !== undefined)) {
    const files = configFiles(dirs, env);
    config = {};
    for (const role of Object.keys(files)) config[role] = stampOf(files[role]);
  }
  return { logs: stampOf(path.join(dirs.gitDir, 'logs', 'HEAD')), config };
}

// False when any config file git reads has an [include]/[includeIf]: the included files carry no stamp.
export function originCacheable(root, deps = {}) {
  const dirs = gitDirsOf(root);
  if (dirs == null) return false;
  const files = configFiles(dirs, deps.env == null ? process.env : deps.env);
  for (const role of Object.keys(files)) {
    let text;
    try { text = fs.readFileSync(files[role], 'utf-8'); } catch { continue; }
    if (/^\s*\[\s*include/im.test(text)) return false;
  }
  return true;
}

const exists = (p) => existsWith(fs.lstatSync, p);

function packedRefNames(commonDir) {
  const names = new Set();
  let text;
  try { text = fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf-8'); } catch { return names; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line[0] === '#' || line[0] === '^') continue;
    const space = line.indexOf(' ');
    if (space !== -1) names.add(line.slice(space + 1));
  }
  return names;
}

// What `git rev-parse --abbrev-ref HEAD` prints for `root`, or undefined when it cannot be sure:
// discovery env set, reftable, a HEAD it cannot read plainly, an unborn branch (git errors), or a
// name git's strict shortening would find ambiguous (X, refs/X, refs/tags/X, refs/remotes/X, refs/remotes/X/HEAD).
export function headBranchFromFiles(root, deps = {}) {
  if (discoveryEnvSet(deps)) return undefined;
  const dirs = gitDirsOf(root);
  if (dirs == null) return undefined;
  const { gitDir, commonDir } = dirs;
  if (exists(path.join(commonDir, 'reftable'))) return undefined;
  let head;
  try {
    const headPath = path.join(gitDir, 'HEAD');
    if (!fs.lstatSync(headPath).isFile()) return undefined; // a symlinked HEAD reads as its target's oid
    head = fs.readFileSync(headPath, 'utf-8').trim();
  } catch {
    return undefined;
  }
  if (OID_RE.test(head)) return 'HEAD';
  const m = /^ref: refs\/heads\/(.+)$/.exec(head);
  // A name git's refname check would reject must not become a path outside the refs dir.
  if (!m || m[1].indexOf('..') !== -1 || m[1].indexOf('\\') !== -1) return undefined;
  const name = m[1];
  const packed = packedRefNames(commonDir);
  let loose = null;
  try { loose = fs.readFileSync(path.join(commonDir, 'refs', 'heads', name), 'utf-8').trim(); } catch { /* not loose */ }
  if (!(loose != null && OID_RE.test(loose)) && !packed.has(`refs/heads/${name}`)) return undefined;
  const refDirs = gitDir === commonDir ? [gitDir] : [gitDir, commonDir];
  const rivals = [name, `refs/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`];
  for (const ref of rivals) {
    if (packed.has(ref) || refDirs.some((d) => exists(path.join(d, ref)))) return undefined;
  }
  return name;
}
