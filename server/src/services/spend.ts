import type { Db } from '../db/database.ts';

/**
 * Every figure in the app is computed from this one definition of "spending":
 * purchases, refunds, fees and interest in expense categories. Card payments
 * and reward credits are excluded, and refunds net against purchases, so the
 * dashboard total is what the period actually cost.
 */
export const SPEND = `
  FROM transactions t JOIN categories c ON c.id = t.category_id
  WHERE c.kind = 'expense' AND t.type IN ('purchase', 'refund', 'fee', 'interest')`;

export interface PurchaseRow {
  id: number;
  txnDate: string;
  merchant: string;
  amountCents: number;
  categoryName: string;
  importId: number | null;
  accountId: number | null;
}

export function allPurchases(db: Db): PurchaseRow[] {
  return db
    .prepare(
      `SELECT t.id, t.txn_date AS txnDate, t.merchant, t.amount_cents AS amountCents, c.name AS categoryName, t.import_id AS importId, t.account_id AS accountId
       ${SPEND} AND t.type = 'purchase' ORDER BY t.txn_date, t.id`,
    )
    .all() as unknown as PurchaseRow[];
}
