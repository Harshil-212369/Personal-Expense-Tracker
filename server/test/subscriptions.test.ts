import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import type { Db } from '../src/db/database.ts';
import { creepingCategory, ruleBasedInsights } from '../src/services/insights.ts';
import { answerReview, reviewQueue } from '../src/services/review.ts';
import { listSubscriptions, recurring, subscriptionReport } from '../src/services/subscriptions.ts';
import { createTransaction } from '../src/services/transactions.ts';

let db: Db;
const add = (txnDate: string, description: string, dollars: number, type: 'purchase' | 'refund' = 'purchase') =>
  createTransaction(db, { txnDate, description, amountCents: Math.round(dollars * 100), type });
const monthly = (description: string, day: string, dollars: number[], start = 1) =>
  dollars.forEach((amount, i) => add(`2026-${String(start + i).padStart(2, '0')}-${day}`, description, amount));
const find = (merchant: string) => listSubscriptions(db).find((s) => s.merchant === merchant);

beforeEach(() => {
  db = openDatabase(':memory:');
});

describe('subscription detection', () => {
  it('counts a fixed monthly charge at a billing merchant', () => {
    monthly('NETFLIX.COM', '03', [18.63, 18.63, 18.63]);
    const s = find('Netflix')!;
    assert.deepEqual([s.state, s.status, s.cadence, s.kind], ['counted', 'active', 'monthly', 'subscription']);
    assert.deepEqual([s.monthlyCents, s.annualCents, s.totalPaidCents], [1863, 1863 * 12, 5589]);
    assert.equal(s.nextExpected, '2026-04-03');
    assert.equal(s.priceChange, null);
  });

  it('follows a price rise and bills the new price', () => {
    monthly('NETFLIX.COM', '03', [16.99, 16.99, 16.99, 22.59, 22.59]);
    const s = find('Netflix')!;
    assert.equal(s.state, 'counted');
    assert.equal(s.currentCents, 2259);
    assert.deepEqual(s.priceChange, { fromCents: 1699, toCents: 2259, on: '2026-04-03' });
    const insight = ruleBasedInsights(db, { from: '2026-05-01', to: '2026-05-31' }).find((i) => i.id === 'price-increase');
    assert.match(insight!.title, /Netflix raised its price by \$5\.60/);
  });

  it('spreads a yearly charge over the months', () => {
    add('2025-02-10', 'AMAZON PRIME CA', 99);
    add('2026-02-10', 'AMAZON PRIME CA', 99);
    const s = listSubscriptions(db)[0]!;
    assert.deepEqual([s.cadence, s.monthlyCents, s.annualCents, s.nextExpected], ['yearly', 825, 9900, '2027-02-10']);
  });

  it('marks a subscription that stopped as ended and leaves it out of the monthly total', () => {
    monthly('DISNEY PLUS', '06', [13.55, 13.55, 13.55]);
    monthly('SPOTIFY P1', '09', [12.42, 12.42, 12.42, 12.42, 12.42, 12.42]);
    const report = subscriptionReport(db);
    assert.deepEqual([find('Disney Plus')!.status, find('Disney Plus')!.nextExpected], ['ended', null]);
    assert.equal(report.monthlyCents, 1242);
    assert.deepEqual(recurring(db).map((r) => r.merchant), ['Spotify']);
  });

  it('judges active or ended from the billed account, not from a manual entry or another card', () => {
    monthly('SPOTIFY P1', '09', [12.42, 12.42, 12.42]);
    monthly('DISNEY PLUS', '06', [13.55, 13.55, 13.55]);
    const imported = (last4: string, where: string) => {
      const account = db.prepare("INSERT INTO accounts (institution, name, last4) VALUES ('TEST', ?, ?)").run(`Card ${last4}`, last4).lastInsertRowid;
      const file = db.prepare("INSERT INTO imports (filename, sha256, kind) VALUES (?, ?, 'csv')").run(`${last4}.csv`, last4).lastInsertRowid;
      db.prepare(`UPDATE transactions SET import_id = ?, account_id = ? WHERE ${where}`).run(file, account);
    };
    imported('1111', "merchant = 'Spotify'");
    add('2026-07-01', 'CORNER STORE', 4);
    assert.equal(find('Spotify')!.status, 'active', 'a cash purchase in July says nothing about the card');
    assert.equal(subscriptionReport(db).asOf, '2026-03-09');

    add('2026-08-20', 'METRO 100', 20);
    imported('2222', "merchant IN ('Disney Plus', 'Metro')");
    assert.deepEqual([find('Spotify')!.status, find('Disney Plus')!.status], ['active', 'ended']);
  });

  it('finds a plan hidden among ordinary purchases at the same merchant, and asks', () => {
    monthly('AMZN MKTP CA', '14', [9.99, 9.99, 9.99, 9.99]);
    add('2026-01-20', 'AMZN MKTP CA', 45.1);
    add('2026-03-02', 'AMZN MKTP CA', 81.77);
    const s = find('Amazon')!;
    assert.deepEqual([s.state, s.currentCents, s.occurrences, s.key], ['review', 999, 4, 'amazon|999']);
  });

  it('does not mistake habits or shopping for subscriptions', () => {
    for (const day of ['02', '09', '16', '23']) add(`2026-03-${day}`, 'TIM HORTONS #1', 2.19); // same coffee, four Mondays
    monthly('METRO 9001', '10', [81.2, 34.55, 122.08, 60.4]);
    for (const day of ['01', '02', '05', '11', '12', '20']) add(`2026-02-${day}`, 'PRESTO MOBI/ABC123DEF4', 10);
    assert.deepEqual(listSubscriptions(db), []);
  });

  it('is not thrown off by a double charge or by one missing statement', () => {
    monthly('SPOTIFY P1', '09', [12.42, 12.42, 12.42]);
    add('2026-02-09', 'SPOTIFY P1', 12.42);
    assert.equal(find('Spotify')!.cadence, 'monthly');

    for (const month of ['01', '02', '04', '05', '06']) add(`2026-${month}-12`, 'FIDO MOBILE', 62.15); // March never imported
    const fido = find('Fido Mobile')!;
    assert.deepEqual([fido.cadence, fido.kind, fido.state], ['monthly', 'bill', 'counted']);
    assert.ok(fido.evidence.some((e) => /statement you have not imported/.test(e)));
  });
});

