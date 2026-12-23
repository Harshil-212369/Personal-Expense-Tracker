import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { RankedBars } from '../charts/RankedBars.tsx';
import { StackedColumns } from '../charts/StackedColumns.tsx';
import { ChartCard } from '../components/ChartCard.tsx';
import { ErrorNote, FirstRun, Skeleton, StatTile } from '../components/common.tsx';
import { Icon } from '../components/Icon.tsx';
import { useReviewAnswer } from '../hooks/useReviewAnswer.ts';
import { api, toQuery } from '../lib/api.ts';
import type { Subscription } from '../lib/api.ts';
import { longDate, money, monthShort, monthYear, percent, plural, shortDate } from '../lib/format.ts';

const CADENCE: Record<NonNullable<Subscription['cadence']>, string> = {
  weekly: 'Every week', biweekly: 'Every two weeks', monthly: 'Every month', quarterly: 'Every three months', yearly: 'Every year',
};
const SERIES = [
  { key: 'subscriptions', name: 'Subscriptions and bills', color: 'var(--red)' },
  { key: 'other', name: 'Everything else', color: 'var(--blue)' },
];

function StateChip({ s }: { s: Subscription }) {
  if (s.state === 'review') return <span className="chip red"><Icon name="question" size={12} />Not sure</span>;
  if (s.state === 'dismissed') return <span className="chip outline">Not a subscription</span>;
  if (s.status === 'ended') return <span className="chip outline">Ended</span>;
  return <span className="chip blue"><Icon name="check" size={12} />{s.decidedByYou ? 'Confirmed by you' : 'Active'}</span>;
}

