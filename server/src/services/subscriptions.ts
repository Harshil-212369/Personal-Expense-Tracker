import type { Cadence, RecurringCharge, Subscription, SubscriptionMonth, SubscriptionReport } from '../contracts.ts';
import type { Db } from '../db/database.ts';
import { addDays, addMonths, daysBetween } from '../lib/dates.ts';
import { groupBy, median } from '../lib/stats.ts';
import { verdicts } from './decisions.ts';
import { allPurchases, SPEND } from './spend.ts';
import type { PurchaseRow } from './spend.ts';

/**
 * Subscription detection, entirely local.
 *
 * A subscription is a merchant that charges at a steady interval for a steady
 * amount. Each candidate is scored on evidence a person would use: how many
 * charges, how regular, how constant the price, and whether the merchant is
 * categorized as something that bills. Strong evidence is counted straight
 * away. Anything weaker is never added to a total silently; it becomes a
 * question on the Review page, and your answer is final.
 */

interface CadenceSpec {
  name: Cadence;
  /** Every gap between charges has to fall in this window. */
  min: number;
  max: number;
  days: number;
  perYear: number;
  /** Frequent cadences need more charges before they mean anything: a weekly coffee is a habit. */
  minCharges: number;
}

const CADENCES: CadenceSpec[] = [
  { name: 'weekly', min: 6, max: 8, days: 7, perYear: 52, minCharges: 5 },
  { name: 'biweekly', min: 12, max: 16, days: 14, perYear: 26, minCharges: 5 },
  { name: 'monthly', min: 20, max: 45, days: 30, perYear: 12, minCharges: 2 },
  { name: 'quarterly', min: 80, max: 102, days: 91, perYear: 4, minCharges: 2 },
  { name: 'yearly', min: 350, max: 380, days: 365, perYear: 1, minCharges: 2 },
];

const BILL_CATEGORIES = new Set(['Phone & Internet', 'Housing & Utilities']);
const SUBSCRIPTION_CATEGORY = 'Subscriptions & Software';
const MONTHS_SHOWN = 12;

interface Candidate {
  key: string;
  charges: PurchaseRow[];
  cadence: CadenceSpec | null;
  confident: boolean;
  evidence: string[];
}

/** The dates a merchant charged, with a same-day double charge counted once so it cannot hide a steady interval. */
function chargeDates(charges: PurchaseRow[]): string[] {
  return [...new Set(charges.map((c) => c.txnDate))];
}

function findCadence(charges: PurchaseRow[]): { spec: CadenceSpec; skipped: number } | null {
  const dates = chargeDates(charges);
  const gaps = dates.slice(1).map((date, i) => daysBetween(dates[i]!, date));
  if (gaps.length === 0) return null;
  const typical = median(gaps);
  for (const spec of CADENCES) {
    if (dates.length < spec.minCharges || typical < spec.min || typical > spec.max) continue;
    // "Monthly" is judged on the typical gap too: 20 to 45 days is only the outer limit for a late posting.
    if (spec.name === 'monthly' && (typical < 26 || typical > 35)) continue;
    const irregular = gaps.filter((gap) => gap < spec.min || gap > spec.max);
    if (irregular.length === 0) return { spec, skipped: 0 };
    // A gap of two months is usually a statement that was never imported.
    const looksSkipped = spec.name === 'monthly' && irregular.every((gap) => gap >= 52 && gap <= 70);
    if (looksSkipped && irregular.length * 2 < gaps.length) return { spec, skipped: irregular.length };
  }
  return null;
}

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(100, Math.min(a, b) * 0.15);

type PriceShape = 'fixed' | 'stepped' | 'varies' | 'erratic';

/** Subscriptions keep one price, or move to a new one and stay there. Shopping does neither. */
function priceShape(amounts: number[]): PriceShape {
  const first = amounts[0]!;
  if (amounts.every((a) => a === first)) return 'fixed';
  let changes = 0;
  for (let i = 1; i < amounts.length; i++) if (amounts[i] !== amounts[i - 1]) changes++;
  const plausibleStep = Math.max(...amounts) <= Math.min(...amounts) * 1.6;
  if (amounts.length >= 3 && changes === 1 && plausibleStep) return 'stepped';
  const typical = median(amounts);
  return amounts.every((a) => close(a, typical)) ? 'varies' : 'erratic';
}