describe('uncertain subscriptions', () => {
  beforeEach(() => {
    monthly('NORTHSIDE FITNESS', '11', [28.25, 28.25]);
    monthly('SPOTIFY P1', '09', [12.42, 12.42]);
  });

  it('are kept out of the total until answered, then follow the answer', () => {
    assert.deepEqual([subscriptionReport(db).monthlyCents, subscriptionReport(db).reviewMonthlyCents], [1242, 2825]);
    const item = reviewQueue(db).items.find((i) => i.kind === 'subscription')!;
    assert.equal(item.question, 'Is Northside Fitness a subscription?');

    answerReview(db, { kind: 'subscription', subject: item.subject, verdict: 'yes' });
    assert.deepEqual([subscriptionReport(db).monthlyCents, subscriptionReport(db).reviewMonthlyCents], [4067, 0]);

    answerReview(db, { kind: 'subscription', subject: item.subject, verdict: 'no' });
    assert.deepEqual([subscriptionReport(db).monthlyCents, subscriptionReport(db).reviewMonthlyCents], [1242, 0]);
    assert.equal(find('Northside Fitness')!.state, 'dismissed');
    assert.equal(reviewQueue(db).decisions.length, 1, 'changing an answer replaces it');
  });

  it('a confident guess can be overruled too', () => {
    answerReview(db, { kind: 'subscription', subject: 'spotify', verdict: 'no' });
    assert.equal(subscriptionReport(db).monthlyCents, 0);
  });

  it('asks about a billing merchant seen only once', () => {
    add('2026-02-18', 'ADOBE CREATIVE', 14.69);
    const s = find('Adobe Creative')!;
    assert.deepEqual([s.state, s.cadence], ['review', null]);
    assert.equal(subscriptionReport(db).reviewMonthlyCents, 2825, 'a single charge has no monthly cost yet');
  });
});

