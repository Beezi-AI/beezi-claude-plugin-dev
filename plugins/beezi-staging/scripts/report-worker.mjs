import { runHook, importHookModule } from '../lib/hook-runner.mjs';
import { reportInputFromArgs } from '../lib/report-launch.mjs';
import { exitClean } from '../lib/shutdown.mjs';
import { DIAGNOSTIC_SOURCES } from '../lib/telemetry-codes.mjs';

// The SessionEnd checkpoint, started detached by scripts/report.mjs once the session is closing.
// Unwatched: the unref'd watchdog ends a run that a hung git call or lock wait would keep open.
const WATCHDOG_MS = 2 * 60 * 1000;
setTimeout(() => exitClean(0), WATCHDOG_MS).unref();

const input = reportInputFromArgs(process.argv.slice(2));
runHook(DIAGNOSTIC_SOURCES.REPORT, async () => {
  const mod = await importHookModule('./checkpoint.mjs');
  if (mod != null) await mod.runCheckpoint(input, {}, { emitTimeline: true, final: true, lockWaitMs: mod.CHECKPOINT_LOCK_WAIT_MS });
});
