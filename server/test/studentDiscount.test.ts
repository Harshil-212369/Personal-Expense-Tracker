import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import type { ReviewQueue, StudentDiscountReport } from '../src/contracts.ts';
import { parseMetroReceipt } from '../src/parsers/metroReceiptEmail.ts';
import { classify } from '../src/services/studentDiscount.ts';
import { importFile } from '../src/services/importer.ts';
import { createTransaction } from '../src/services/transactions.ts';
import { expected, fixture, makeApp } from './helpers.ts';
import type { TestContext } from './helpers.ts';

const receiptLines = (block: string[], subtotal: string) => [
  'Store #1', 'Moi Rewards card number:000000000',
  'GROCERY', 'RICE 2KG    10.00', ...block,
  `SUBTOTAL    ${subtotal}`, `TOTAL    ${subtotal}`, 'DateTime: 26/03/04 10:00:00',
];
const parse = (block: string[], subtotal: string) =>
  parseMetroReceipt({ fromAddress: 'x@metro.ca', subject: '', date: undefined, authenticationResults: undefined, lines: receiptLines(block, subtotal) });

describe('reading discount lines', () => {
  it('keeps the title, label, rate and basis, and one wording for every department', () => {
    const doc = parse(['Special Bonus Offer', 'GROCERY Discount 10%', '(10.00@10.00%)    -1.00'], '9.00');
    assert.deepEqual(doc.discounts, [
      { heading: 'Special Bonus Offer', label: 'GROCERY Discount 10%', wording: 'discount 10%', ratePercent: 10, baseCents: 1000, amountCents: 100 },
    ]);
    assert.equal(doc.discountCents, -100);
    assert.deepEqual(doc.warnings, []);
  });

  it('reads a discount printed on one line, in French, with the minus sign last', () => {
    const doc = parse(['RABAIS ÉTUDIANT 10%    1.00-'], '9.00');
    assert.deepEqual(doc.discounts.map((d) => [d.label, d.ratePercent, d.amountCents]), [['RABAIS ÉTUDIANT 10%', 10, 100]]);
    assert.ok(doc.checks.every((c) => c.ok));
    assert.equal(doc.items.length, 1, 'a discount is not an item');
  });
});

describe('deciding what a discount is', () => {
  const kind = (label: string, ratePercent: number | null, heading: string | null = null) => classify({ label, ratePercent, heading });
  it('trusts wording, asks about a bare 10%, and never guesses from anything else', () => {
    assert.equal(kind('STUDENT DISCOUNT 10%', 10), 'student');
    assert.equal(kind('Rabais étudiant', null), 'student');
    assert.equal(kind('GROCERY Discount 10%', 10, 'Student offer'), 'student');
    assert.equal(kind('GROCERY Discount 10%', 10, 'Special Bonus Offer'), 'review');
    assert.equal(kind('Moi member 10%', 10), 'other');
    assert.equal(kind('Senior Discount 10%', 10), 'other');
    assert.equal(kind('MEAT Discount 20%', 20), 'other');
    assert.equal(kind('Coupon', null), 'other');
  });
});

