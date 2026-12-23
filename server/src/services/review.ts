import type { ReviewDecision, ReviewItem, ReviewKind, ReviewQueue } from '../contracts.ts';
import type { Db } from '../db/database.ts';
import { weekdayIndex } from '../lib/dates.ts';
import { notFound } from '../lib/errors.ts';
import { formatCents } from '../lib/money.ts';
import { groupBy } from '../lib/stats.ts';
import { listDecisions, saveDecision, verdicts } from './decisions.ts';
import type { Verdict } from './decisions.ts';
import { allPurchases } from './spend.ts';
import { discountLines, receiptSubject, wordingSubject } from './studentDiscount.ts';
import type { DiscountLine } from './studentDiscount.ts';
import { listSubscriptions } from './subscriptions.ts';

/**
 * The Review page: everything the app is not sure about, as yes/no questions.
 *
 * The rule is that a guess never enters a subscription or discount total
 * silently. An uncertain item is shown apart from the certain ones, listed here
 * with the evidence for and against, and is counted only when you say so.
 */

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const EVERYTHING = { from: '0000-01-01', to: '9999-12-31' };
/** Below this, a repeated charge is an ordinary habit (two coffees), not a billing error. */
const DUPLICATE_MIN_CENTS = 500;

function studentDiscountItems(db: Db): ReviewItem[] {
  const pending = discountLines(db, EVERYTHING).filter((l) => l.kind === 'review');
  const total = (lines: DiscountLine[]) => lines.reduce((sum, l) => sum + l.amountCents, 0);
  // One question per wording: the same offer prints the same way on every receipt.
  return [...groupBy(pending, (l) => l.wording)].map(([wording, lines]) => {
    const receipts = [...groupBy(lines, receiptSubject)];
    const first = lines[0]!;
    return {
      kind: 'student-discount' as const,
      subject: wordingSubject(first),
      question: `Is “${wording}” on Metro receipts your student discount?`,
      detail:
        `${formatCents(total(lines))} on ${receipts.length} receipt${receipts.length === 1 ? '' : 's'}, printed as ` +
        `“${first.label}”${first.heading ? ` under “${first.heading}”` : ''}. Your answer also applies to future receipts.`,
      evidence: ['10% is the student rate, but loyalty offers can be 10% too', 'These receipts do not use the word “student”'],
      amountCents: total(lines),
      date: first.purchasedOn,
      yesLabel: 'Student discount',
      noLabel: 'Other offer',
      parts:
        receipts.length < 2
          ? []
          : receipts.map(([subject, own]) => ({
              subject,
              label: `${WEEKDAYS[weekdayIndex(own[0]!.purchasedOn)]}: ${own.map((l) => l.label).join(', ')}`,
              amountCents: total(own),
              date: own[0]!.purchasedOn,
            })),
      search: null,
    };
  });
}

function subscriptionItems(db: Db): ReviewItem[] {
  return listSubscriptions(db)
    .filter((s) => s.state === 'review')
    .map((s) => ({
      kind: 'subscription' as const,
      subject: s.key,
      question: `Is ${s.merchant} a subscription?`,
      detail: s.cadence
        ? `${formatCents(s.currentCents)} ${s.cadence}, last charged ${s.lastDate}.`
        : `${formatCents(s.currentCents)} on ${s.lastDate}. If you say yes it is counted as monthly.`,
      evidence: s.evidence,
      amountCents: s.currentCents,
      date: s.lastDate,
      yesLabel: 'Yes, count it',
      noLabel: 'Not a subscription',
      parts: [],
      search: s.merchant,
    }));
}

function duplicateChargeItems(db: Db): ReviewItem[] {
  const answers = verdicts(db, 'duplicate-charge');
  // Two identical fares in a day is how transit works, so it is never a question.
  const rows = allPurchases(db).filter((r) => r.amountCents >= DUPLICATE_MIN_CENTS && r.categoryName !== 'Transportation');
  return [...groupBy(rows, (r) => `${r.merchant.toLowerCase()}|${r.txnDate}|${r.amountCents}`)]
    .filter(([subject, same]) => same.length > 1 && !answers.has(subject))
    .map(([subject, same]) => {
      const { merchant, txnDate, amountCents } = same[0]!;
      return {
        kind: 'duplicate-charge' as const,
        subject,
        question: `Did ${merchant} charge you ${same.length === 2 ? 'twice' : `${same.length} times`} by mistake?`,
        detail: `${same.length} charges of ${formatCents(amountCents)} on ${txnDate}.`,
        evidence: ['Same merchant, same day, same amount', 'Every charge is counted in your spending either way, because the bank billed it'],
        amountCents,
        date: txnDate,
        yesLabel: 'Yes, I will dispute it',
        noLabel: 'No, both are mine',
        parts: [],
        search: merchant,
      };
    });
}