function assess(key: string, charges: PurchaseRow[], wholeMerchant: boolean): Candidate | null {
  const found = findCadence(charges);
  if (!found) return null;
  const { spec: cadence, skipped } = found;
  const shape = priceShape(charges.map((c) => c.amountCents));
  if (shape === 'erratic') return null;

  const category = charges.at(-1)!.categoryName;
  const bills = category === SUBSCRIPTION_CATEGORY || BILL_CATEGORIES.has(category);
  const evidence = [`${charges.length} charges, ${cadence.name}`];
  if (shape === 'fixed') evidence.push('The same amount every time');
  if (shape === 'stepped') evidence.push('One price change, then steady again');
  if (shape === 'varies') evidence.push('The amount varies a little');
  evidence.push(bills ? `Categorized as ${category}` : category === 'Uncategorized' ? 'Not categorized yet' : `Categorized as ${category}, which is not usually a subscription`);
  if (skipped > 0) evidence.push('One month has no charge, perhaps a statement you have not imported');
  if (!wholeMerchant) evidence.push('This merchant also has other charges that do not repeat');

  // Counted without asking: a billing category, or a long and perfectly regular run elsewhere.
  const longFixedRun = skipped === 0 && charges.length >= 4 && shape === 'fixed' && cadence.days >= 28 && wholeMerchant;
  const confident = bills ? shape !== 'varies' || BILL_CATEGORIES.has(category) || charges.length >= 3 : longFixedRun;
  if (!confident && charges.length < 3) evidence.push('Only two charges so far');
  return { key, charges, cadence, confident, evidence };
}

function candidates(purchases: PurchaseRow[]): Candidate[] {
  const out: Candidate[] = [];
  for (const [merchant, rows] of groupBy(purchases, (r) => r.merchant.toLowerCase())) {
    const whole = assess(merchant, rows, true);
    if (whole) {
      out.push(whole);
      continue;
    }
    // One merchant can bill two plans, or sell things as well (Apple, Amazon):
    // look for a regular run among charges of exactly the same amount.
    let foundRun = false;
    for (const [amount, same] of groupBy(rows, (r) => String(r.amountCents))) {
      if (same.length < 3) continue;
      const run = assess(`${merchant}|${amount}`, same, false);
      if (!run) continue;
      out.push(run);
      foundRun = true;
    }
    const last = rows.at(-1)!;
    if (!foundRun && last.categoryName === SUBSCRIPTION_CATEGORY) {
      out.push({
        key: merchant, charges: rows, cadence: null, confident: false,
        evidence: rows.length === 1
          ? ['Seen once, at a merchant that usually sells subscriptions', 'It could be new, yearly, or a one-off purchase']
          : [`${rows.length} charges at a merchant that usually sells subscriptions`, 'No steady interval or price yet'],
      });
    }
  }
  return out;
}

/** The last time the price moved from one steady amount to another. */
function lastPriceChange(charges: PurchaseRow[]): Subscription['priceChange'] {
  if (priceShape(charges.map((c) => c.amountCents)) !== 'stepped') return null;
  const at = charges.findIndex((c, i) => i > 0 && c.amountCents !== charges[i - 1]!.amountCents);
  return { fromCents: charges[at - 1]!.amountCents, toCents: charges[at]!.amountCents, on: charges[at]!.txnDate };
}

function nextDate(last: string, cadence: CadenceSpec): string {
  if (cadence.name === 'monthly') return addMonths(last, 1);
  if (cadence.name === 'quarterly') return addMonths(last, 3);
  if (cadence.name === 'yearly') return addMonths(last, 12);
  return addDays(last, cadence.days);
}

interface Detected {
  subscription: Subscription;
  charges: PurchaseRow[];
}

interface Coverage {
  first: string;
  last: string;
  /** How far the imported files reach for each account. */
  lastByAccount: Map<number | null, string>;
}

/**
 * The dates the data can speak for. Imported files say what was charged up to
 * their last line; a purchase typed in by hand says nothing about the days
 * around it, so it must not make every subscription look overdue. Hand-entered
 * dates are used only when nothing was imported.
 */
function coverage(db: Db): Coverage | null {
  const range = (where: string) =>
    db.prepare(`SELECT account_id AS account, MIN(txn_date) AS first, MAX(txn_date) AS last FROM transactions ${where} GROUP BY account_id`).all();
  const imported = range('WHERE import_id IS NOT NULL');
  const rows = imported.length ? imported : range('');
  if (rows.length === 0) return null;
  return {
    first: rows.map((r) => String(r['first'])).sort()[0]!,
    last: rows.map((r) => String(r['last'])).sort().at(-1)!,
    lastByAccount: new Map(rows.map((r) => [r['account'] as number | null, String(r['last'])])),
  };
}

