import fs from 'fs';
import path from 'path';
import { BEEZI_ENV, accountsIndexFile, accountsRoot, beeziHome, pluginRoot, queueDir } from './paths.mjs';
import { apiBase, updateManifestUrl } from './config.mjs';
import { readJson } from './fs-store.mjs';
import { readAuthState, readInflight } from './auth-markers.mjs';
import { readTrackingState } from './tracking.mjs';
import { readUploadStatus, postableQueueFiles } from './upload-worker.mjs';
import { readLocalPlugin, readUpdateCheck } from './update-check.mjs';
import { debugLogSize } from './debug-log.mjs';

// Plain files only: never the credential store or the keychain. The index is read directly because
// listAccounts() migrates a single-account install, which reads the credential store.
const INDEX_VERSION = 1;
const ACCOUNT_KEY = /^[0-9a-f]{8}$/;
const ASK_SUFFIX = '__ask.json';
const USAGE_READING = /^usage-reading-.+\.json$/;

const orNull = (value) => (value == null ? null : value);

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function indexRows() {
  const index = readJson(accountsIndexFile(), null);
  if (index == null || index.version !== INDEX_VERSION || !Array.isArray(index.accounts)) return [];
  return index.accounts.filter((row) => row != null && ACCOUNT_KEY.test(row.key));
}

function accountFacts(row) {
  const auth = readAuthState(row.key);
  const tracking = readTrackingState(row.key) || {};
  return {
    key: row.key,
    email: orNull(row.email),
    status: orNull(row.status),
    auth: { state: orNull(auth.lastState), reason: orNull(auth.lastReason), refreshing: readInflight(row.key) != null },
    tracking: { mode: orNull(tracking.trackingMode), tier: orNull(tracking.tenantTier) },
  };
}

function heldCount() {
  return listDir(accountsRoot())
    .filter((key) => ACCOUNT_KEY.test(key))
    .reduce((n, key) => n + listDir(queueDir(key)).filter((name) => name.endsWith(ASK_SUFFIX)).length, 0);
}

function uploadFacts() {
  const status = readUploadStatus();
  return {
    state: orNull(status.state),
    outcome: orNull(status.outcome),
    lastRunAt: orNull(status.lastRunAt),
    retryAfterAt: orNull(status.retryAfterAt),
    waiting: postableQueueFiles().length,
    held: heldCount(),
  };
}

function updateFacts() {
  const record = readUpdateCheck() || {};
  return {
    checkedAt: orNull(record.checkedAt),
    attemptedAt: orNull(record.attemptedAt),
    latest: orNull(record.latestVersion),
    manifestUrl: orNull(updateManifestUrl()),
  };
}

// The newest plan-usage reading of any Claude config folder; usage-utilization.mjs needs fetchedAtMs.
function planFacts() {
  const readings = listDir(beeziHome())
    .filter((name) => USAGE_READING.test(name))
    .map((name) => readJson(path.join(beeziHome(), name), null))
    .filter((reading) => reading != null && typeof reading.fetchedAtMs === 'number')
    .sort((a, b) => b.fetchedAtMs - a.fetchedAtMs);
  if (readings.length === 0) return null;
  const { fiveHourPct, sevenDayPct, fetchedAtMs } = readings[0];
  return { fiveHourPct: orNull(fiveHourPct), sevenDayPct: orNull(sevenDayPct), at: fetchedAtMs };
}

export async function debugSnapshot(deps = {}) {
  const local = readLocalPlugin(deps);
  return {
    version: local == null ? null : local.version,
    build: BEEZI_ENV,
    apiBase: apiBase(),
    home: beeziHome(),
    pluginRoot: pluginRoot(deps),
    accounts: indexRows().map(accountFacts),
    upload: uploadFacts(),
    update: updateFacts(),
    plan: planFacts(),
    log: { bytes: debugLogSize() },
  };
}
