import { Link } from 'react-router';
import { StackedColumns } from '../charts/StackedColumns.tsx';
import type { StudentDiscountReport } from '../lib/api.ts';
import { money, monthShort, monthYear, plural } from '../lib/format.ts';
import { ChartCard } from './ChartCard.tsx';
import { StatTile } from './common.tsx';

const SERIES = [
  { key: 'student', name: 'Student discount', color: 'var(--blue)' },
  { key: 'review', name: 'Not sure, needs your answer', color: 'var(--red)' },
  { key: 'other', name: 'Flyer and loyalty savings', color: 'var(--context)' },
];

/** What the student discount saved, kept apart from guesses and from other offers. */
export function StudentDiscountCard({ report: r }: { report: StudentDiscountReport }) {
  return (
    <ChartCard
      className="span-12"
      title="Metro student discount"
      subtitle="Read from the discount lines printed on your receipts"
      table={{
        columns: ['Month', 'Student discount', 'Not sure', 'Flyer and loyalty savings'],
        numeric: [1, 2, 3],
        rows: r.months.map((m) => [monthYear(m.month), money(m.studentCents), money(m.reviewCents), money(m.otherCents)]),
      }}
    >
      <div className="grid" style={{ alignItems: 'center' }}>
        <div className="span-5 stack">
          <StatTile hero label="Saved as a student" value={money(r.studentCents)} foot={`On ${r.studentTrips} of ${plural(r.receiptCount, 'trip')} with a receipt`} />
          <div className="kv">
            <StatTile label="Not sure" value={money(r.reviewCents)} foot={r.reviewCents ? <Link to="/review">Answer on Review</Link> : 'Nothing to review'} />
            <StatTile label="Possibly missed" value={money(r.missedEstimateCents)} foot={`Estimate: 10% of ${plural(r.tripsWithout, 'trip')} with no discount`} />
          </div>
        </div>
        <div className="span-7">
          <StackedColumns
            height={210}
            ariaLabel="Savings at Metro each month, split into student discount, unconfirmed and other."
            series={SERIES}
            columns={r.months.map((m) => ({
              key: m.month, label: monthShort(m.month), title: monthYear(m.month),
              values: { student: m.studentCents, review: m.reviewCents, other: m.otherCents },
            }))}
          />
        </div>
      </div>
      {r.withoutReceipt.count > 0 ? (
        <p className="muted" style={{ fontSize: 13, marginTop: 12 }}>
          {plural(r.withoutReceipt.count, 'Metro purchase')} on your statements ({money(r.withoutReceipt.cents)}) {r.withoutReceipt.count === 1 ? 'has' : 'have'} no
          receipt here, so any discount on {r.withoutReceipt.count === 1 ? 'it' : 'them'} is not counted.
        </p>
      ) : null}
      {r.needsReimport > 0 ? (
        <p className="muted" style={{ fontSize: 13, marginTop: 6 }}>
          {plural(r.needsReimport, 'receipt')} came from an older version without discount details. Import the same email again to add them.
        </p>
      ) : null}
    </ChartCard>
  );
}