function detect(db: Db): Detected[] {
  const covered = coverage(db);
  if (!covered) return [];
  const answers = verdicts(db, 'subscription');

  return candidates(allPurchases(db)).map(({ key, charges, cadence, confident, evidence }) => {
    const last = charges.at(-1)!;
    // Judged on the account that was billed: another card may be imported up to a later date.
    const asOf = (last.importId !== null ? covered.lastByAccount.get(last.accountId) : undefined) ?? covered.last;
    const amounts = charges.map((c) => c.amountCents);
    // A stepped price means the newest amount is the current one; a bill that wobbles is best described by its median.
    const currentCents = priceShape(amounts) === 'varies' ? median(amounts) : last.amountCents;
    // With no known interval, assume monthly: that is what confirming the question on the Review page means.
    const annualCents = currentCents * (cadence?.perYear ?? 12);
    const answer = answers.get(key);
    const nextExpected = cadence ? nextDate(last.txnDate, cadence) : null;
    const overdue = nextExpected !== null && daysBetween(nextExpected, asOf) > Math.max(5, cadence!.days / 3);
    return {
      charges,
      subscription: {
        key,
        merchant: last.merchant,
        categoryName: last.categoryName,
        kind: BILL_CATEGORIES.has(last.categoryName) ? 'bill' : 'subscription',
        cadence: cadence?.name ?? null,
        currentCents,
        monthlyCents: Math.round(annualCents / 12),
        annualCents,
        occurrences: charges.length,
        totalPaidCents: amounts.reduce((sum, a) => sum + a, 0),
        firstDate: charges[0]!.txnDate,
        lastDate: last.txnDate,
        nextExpected: overdue ? null : nextExpected,
        status: overdue ? 'ended' : 'active',
        state: answer === 'no' ? 'dismissed' : answer === 'yes' || confident ? 'counted' : 'review',
        decidedByYou: answer !== undefined,
        evidence,
        priceChange: lastPriceChange(charges),
      },
    };
  });
}

export function listSubscriptions(db: Db): Subscription[] {
  return detect(db)
    .map((d) => d.subscription)
    .sort((a, b) => b.monthlyCents - a.monthlyCents || a.merchant.localeCompare(b.merchant));
}

/** Monthly spending split into subscriptions and everything else, from the actual charges. */
function monthlySplit(db: Db, detected: Detected[]): SubscriptionMonth[] {
  const rows = db
    .prepare(`SELECT substr(t.txn_date, 1, 7) AS month, SUM(t.amount_cents) AS cents ${SPEND} GROUP BY month ORDER BY month`)
    .all();
  if (rows.length === 0) return [];
  const bounds = coverage(db)!;
  const totals = new Map(rows.map((r) => [String(r['month']), Number(r['cents'])]));
  const subscriptions = new Map<string, number>();
  for (const { subscription, charges } of detected) {
    if (subscription.state !== 'counted') continue;
    for (const charge of charges) {
      const month = charge.txnDate.slice(0, 7);
      subscriptions.set(month, (subscriptions.get(month) ?? 0) + charge.amountCents);
    }
  }

  const out: SubscriptionMonth[] = [];
  const lastMonth = String(rows.at(-1)!['month']);
  for (let first = `${String(rows[0]!['month'])}-01`; first.slice(0, 7) <= lastMonth; first = addMonths(first, 1)) {
    const month = first.slice(0, 7);
    const subscriptionCents = subscriptions.get(month) ?? 0;
    const monthEnd = addDays(addMonths(first, 1), -1);
    out.push({
      month: first,
      subscriptionCents,
      // Refunds can exceed the rest of a quiet month; a stacked bar cannot go below zero.
      otherCents: Math.max(0, (totals.get(month) ?? 0) - subscriptionCents),
      partial: bounds.first > addDays(first, 3) || bounds.last < addDays(monthEnd, -3),
    });
  }
  return out.slice(-MONTHS_SHOWN);
}

export function subscriptionReport(db: Db): SubscriptionReport {
  const detected = detect(db);
  const subscriptions = listSubscriptions(db);
  const active = (state: Subscription['state']) =>
    subscriptions.filter((s) => s.state === state && s.status === 'active');
  const sum = (list: Subscription[], pick: (s: Subscription) => number) => list.reduce((total, s) => total + pick(s), 0);
  const months = monthlySplit(db, detected);
  const subscriptionSpend = months.reduce((total, m) => total + m.subscriptionCents, 0);
  const spend = months.reduce((total, m) => total + m.subscriptionCents + m.otherCents, 0);
  return {
    asOf: coverage(db)?.last ?? null,
    monthlyCents: sum(active('counted'), (s) => s.monthlyCents),
    annualCents: sum(active('counted'), (s) => s.annualCents),
    // Something seen once has no known cadence, so it has no monthly cost to add yet.
    reviewMonthlyCents: sum(active('review').filter((s) => s.cadence !== null), (s) => s.monthlyCents),
    shareOfSpend: spend > 0 ? subscriptionSpend / spend : 0,
    subscriptions,
    months,
  };
}

/** The dashboard's short list: active charges that are certain or that you confirmed. */
export function recurring(db: Db): RecurringCharge[] {
  return detect(db)
    .filter(({ subscription: s }) => s.state === 'counted' && s.status === 'active' && s.cadence !== null)
    .map(({ subscription: s, charges }) => ({
      merchant: s.merchant,
      categoryName: s.categoryName,
      typicalCents: s.monthlyCents,
      occurrences: s.occurrences,
      intervalDays: median(charges.slice(1).map((row, i) => daysBetween(charges[i]!.txnDate, row.txnDate))),
      lastDate: s.lastDate,
      nextExpected: s.nextExpected ?? s.lastDate,
      annualCents: s.annualCents,
    }))
    .sort((a, b) => b.typicalCents - a.typicalCents);
}