describe('the student discount report', () => {
  let ctx: TestContext;
  const upload = (name: string) => importFile({ db: ctx.db, ai: null, redactTerms: [] }, { bytes: fixture(name), filename: name });
  const report = async () => (await request(ctx.app).get('/api/analytics/student-discount').expect(200)).body as StudentDiscountReport;
  const queue = async () => (await request(ctx.app).get('/api/review').expect(200)).body as ReviewQueue;
  beforeEach(async () => {
    ctx = makeApp();
    await upload('metro-receipt.eml');
    await upload('metro-receipt-student.eml');
  });

  it('counts the named discount, and holds the unnamed one for review', async () => {
    const r = await report();
    assert.deepEqual([r.receiptCount, r.studentTrips, r.studentCents], [2, 1, expected.studentReceipt.studentCents]);
    assert.deepEqual([r.reviewTrips, r.reviewCents], [1, expected.receipt.unnamedDiscountCents]);
    assert.deepEqual(r.months.map((m) => [m.month, m.studentCents, m.reviewCents]), [['2026-10-01', r.studentCents, r.reviewCents]]);
    assert.equal(r.needsReimport, 0);
  });

  it('every discount on a receipt lands in exactly one bucket', async () => {
    const r = await report();
    const printed = Number(ctx.db.prepare('SELECT SUM(savings_cents) AS n FROM receipts').get()!['n']);
    assert.equal(r.studentCents + r.reviewCents + r.otherCents, printed);
  });

  it('moves the money when you answer, remembers the answer across a re-import, and can forget it', async () => {
    const [item] = (await queue()).items.filter((i) => i.kind === 'student-discount');
    assert.equal(item!.amountCents, expected.receipt.unnamedDiscountCents);
    const decision = (
      await request(ctx.app).post('/api/review/decisions').send({ kind: item!.kind, subject: item!.subject, verdict: 'yes' }).expect(201)
    ).body as { id: number };
    const both = expected.studentReceipt.studentCents + expected.receipt.unnamedDiscountCents;
    assert.deepEqual([(await report()).studentCents, (await report()).reviewCents], [both, 0]);

    const imports = (await request(ctx.app).get('/api/imports')).body as Array<{ id: number }>;
    for (const { id } of imports) await request(ctx.app).delete(`/api/imports/${id}`).expect(204);
    await upload('metro-receipt.eml');
    assert.equal((await report()).studentCents, expected.receipt.unnamedDiscountCents);

    await request(ctx.app).delete(`/api/review/decisions/${decision.id}`).expect(204);
    await request(ctx.app).delete(`/api/review/decisions/${decision.id}`).expect(404);
    assert.equal((await report()).studentCents, 0);
  });

  it('lets one receipt differ from the general answer', async () => {
    // A second trip with the same unnamed wording.
    const text = new TextDecoder().decode(fixture('metro-receipt.eml')).replace('26/10/06', '26/10/07');
    await importFile({ db: ctx.db, ai: null, redactTerms: [] }, { bytes: new TextEncoder().encode(text), filename: 'b.eml' });
    const [item] = (await queue()).items.filter((i) => i.kind === 'student-discount');
    assert.equal(item!.parts.length, 2);
    const answer = (subject: string, verdict: string) =>
      request(ctx.app).post('/api/review/decisions').send({ kind: 'student-discount', subject, verdict }).expect(201);
    await answer(item!.parts[0]!.subject, 'no');
    await answer(item!.subject, 'yes');
    const r = await report();
    assert.equal(r.studentCents, expected.studentReceipt.studentCents + expected.receipt.unnamedDiscountCents);
    assert.equal(r.reviewCents, 0);
  });

  it('says how many Metro purchases have no receipt', async () => {
    createTransaction(ctx.db, { txnDate: '2026-10-07', description: 'METRO 9001', amountCents: 4000, type: 'purchase' });
    createTransaction(ctx.db, { txnDate: '2026-10-07', description: 'METROLINX', amountCents: 900, type: 'purchase' });
    assert.deepEqual((await report()).withoutReceipt, { count: 1, cents: 4000 });
  });

  it('estimates what trips without the discount could have saved', async () => {
    ctx.db.exec("DELETE FROM receipt_discounts WHERE label LIKE 'STUDENT%'");
    assert.equal((await report()).needsReimport, 1, 'an unexplained gap is missing detail, not a missed discount');
    ctx.db.exec('UPDATE receipts SET subtotal_cents = (SELECT SUM(total_cents) FROM receipt_items WHERE receipt_id = receipts.id)');
    const r = await report();
    assert.deepEqual([r.needsReimport, r.tripsWithout], [0, 1]);
    assert.ok(Math.abs(r.missedEstimateCents - expected.studentReceipt.studentCents) <= 1);
  });

  it('fills in discount lines for receipts imported by an older version', async () => {
    ctx.db.exec('DELETE FROM receipt_discounts');
    assert.equal((await report()).needsReimport, 2);
    const again = await upload('metro-receipt-student.eml');
    assert.equal(again.status, 'duplicate');
    assert.match(again.warnings[0]!, /had not been recorded/);
    // The same receipt saved as a slightly different file.
    const resaved = new Uint8Array([...fixture('metro-receipt.eml'), 13, 10]);
    await importFile({ db: ctx.db, ai: null, redactTerms: [] }, { bytes: resaved, filename: 'again.eml' });
    const r = await report();
    assert.deepEqual([r.receiptCount, r.needsReimport, r.studentCents], [2, 0, expected.studentReceipt.studentCents]);
  });
});

describe('review API', () => {
  it('validates input and flags a document whose totals do not add up', async () => {
    const { app, db } = makeApp();
    await request(app).post('/api/review/decisions').send({ kind: 'nonsense', subject: 'x', verdict: 'yes' }).expect(400);
    await request(app).post('/api/review/decisions').send({ kind: 'subscription', subject: 'x', verdict: 'yes' }).expect(404);

    const broken = new TextDecoder().decode(fixture('metro-receipt.eml')).replace('2.79', '2.70');
    await importFile({ db, ai: null, redactTerms: [] }, { bytes: new TextEncoder().encode(broken), filename: 'broken.eml' });
    const { items } = (await request(app).get('/api/review')).body as ReviewQueue;
    const item = items.find((i) => i.kind === 'totals-mismatch')!;
    assert.match(item.evidence[0]!, /printed \$28\.31, read \$28\.22/);
    await request(app).post('/api/review/decisions').send({ kind: item.kind, subject: item.subject, verdict: 'yes' }).expect(201);
    const after = (await request(app).get('/api/review')).body as ReviewQueue;
    assert.ok(!after.items.some((i) => i.kind === 'totals-mismatch'));
  });

  it('computes every report without opening a network connection', async (t) => {
    const { app, db } = makeApp({ env: { ANTHROPIC_API_KEY: 'present-in-the-shell' } });
    await importFile({ db, ai: null, redactTerms: [] }, { bytes: fixture('statement-2026-10.pdf'), filename: 's.pdf' });
    const outbound = t.mock.method(globalThis, 'fetch', () => {
      throw new Error('network use');
    });
    for (const path of ['analytics/subscriptions', 'analytics/student-discount', 'analytics/insights', 'review']) {
      await request(app).get(`/api/${path}`).expect(200);
    }
    await request(app).post('/api/ai/insights').send({}).expect(503);
    assert.equal(outbound.mock.callCount(), 0);
  });
});
