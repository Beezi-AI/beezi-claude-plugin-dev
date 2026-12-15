import { readHookInput } from '../lib/hook-input.mjs';
import { launchReportWorker } from '../lib/report-launch.mjs';

// SessionEnd: hand the input to scripts/report-worker.mjs and end. Never forces its own exit
// (see lib/shutdown.mjs); the detached child is unref'd, so the module simply ends.
launchReportWorker(readHookInput());
