import { readJson, writeJsonSecure } from './fs-store.mjs';
import { debugSettingFile } from './paths.mjs';

let active = null;

// Off until turned on.
export function debugEnabled() {
  const raw = readJson(debugSettingFile());
  return raw != null && raw.enabled === true;
}

export function setDebugEnabled(on) {
  writeJsonSecure(debugSettingFile(), { version: 1, enabled: on === true });
}

// Read once per process, so a hook pays for one file read however much it logs.
export function debugActive() {
  if (active == null) active = debugEnabled();
  return active;
}
