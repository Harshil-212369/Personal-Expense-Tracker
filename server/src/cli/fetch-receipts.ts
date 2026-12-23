/**
 * Fetches Metro receipt emails from your mailbox and imports them:
 *
 *   npm run fetch:receipts -- [--days 365] [--dry-run]
 *
 * Needs IMAP_USER and IMAP_PASSWORD (an app password) in .env. Read-only: it
 * cannot change, delete or mark anything in the mailbox. Safe to run again at
 * any time; receipts already on file are skipped.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/database.ts';
import { fetchReceipts, loadMailConfig } from '../services/mailbox.ts';

for (const file of ['.env', '../.env']) {
  if (existsSync(file)) process.loadEnvFile(file);
}

try {
  const { values } = parseArgs({ options: { days: { type: 'string', default: '365' }, 'dry-run': { type: 'boolean', default: false } } });
  const days = Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('--days must be a whole number from 1 to 3650.');
  const mail = loadMailConfig();
  const db = openDatabase(loadConfig().databasePath);
  try {
    const result = await fetchReceipts(db, mail, { days, dryRun: values['dry-run'] });
    console.log(`${result.found} messages from ${mail.senders.join(' or ')} in the last ${days} days`);
    console.log(`  ${result.imported} receipt(s) ${values['dry-run'] ? 'would be imported' : 'imported'}, ${result.alreadyImported} already on file, ${result.notReceipts} not receipts`);
    if (result.receiptsLinked) console.log(`  ${result.receiptsLinked} matched to a line on your card statement`);
    for (const day of result.unverified) console.log(`  ! receipt of ${day}: the totals do not add up, see the Review page`);
    for (const failure of result.failed) console.error(`  ! could not read ${failure}`);
    process.exitCode = result.failed.length ? 1 : 0;
  } finally {
    db.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
