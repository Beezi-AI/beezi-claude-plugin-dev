import { parseAccountFlag } from '../lib/accounts.mjs';
import { rememberSkip } from '../lib/relogin-reminder.mjs';
import { UserError, friendlyMessage } from '../lib/friendly-error.mjs';
import { isEntryScript } from '../lib/entry-script.mjs';

// The re-login prompt's "Skip" answer: `relogin.mjs skip --account <key>` saves the current break so it is not raised again.
const USAGE = 'Usage: relogin.mjs skip --account <key>';

export async function relogin(argv, now = Date.now()) {
  const { account, rest } = await parseAccountFlag(argv);
  if (account == null || rest.length !== 1 || rest[0] !== 'skip') throw new UserError(USAGE);
  rememberSkip(account, now);
  console.log(`skipped account=${account}`);
}

if (isEntryScript(import.meta.url)) {
  relogin(process.argv.slice(2)).catch((error) => {
    console.error(`\n✗ ${friendlyMessage(error)}`);
    process.exit(1);
  });
}