export function Subscriptions() {
  const query = useQuery({ queryKey: ['analytics', 'subscriptions'], queryFn: api.subscriptions });
  const { answer } = useReviewAnswer();

  const header = (
    <div className="page-head">
      <div>
        <h1 className="page-title">Subscriptions</h1>
        <p className="page-sub">
          Which companies bill you again and again, worked out on this computer from the rhythm of your charges.
          {query.data?.asOf ? ` Based on data up to ${longDate(query.data.asOf)}.` : ''}
        </p>
      </div>
    </div>
  );
  if (query.isError) return <>{header}<ErrorNote error={query.error} /></>;
  if (!query.data) return <>{header}<div className="card"><Skeleton height={300} /></div></>;
  const r = query.data;
  if (!r.asOf) return <>{header}<FirstRun /></>;

  const active = r.subscriptions.filter((s) => s.status === 'active' && s.state === 'counted');
  const waiting = r.subscriptions.filter((s) => s.state === 'review');
  const shown = r.subscriptions.filter((s) => s.status === 'active' && s.state !== 'dismissed');
  const next = active.filter((s) => s.nextExpected).sort((a, b) => a.nextExpected!.localeCompare(b.nextExpected!))[0];
  const order = { counted: 0, review: 1, dismissed: 3 };
  const rank = (s: Subscription) => (s.state === 'counted' && s.status === 'ended' ? 2 : order[s.state]);
  const rows = [...r.subscriptions].sort((a, b) => rank(a) - rank(b));

  return (
    <>
      {header}
      <div className="grid">
        <section className="card span-12" aria-label="Subscription totals">
          <div className="kv">
            <StatTile label="Every month" value={money(r.monthlyCents)} foot={plural(active.length, 'active charge')} />
            <StatTile label="Every year" value={money(r.annualCents)} foot="If nothing changes" />
            <StatTile label="Share of spending" value={percent(r.shareOfSpend)} foot="Over the months below" />
            <StatTile
              label="Not sure about"
              value={String(waiting.length)}
              foot={waiting.length ? <Link to="/review">{r.reviewMonthlyCents ? `Up to ${money(r.reviewMonthlyCents)} a month more` : 'Answer on Review'}</Link> : 'Nothing to review'}
            />
            <StatTile label="Next charge" value={next ? money(next.currentCents) : '—'} foot={next ? `${next.merchant}, around ${shortDate(next.nextExpected!)}` : undefined} />
          </div>
        </section>

        <ChartCard
          className="span-6"
          title="Who bills you most"
          subtitle="Cost per month. Red is not in the total until you confirm it."
          table={{
            columns: ['Company', 'Per month', 'Per year', 'Status'],
            numeric: [1, 2],
            rows: shown.map((s) => [s.merchant, money(s.monthlyCents), money(s.annualCents), s.state === 'review' ? 'Not sure' : 'Active']),
          }}
        >
          {shown.length ? (
            <RankedBars
              rows={shown.map((s) => ({
                key: s.key,
                name: s.merchant,
                cents: s.monthlyCents,
                ...(s.state === 'review' ? { note: 'not sure', tone: 'attention' as const } : {}),
                to: `/transactions${toQuery({ q: s.merchant })}`,
                description: s.evidence.join('. '),
              }))}
            />
          ) : <p className="muted">None found yet. A charge has to appear at least twice, about a month apart.</p>}
        </ChartCard>

        <ChartCard
          className="span-6"
          title="Subscriptions against everything else"
          subtitle="What was actually charged in each month"
          table={{
            columns: ['Month', 'Subscriptions and bills', 'Everything else', 'Coverage'],
            numeric: [1, 2],
            rows: r.months.map((m) => [monthYear(m.month), money(m.subscriptionCents), money(m.otherCents), m.partial ? 'Part of the month' : 'Full month']),
          }}
        >
          <StackedColumns
            ariaLabel="Monthly spending split into subscriptions and everything else."
            series={SERIES}
            columns={r.months.map((m) => ({
              key: m.month,
              label: `${monthShort(m.month)}${m.partial ? '*' : ''}`,
              title: monthYear(m.month),
              ...(m.partial ? { note: 'part of the month' } : {}),
              values: { subscriptions: m.subscriptionCents, other: m.otherCents },
            }))}
          />
          {r.months.some((m) => m.partial) ? <p className="muted" style={{ fontSize: 13, marginTop: 6 }}>* Your imported data covers only part of this month.</p> : null}
        </ChartCard>

        <section className="card span-12" aria-labelledby="all-subscriptions">
          <div className="card-head">
            <div>
              <h2 className="card-title" id="all-subscriptions">Everything found</h2>
              <p className="card-sub">Wrong about one? Say so and every total follows.</p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Company</th><th scope="col">Billed</th><th scope="col" className="right">Price</th>
                  <th scope="col" className="right">Per year</th><th scope="col" className="right">Paid so far</th>
                  <th scope="col">Last charge</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Your answer</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.key}>
                    <td>
                      <div className="cell-main">{s.merchant}</div>
                      <div className="cell-sub">{s.evidence.join(' · ')}</div>
                    </td>
                    <td>{s.cadence ? CADENCE[s.cadence] : 'Seen once or irregular'}</td>
                    <td className="right num">
                      {money(s.currentCents)}
                      {s.priceChange ? (
                        <div><span className={`chip ${s.priceChange.toCents > s.priceChange.fromCents ? 'red' : 'blue'}`}>
                          <Icon name={s.priceChange.toCents > s.priceChange.fromCents ? 'up' : 'down'} size={11} />was {money(s.priceChange.fromCents)}
                        </span></div>
                      ) : null}
                    </td>
                    <td className="right num">{s.cadence || s.state === 'counted' ? money(s.annualCents) : '—'}</td>
                    <td className="right num">{money(s.totalPaidCents)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{longDate(s.lastDate)}</td>
                    <td><StateChip s={s} /></td>
                    <td className="right" style={{ whiteSpace: 'nowrap' }}>
                      {s.state !== 'counted' ? (
                        <button type="button" className="btn small" disabled={answer.isPending} aria-label={`Count it: ${s.merchant}`}
                          onClick={() => answer.mutate({ kind: 'subscription', subject: s.key, verdict: 'yes' })}>Count it</button>
                      ) : null}{' '}
                      {s.state !== 'dismissed' ? (
                        <button type="button" className="btn small ghost" disabled={answer.isPending} aria-label={`Not one: ${s.merchant}`}
                          onClick={() => answer.mutate({ kind: 'subscription', subject: s.key, verdict: 'no' })}>Not one</button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </>
  );
}
