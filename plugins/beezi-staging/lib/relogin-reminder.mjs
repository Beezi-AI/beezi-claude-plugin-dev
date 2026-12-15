import path from 'path';
import { readJson, writeJsonSecure } from './fs-store.mjs';
import { accountDir } from './paths.mjs';
import { readBrokenSince } from './auth-markers.mjs';

export const RELOGIN_AFTER_MS = 48 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const skipFile = (key) => path.join(accountDir(key), 'relogin-dismissed.json');

// Accounts broken for 48h+ that the user has not skipped for this very break; file reads only.
export function reloginCandidates({ rows, defaultKey, now }) {
  const out = [];
  for (const row of rows) {
    if (row.status !== 'linked' && row.status !== 'revoked') continue;
    try {
      const brokenSince = readBrokenSince(row.key, now);
      if (brokenSince == null || now - brokenSince < RELOGIN_AFTER_MS) continue;
      const skip = readJson(skipFile(row.key));
      if (skip && skip.brokenSince === brokenSince) continue;
      out.push({ key: row.key, email: row.email || row.key, brokenSince, days: Math.floor((now - brokenSince) / DAY_MS) });
    } catch { /* one bad account drops only itself */ }
  }
  const rank = (c) => (c.key === defaultKey ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.email.localeCompare(b.email));
}

// Remembers "don't remind me" for the current break; false when there is nothing to dismiss.
export function rememberSkip(key, now) {
  try {
    const brokenSince = readBrokenSince(key, now);
    if (brokenSince == null) return false;
    writeJsonSecure(skipFile(key), { brokenSince });
    return true;
  } catch {
    return false;
  }
}
