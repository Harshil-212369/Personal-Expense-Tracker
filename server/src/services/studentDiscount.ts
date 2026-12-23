import type { DateRange, DiscountMonth, DiscountTrip, StudentDiscountReport } from '../contracts.ts';
import type { Db } from '../db/database.ts';
import { addMonths } from '../lib/dates.ts';
import { groupBy } from '../lib/stats.ts';
import { verdicts } from './decisions.ts';

/**
 * How much the student discount saved, from Metro receipt emails.
 *
 * A receipt that names the discount ("STUDENT DISCOUNT 10%") is certain. But a
 * till can also print a bare "10%" line, and loyalty offers are often 10% too,
 * so a generic 10% line is not counted until you say what it is. The weekday is
 * shown but never used to decide: published accounts of which days the
 * discount runs disagree, and it varies by store.
 */

const STUDENT_RATE = 10;
const NAMED_STUDENT = /student|[ée]tudiant/i;
/** Wording that says what the discount is, and that it is something else. */
const NAMED_OTHER = /\bmoi\b|coupon|points?\b|senior|a[iî]n[ée]|employee|manager|clearance|liquidation/i;

export type DiscountKind = 'student' | 'review' | 'other';

export interface DiscountLine {
  receiptId: number;
  /** Survives re-importing the receipt, unlike its row id. */
  receiptKey: string;
  purchasedOn: string;
  heading: string | null;
  label: string;
  wording: string;
  ratePercent: number | null;
  amountCents: number;
  kind: DiscountKind;
}

/** Answers are looked up for this one receipt first, then for the wording in general. */
export const receiptSubject = (line: Pick<DiscountLine, 'receiptKey' | 'wording'>) => `receipt|${line.receiptKey}|${line.wording}`;
export const wordingSubject = (line: Pick<DiscountLine, 'wording'>) => `wording|${line.wording}`;

export function classify(line: { label: string; heading: string | null; ratePercent: number | null }): DiscountKind {
  if (NAMED_STUDENT.test(line.label) || NAMED_STUDENT.test(line.heading ?? '')) return 'student';
  if (NAMED_OTHER.test(line.label)) return 'other';
  return line.ratePercent === STUDENT_RATE ? 'review' : 'other';
}

/** Every discount line in the range, with your answers applied. */
export function discountLines(db: Db, range: DateRange): DiscountLine[] {
  const answers = verdicts(db, 'student-discount');
  return db
    .prepare(
      `SELECT d.receipt_id AS receiptId, r.fingerprint AS receiptKey, r.purchased_on AS purchasedOn, d.heading, d.label,
              d.wording, d.rate_percent AS ratePercent, d.amount_cents AS amountCents
       FROM receipt_discounts d JOIN receipts r ON r.id = d.receipt_id
       WHERE r.purchased_on BETWEEN ? AND ? ORDER BY r.purchased_on DESC, d.receipt_id, d.position`,
    )
    .all(range.from, range.to)
    .map((row) => {
      const line = row as unknown as Omit<DiscountLine, 'kind'>;
      const answer = answers.get(receiptSubject(line)) ?? answers.get(wordingSubject(line));
      return { ...line, kind: answer === 'yes' ? 'student' : answer === 'no' ? 'other' : classify(line) };
    });
}

/** Everything on file: receipts are not limited by the dates of the statements that were imported. */
export function receiptBounds(db: Db): DateRange | null {
  const row = db.prepare('SELECT MIN(purchased_on) AS first, MAX(purchased_on) AS last FROM receipts').get();
  return row?.['first'] ? { from: String(row['first']), to: String(row['last']) } : null;
}

export function studentDiscountReport(db: Db, range: DateRange): StudentDiscountReport {
  const receipts = db
    .prepare(
      `SELECT r.id, r.purchased_on AS purchasedOn, r.total_cents AS totalCents, r.subtotal_cents AS subtotalCents,
              (SELECT COALESCE(SUM(i.total_cents), 0) FROM receipt_items i WHERE i.receipt_id = r.id) AS itemsCents,
              (SELECT COALESCE(SUM(i.saving_cents), 0) FROM receipt_items i WHERE i.receipt_id = r.id) AS itemSavings
       FROM receipts r WHERE r.purchased_on BETWEEN ? AND ? ORDER BY r.purchased_on DESC, r.id DESC`,
    )
    .all(range.from, range.to);
  const lines = groupBy(discountLines(db, range), (l) => String(l.receiptId));

  let needsReimport = 0;
  let missedBasis = 0;
  let tripsWithout = 0;
  const trips: DiscountTrip[] = receipts.map((r) => {
    const own = lines.get(String(r['id'])) ?? [];
    const sum = (kind: DiscountKind) => own.filter((l) => l.kind === kind).reduce((total, l) => total + l.amountCents, 0);
    const unexplained = own.length === 0 && Number(r['subtotalCents']) < Number(r['itemsCents']);
    const trip = {
      receiptId: Number(r['id']),
      purchasedOn: String(r['purchasedOn']),
      totalCents: Number(r['totalCents']),
      studentCents: sum('student'),
      reviewCents: sum('review'),
      otherCents: sum('other') + Number(r['itemSavings']),
    };
    if (unexplained) needsReimport++;
    else if (trip.studentCents === 0 && trip.reviewCents === 0) {
      tripsWithout++;
      missedBasis += Number(r['itemsCents']);
    }
    return trip;
  });

  const total = (pick: (t: DiscountTrip) => number) => trips.reduce((sum, t) => sum + pick(t), 0);
  const byMonth = groupBy(trips, (t) => t.purchasedOn.slice(0, 7));
  const months: DiscountMonth[] = [];
  if (trips.length > 0) {
    const newest = trips[0]!.purchasedOn.slice(0, 7);
    for (let first = `${trips.at(-1)!.purchasedOn.slice(0, 7)}-01`; first.slice(0, 7) <= newest; first = addMonths(first, 1)) {
      const own = byMonth.get(first.slice(0, 7)) ?? [];
      const sum = (pick: (t: DiscountTrip) => number) => own.reduce((acc, t) => acc + pick(t), 0);
      months.push({ month: first, studentCents: sum((t) => t.studentCents), reviewCents: sum((t) => t.reviewCents), otherCents: sum((t) => t.otherCents) });
    }
  }

  const missing = db
    .prepare(
      // "METRO 123" normalizes to "Metro", but some stores print their name: "Metro College Park".
      `SELECT COUNT(*) AS n, COALESCE(SUM(t.amount_cents), 0) AS cents
       FROM transactions t JOIN categories c ON c.id = t.category_id
       WHERE t.type = 'purchase' AND t.receipt_id IS NULL AND t.txn_date BETWEEN ? AND ?
         AND (t.merchant = 'Metro' COLLATE NOCASE OR (t.merchant LIKE 'Metro %' AND c.name = 'Groceries'))`,
    )
    .get(range.from, range.to)!;

  return {
    range,
    receiptCount: trips.length,
    studentCents: total((t) => t.studentCents),
    studentTrips: trips.filter((t) => t.studentCents > 0).length,
    reviewCents: total((t) => t.reviewCents),
    reviewTrips: trips.filter((t) => t.reviewCents > 0).length,
    otherCents: total((t) => t.otherCents),
    tripsWithout,
    missedEstimateCents: Math.round((missedBasis * STUDENT_RATE) / 100),
    withoutReceipt: { count: Number(missing['n']), cents: Number(missing['cents']) },
    needsReimport,
    months: months.slice(-12),
    trips,
  };
}