describe('the monthly split', () => {
  it('adds up to total spending and flags months that are not fully covered', () => {
    add('2026-01-15', 'METRO 1', 50);
    monthly('SPOTIFY P1', '20', [12.42, 12.42, 12.42]);
    add('2026-02-10', 'WINNERS 1', 60);
    add('2026-02-12', 'WINNERS 1', -60, 'refund');
    add('2026-03-30', 'METRO 1', 40);
    const { months, shareOfSpend } = subscriptionReport(db);
    assert.deepEqual(months, [
      { month: '2026-01-01', subscriptionCents: 1242, otherCents: 5000, partial: true },
      { month: '2026-02-01', subscriptionCents: 1242, otherCents: 0, partial: false },
      { month: '2026-03-01', subscriptionCents: 1242, otherCents: 4000, partial: false },
    ]);
    assert.ok(Math.abs(shareOfSpend - 3726 / 12726) < 1e-9);
  });

  it('is empty, not broken, on an empty ledger', () => {
    assert.deepEqual(subscriptionReport(db), {
      asOf: null, monthlyCents: 0, annualCents: 0, reviewMonthlyCents: 0, shareOfSpend: 0, subscriptions: [], months: [],
    });
    assert.deepEqual(reviewQueue(db), { items: [], decisions: [] });
  });
});

describe('patterns', () => {
  it('notices a category that rises three months in a row', () => {
    monthly('METRO 1', '02', [100, 130, 170]);
    assert.deepEqual(creepingCategory(db, '2026-04-15'), { name: 'Groceries', cents: [10000, 13000, 17000] });
    assert.equal(creepingCategory(db, '2026-05-15'), null, 'April has nothing, so the run is broken');
  });

  it('does not call a month with missing data a low starting point', () => {
    add('2026-01-20', 'METRO 1', 20);
    monthly('METRO 1', '02', [130, 170], 2);
    assert.equal(creepingCategory(db, '2026-04-15'), null);
  });
});

describe('other questions', () => {
  it('asks about a possible double charge, but not about transit fares or coffees', () => {
    for (let i = 0; i < 2; i++) {
      add('2026-03-14', 'SQ *NOODLE HOUSE', 19.85);
      add('2026-03-14', 'PRESTO MOBI/ABC123DEF4', 10);
      add('2026-03-14', 'TIM HORTONS #1', 2.19);
    }
    const items = reviewQueue(db).items.filter((i) => i.kind === 'duplicate-charge');
    assert.deepEqual(items.map((i) => [i.search, i.amountCents]), [['Noodle House', 1985]]);
    const decision = answerReview(db, { kind: 'duplicate-charge', subject: items[0]!.subject, verdict: 'no' });
    assert.match(decision.label, /Noodle House/);
    assert.equal(reviewQueue(db).items.filter((i) => i.kind === 'duplicate-charge').length, 0);
    // The question has left the queue, but the answer can still be changed.
    assert.equal(answerReview(db, { kind: 'duplicate-charge', subject: items[0]!.subject, verdict: 'yes' }).label, decision.label);
  });

  it('lists merchants no rule recognizes', () => {
    add('2026-03-14', 'ZYXW TRADING', 12);
    const [item] = reviewQueue(db).items.filter((i) => i.kind === 'uncategorized');
    assert.deepEqual([item!.subject, item!.noLabel], ['zyxw trading', null]);
  });

  it('refuses an answer to a question that does not exist', () => {
    assert.throws(() => answerReview(db, { kind: 'subscription', subject: 'nope', verdict: 'yes' }), /not found/);
  });
});
