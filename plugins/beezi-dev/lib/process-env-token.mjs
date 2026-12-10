import { execFileSync } from 'child_process';
import fs from 'fs';
import { keyFingerprint } from './oauth-identity.mjs';

// The OAuth token the running claude process was launched with, read from its own environment:
// the one place a token exported in a shell profile, or the desktop app's sign-in, is visible to a
// hook (Claude Code strips it from every child). macOS and Linux only, Windows has no process tier.
// The value never leaves this process.
const PREFIX = 'CLAUDE_CODE_OAUTH_TOKEN=';
const ACCOUNT_PREFIX = 'CLAUDE_CODE_ACCOUNT_UUID=';
const PS_TIMEOUT_MS = 2000;
const TOKEN_SHAPE = /^sk-ant-oat\d+-[A-Za-z0-9_-]+$/;
// The desktop app and the SDKs set the variable to their own sign-in token; only the CLI and
// VS Code launch env carries a user's setup token.
const SETUP_TOKEN_ENTRYPOINTS = ['', 'cli', 'claude-vscode'];
const DESKTOP_ENTRYPOINT = 'claude-desktop';

function runPs(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: PS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
}

function lastValue(entries, prefix) {
  const hit = entries.filter((entry) => entry.startsWith(prefix)).pop();
  return hit == null ? null : hit.slice(prefix.length);
}

// ps -E prints the arguments, then the environment; only the text after the arguments is read.
function darwinEnvEntries(run, pid) {
  const full = String(run('/bin/ps', ['-Eww', '-o', 'command=', '-p', pid]));
  if (full.indexOf(PREFIX) === -1) return [];
  const argv = String(run('/bin/ps', ['-ww', '-o', 'command=', '-p', pid])).replace(/\s+$/, '');
  return full.startsWith(argv) ? full.slice(argv.length).split(/\s+/) : [];
}

function accept(value) {
  if (value == null) return null;
  const token = value.trim();
  return TOKEN_SHAPE.test(token) && keyFingerprint(token) != null ? token : null;
}

// -> the process's env entries, or null on a platform with no process tier. Throws on a failed read.
function envEntries(pid, deps) {
  const platform = deps.platform == null ? process.platform : deps.platform;
  if (platform === 'darwin') {
    const run = deps.run == null ? runPs : deps.run;
    return darwinEnvEntries(run, pid);
  }
  if (platform === 'linux') {
    const readFile = deps.readFile == null ? (file) => fs.readFileSync(file, 'utf8') : deps.readFile;
    return String(readFile(`/proc/${pid}/environ`)).split('\0');
  }
  return null;
}

function read(pid, deps) {
  try {
    const entries = envEntries(pid, deps);
    return entries == null ? null : accept(lastValue(entries, PREFIX));
  } catch {
    return null;
  }
}

// One read per claude pid per process, the cached answer including null: a long-lived worker keeps
// the answer it started with after claude exits, and the audit loop runs ps once, not per transcript.
// Only the no-deps path is cached: an injected deps object describes a different machine under test.
const cache = new Map();

// -> the token, or null. Never throws.
export function processEnvOauthToken(env, deps = {}) {
  const pid = env == null ? null : env.CLAUDE_PID;
  if (typeof pid !== 'string' || !/^\d+$/.test(pid)) return null;
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT == null ? '' : env.CLAUDE_CODE_ENTRYPOINT;
  if (SETUP_TOKEN_ENTRYPOINTS.indexOf(entrypoint) === -1) return null;
  const d = deps == null ? {} : deps;
  if (d.platform != null || d.run != null || d.readFile != null) return read(pid, d);
  if (!cache.has(pid)) cache.set(pid, read(pid, d));
  return cache.get(pid);
}

// The desktop app's sign-in token and the account it names, read uncached. -> { token, accountUuid } or null. Never throws.
export function desktopSignIn(env, deps = {}) {
  const pid = env == null ? null : env.CLAUDE_PID;
  if (typeof pid !== 'string' || !/^\d+$/.test(pid)) return null;
  if (env.CLAUDE_CODE_ENTRYPOINT !== DESKTOP_ENTRYPOINT) return null;
  try {
    const entries = envEntries(pid, deps == null ? {} : deps);
    if (entries == null) return null;
    const token = accept(lastValue(entries, PREFIX));
    const accountUuid = lastValue(entries, ACCOUNT_PREFIX);
    return token == null || !accountUuid ? null : { token, accountUuid };
  } catch {
    return null;
  }
}

// Test seam: the process-lifetime cache above would otherwise leak one test's machine into the next.
export function resetProcessEnvTokenCache() {
  cache.clear();
}
