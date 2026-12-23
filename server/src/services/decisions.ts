import type { ReviewDecision, ReviewKind } from '../contracts.ts';
import type { Db } from '../db/database.ts';
import { notFound } from '../lib/errors.ts';

export type Verdict = 'yes' | 'no';

/** Your answers for one kind of question, by subject. */
export function verdicts(db: Db, kind: ReviewKind): Map<string, Verdict> {
  return new Map(
    db
      .prepare('SELECT subject, verdict FROM review_decisions WHERE kind = ?')
      .all(kind)
      .map((row) => [String(row['subject']), row['verdict'] as Verdict]),
  );
}

export function listDecisions(db: Db): ReviewDecision[] {
  return db
    .prepare('SELECT id, kind, subject, verdict, label, decided_at AS decidedAt FROM review_decisions ORDER BY decided_at DESC, id DESC')
    .all() as unknown as ReviewDecision[];
}

export function saveDecision(db: Db, input: { kind: ReviewKind; subject: string; verdict: Verdict; label: string }): ReviewDecision {
  return db
    .prepare(
      `INSERT INTO review_decisions (kind, subject, verdict, label) VALUES (?, ?, ?, ?)
       ON CONFLICT (kind, subject) DO UPDATE SET verdict = excluded.verdict, label = excluded.label,
         decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       RETURNING id, kind, subject, verdict, label, decided_at AS decidedAt`,
    )
    .get(input.kind, input.subject, input.verdict, input.label) as unknown as ReviewDecision;
}

/** Forgets an answer, which puts the question back on the Review page. */
export function deleteDecision(db: Db, id: number): void {
  if (db.prepare('DELETE FROM review_decisions WHERE id = ?').run(id).changes === 0) throw notFound(`Decision ${id}`);
}
