import fs from 'fs';
import path from 'path';

// Marker stored in gitRoots when git threw or printed nothing for a candidate root.
export const FAILED = Symbol('FAILED');

// Env vars that change where git's repository discovery starts, stops or looks.
export const DISCOVERY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_COMMON_DIR',
];

// True when any of DISCOVERY_ENV is set: git may then answer for a repository other than the checkout's own.
export function discoveryEnvSet(env) {
  return DISCOVERY_ENV.some((key) => env[key] !== undefined);
}

// True when `root` is an answer git itself gave fastRepoRoot this run (never a guess or a failure).
export function gitAnsweredRoot(gitRoots, root) {
  for (const v of gitRoots.values()) if (v === root) return true;
  return false;
}

export function exists(lstatSync, p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// One spelling per win32 path: slashes and the drive letter's case only, since a folder can be case-sensitive.
const win32Spelling = (p) => p.replace(/\//g, '\\').replace(/^[a-z]:/, (drive) => drive.toUpperCase());

// True when realpath left the path exactly as path.resolve spells it; win32 compares its win32Spelling.
function sameLogicalPath(real, dir, platform) {
  const logical = path.resolve(dir);
  if (platform !== 'win32') return real === logical;
  return win32Spelling(real) === win32Spelling(logical);
}

// Nearest level at or above realpath(dir) holding a `.git` entry, or null wherever git's own walk could differ.
function candidateRoot(dir, realpath, statSync, lstatSync, platform) {
  let level;
  let dev;
  try {
    level = realpath(dir);
    if (!sameLogicalPath(level, dir, platform)) return null;
    const st = statSync(level);
    if (!st.isDirectory()) return null;
    dev = st.dev;
  } catch {
    return null;
  }
  if (level.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) return null;
  for (;;) {
    try {
      if (statSync(level).dev !== dev) return null;
    } catch {
      return null;
    }
    if (exists(lstatSync, path.join(level, '.git'))) return level;
    if (exists(lstatSync, path.join(level, 'HEAD'))) return null; // git may stop here as a bare repository
    const parent = path.dirname(level);
    if (parent === level) return null;
    level = parent;
  }
}

// Returns git's own repo root for `dir`, found with one `git rev-parse --show-toplevel` per candidate root,
// or undefined when the shortcut cannot guarantee git's answer (the caller then takes today's path).
export function fastRepoRoot(gitImpl, dir, gitRoots, deps = {}) {
  const {
    env = process.env,
    realpath = fs.realpathSync.native,
    statSync = fs.statSync,
    lstatSync = fs.lstatSync,
    platform = process.platform,
  } = deps;
  if (discoveryEnvSet(env)) return undefined;
  const root = candidateRoot(dir, realpath, statSync, lstatSync, platform);
  if (root === null) return undefined;
  if (gitRoots.has(root)) {
    const known = gitRoots.get(root);
    return known === FAILED ? undefined : known;
  }
  let answer;
  try {
    answer = gitImpl(['rev-parse', '--show-toplevel'], root).trim();
  } catch {
    answer = '';
  }
  if (answer === '') {
    gitRoots.set(root, FAILED);
    return undefined;
  }
  gitRoots.set(root, answer);
  return answer;
}