function totalsMismatchItems(db: Db): ReviewItem[] {
  const answers = verdicts(db, 'totals-mismatch');
  return db
    .prepare(
      `SELECT sha256, filename, kind, period_end AS periodEnd, imported_at AS importedAt, checks_json AS checks FROM imports
       WHERE reconciled = 0 AND checks_json <> '[]' ORDER BY id DESC`,
    )
    .all()
    .filter((row) => !answers.has(String(row['sha256'])))
    .map((row) => {
      const failed = (JSON.parse(String(row['checks'])) as Array<{ label: string; unit: string; expected: number; actual: number; ok: boolean }>)
        .filter((c) => !c.ok);
      const show = (c: { unit: string }, n: number) => (c.unit === 'cents' ? formatCents(n) : String(n));
      const inCents = failed.find((c) => c.unit === 'cents');
      return {
        kind: 'totals-mismatch' as const,
        subject: String(row['sha256']),
        question: `Have you checked “${String(row['filename'])}” by hand?`,
        detail: 'What was read from this document does not add up to the totals printed on it, so a line may be missing or wrong.',
        evidence: failed.map((c) => `${c.label}: printed ${show(c, c.expected)}, read ${show(c, c.actual)}`),
        amountCents: inCents ? Math.abs(inCents.expected - inCents.actual) : 0,
        date: String(row['periodEnd'] ?? String(row['importedAt']).slice(0, 10)),
        yesLabel: 'Checked, it is fine',
        noLabel: null,
        parts: [],
        search: null,
      };
    });
}

function uncategorizedItems(db: Db): ReviewItem[] {
  const answers = verdicts(db, 'uncategorized');
  const rows = allPurchases(db).filter((r) => r.categoryName === 'Uncategorized');
  return [...groupBy(rows, (r) => r.merchant.toLowerCase())]
    .filter(([subject]) => !answers.has(subject))
    .map(([subject, own]) => {
      const last = own.at(-1)!;
      return {
        kind: 'uncategorized' as const,
        subject,
        question: `Leave ${last.merchant} uncategorized?`,
        detail: `${own.length} purchase${own.length === 1 ? '' : 's'}, last on ${last.txnDate}. To categorize it, open the transactions and pick a category.`,
        evidence: ['No rule matches this merchant and the bank gave no category that could be used'],
        amountCents: own.reduce((sum, r) => sum + r.amountCents, 0),
        date: last.txnDate,
        yesLabel: 'Leave it',
        noLabel: null,
        parts: [],
        search: last.merchant,
      };
    });
}

const SOURCES: Record<ReviewKind, (db: Db) => ReviewItem[]> = {
  'student-discount': studentDiscountItems,
  subscription: subscriptionItems,
  'duplicate-charge': duplicateChargeItems,
  'totals-mismatch': totalsMismatchItems,
  uncategorized: uncategorizedItems,
};

export function reviewQueue(db: Db): ReviewQueue {
  return {
    items: Object.values(SOURCES).flatMap((source) =>
      source(db).sort((a, b) => b.amountCents - a.amountCents || b.date.localeCompare(a.date)),
    ),
    decisions: listDecisions(db),
  };
}

/** What an answer is about, in words, or null when the subject does not exist. */
function describe(db: Db, kind: ReviewKind, subject: string): string | null {
  if (kind === 'subscription') {
    // Any detected subscription can be answered, not only the uncertain ones: that is how a wrong guess is removed.
    return listSubscriptions(db).find((s) => s.key === subject)?.merchant ?? null;
  }
  if (kind === 'student-discount') {
    const lines = discountLines(db, EVERYTHING);
    const line = lines.find((l) => wordingSubject(l) === subject);
    if (line) return `Every “${line.wording}” on a Metro receipt`;
    const one = lines.find((l) => receiptSubject(l) === subject);
    return one ? `“${one.wording}” on the receipt of ${one.purchasedOn}` : null;
  }
  const open = SOURCES[kind](db).find((item) => item.subject === subject);
  if (open) return `${open.question} ${open.detail}`.slice(0, 300);
  return listDecisions(db).find((d) => d.kind === kind && d.subject === subject)?.label ?? null;
}

export function answerReview(db: Db, input: { kind: ReviewKind; subject: string; verdict: Verdict }): ReviewDecision {
  const label = describe(db, input.kind, input.subject);
  if (!label) throw notFound(`The ${input.kind} question`);
  return saveDecision(db, { ...input, label });
}
