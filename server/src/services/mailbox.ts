import { ImapFlow } from 'imapflow';
import { z } from 'zod';
import type { ImportResult } from '../contracts.ts';
import type { Db } from '../db/database.ts';
import { addDays, todayIso } from '../lib/dates.ts';
import { HttpError } from '../lib/errors.ts';
import { looksLikeMetroReceipt, readEmail } from '../parsers/metroReceiptEmail.ts';
import { importFile } from './importer.ts';

/**
 * Fetches Metro receipt emails straight from your mailbox to this computer.
 *
 * The connection goes from here to your mail provider and nowhere else. It is
 * read-only by construction: the mailbox is opened with EXAMINE, so the server
 * itself rejects any change, and messages are read with PEEK, so they stay
 * unread. Only messages from the receipt senders are searched for, and only
 * ones that are receipts are kept.
 */

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_MESSAGE_BYTES = 5 * 1024 * 1024;

const MailEnvSchema = z.object({
  IMAP_HOST: z.string().trim().min(1).default('imap.gmail.com'),
  IMAP_PORT: z.coerce.number().int().min(1).max(65535).default(993),
  IMAP_USER: z.string().trim().min(1, 'set your email address'),
  IMAP_PASSWORD: z.string().trim().min(1, 'set an app password, not your normal password'),
  IMAP_MAILBOX: z.string().trim().min(1).default('INBOX'),
  RECEIPT_SENDERS: z.string().default('transaction-metro.ca,metro.ca'),
});

export interface MailConfig {
  host: string;
  port: number;
  /** Always TLS, except to this computer itself (which is how the tests run). */
  secure: boolean;
  user: string;
  password: string;
  mailbox: string;
  senders: string[];
}

export function loadMailConfig(env: NodeJS.ProcessEnv = process.env): MailConfig {
  // A blank line in .env means "not set".
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value?.trim()));
  const parsed = MailEnvSchema.safeParse(present);
  if (!parsed.success) {
    // Names only: a value here could be the password.
    const problems = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Mail settings are missing or invalid: ${problems}. See "Fetch Metro receipts" in the README.`);
  }
  const e = parsed.data;
  return {
    host: e.IMAP_HOST,
    port: e.IMAP_PORT,
    secure: !LOOPBACK.has(e.IMAP_HOST),
    user: e.IMAP_USER,
    // Google shows app passwords in groups of four; the spaces are not part of them.
    password: e.IMAP_HOST.endsWith('gmail.com') ? e.IMAP_PASSWORD.replace(/\s+/g, '') : e.IMAP_PASSWORD,
    mailbox: e.IMAP_MAILBOX,
    senders: e.RECEIPT_SENDERS.split(',').map((s) => s.trim()).filter(Boolean),
  };
}

export interface FetchSummary {
  /** Messages from the receipt senders in the date range. */
  found: number;
  imported: number;
  alreadyImported: number;
  /** Flyers and other mail from the same senders. */
  notReceipts: number;
  receiptsLinked: number;
  /** Receipts whose printed totals did not match what was read. */
  unverified: string[];
  failed: string[];
}

/** Downloads the raw messages. Nothing is written to disk. */
async function download(config: MailConfig, since: string): Promise<Uint8Array[]> {
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.password },
    logger: false, // the protocol log would contain message contents
    ...(config.secure ? { tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' as const } } : { doSTARTTLS: false }),
  });
  // Without a listener a dropped connection would crash the process; the awaiting call rejects with the reason.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (error) {
    const refused = Boolean((error as { authenticationFailed?: boolean }).authenticationFailed);
    throw new Error(
      refused
        ? 'The mail server rejected the sign-in. For Gmail, use an app password (needs 2-Step Verification), not your normal password.'
        : `Could not connect to ${config.host}:${config.port}.`,
      { cause: error },
    );
  }
  try {
    await client.mailboxOpen(config.mailbox, { readOnly: true });
    const uids = new Set<number>();
    for (const sender of config.senders) {
      const matches = await client.search({ from: sender, since }, { uid: true });
      for (const uid of matches || []) uids.add(uid);
    }
    const messages: Uint8Array[] = [];
    for (const uid of [...uids].sort((a, b) => a - b)) {
      const message = await client.fetchOne(String(uid), { source: { maxLength: MAX_MESSAGE_BYTES } }, { uid: true });
      if (message && message.source) messages.push(new Uint8Array(message.source));
    }
    return messages;
  } finally {
    await client.logout().catch(() => client.close());
  }
}

export async function fetchReceipts(db: Db, config: MailConfig, options: { days: number; dryRun?: boolean }): Promise<FetchSummary> {
  const messages = await download(config, addDays(todayIso(), -options.days));
  const summary: FetchSummary = {
    found: messages.length, imported: 0, alreadyImported: 0, notReceipts: 0, receiptsLinked: 0, unverified: [], failed: [],
  };
  for (const bytes of messages) {
    const email = await readEmail(bytes).catch(() => null);
    if (!email || !looksLikeMetroReceipt(email)) {
      summary.notReceipts++;
      continue;
    }
    const sent = email.date ? new Date(email.date) : null;
    const day = sent && !Number.isNaN(sent.getTime()) ? sent.toISOString().slice(0, 10) : 'undated';
    let result: ImportResult;
    try {
      // ai: null, always. A receipt from your mailbox is never sent to a model, whatever the settings say.
      result = await importFile({ db, ai: null, redactTerms: [] }, { bytes, filename: `metro-receipt-${day}.eml`, dryRun: options.dryRun ?? false });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      summary.failed.push(`${day}: ${error.message}`);
      continue;
    }
    if (result.status === 'duplicate' || result.rowsInserted === 0) summary.alreadyImported++;
    else summary.imported++;
    summary.receiptsLinked += result.receiptsLinked;
    if (result.reconciled === false && result.status !== 'duplicate') summary.unverified.push(day);
  }
  return summary;
}
