import path from 'path';
import { fileURLToPath } from 'url';
import { spawnDetached } from './background-spawn.mjs';

const REPORT_WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'report-worker.mjs');

// SessionEnd hooks share a 1.5 s budget that a plugin's own timeout does not raise, and Claude Code
// cancels the hook when it runs out. The hook only hands its input to a detached worker and ends,
// so the final checkpoint runs after the session has closed. Imports stay at path, url and spawn.
export function launchReportWorker(input, deps = {}) {
  if (input == null || input.session_id == null) return false;
  const args = [input.session_id, input.transcript_path, input.cwd].map((v) => (v == null ? '' : String(v)));
  return spawnDetached(REPORT_WORKER, deps, args);
}

export function reportInputFromArgs(args) {
  const [sessionId, transcriptPath, cwd] = args.map((v) => (v === '' || v == null ? undefined : v));
  return { session_id: sessionId, transcript_path: transcriptPath, cwd };
}
