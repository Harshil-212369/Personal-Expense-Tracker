import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { EmptyState, ErrorNote, Skeleton } from '../components/common.tsx';
import { useReviewAnswer } from '../hooks/useReviewAnswer.ts';
import { api, toQuery } from '../lib/api.ts';
import type { ReviewItem, ReviewKind } from '../lib/api.ts';
import { longDate, money, plural } from '../lib/format.ts';

const GROUPS: Array<{ kind: ReviewKind; title: string; why: string }> = [
  { kind: 'student-discount', title: 'Student discount', why: 'Not in your student savings until you confirm it.' },
  { kind: 'subscription', title: 'Possible subscriptions', why: 'Not in your monthly total until you confirm it.' },
  { kind: 'duplicate-charge', title: 'Possible double charges', why: 'Counted in your spending, because the bank billed them.' },
  { kind: 'totals-mismatch', title: 'Documents that do not add up', why: 'Imported, but a line may be missing or misread.' },
  { kind: 'uncategorized', title: 'Merchants without a category', why: 'Counted in your spending as Uncategorized.' },
];

export function Review() {
  const queue = useQuery({ queryKey: ['review'], queryFn: api.review });
  const { answer, forget } = useReviewAnswer();

  const header = (
    <div className="page-head">
      <div>
        <h1 className="page-title">Review</h1>
        <p className="page-sub">What the app is not sure about. Possible subscriptions and discounts stay out of your totals until you answer, and answers are remembered.</p>
      </div>
    </div>
  );
  if (queue.isError) return <>{header}<ErrorNote error={queue.error} /></>;
  if (!queue.data) return <>{header}<div className="card"><Skeleton height={300} /></div></>;
  const { items, decisions } = queue.data;

  const buttons = (item: ReviewItem, subject: string, about: string) => (
    <div className="row">
      <button type="button" className="btn small primary" disabled={answer.isPending} aria-label={`${item.yesLabel}: ${about}`}
        onClick={() => answer.mutate({ kind: item.kind, subject, verdict: 'yes' })}>{item.yesLabel}</button>
      {item.noLabel ? (
        <button type="button" className="btn small" disabled={answer.isPending} aria-label={`${item.noLabel}: ${about}`}
          onClick={() => answer.mutate({ kind: item.kind, subject, verdict: 'no' })}>{item.noLabel}</button>
      ) : null}
    </div>
  );

  return (
    <>
      {header}
      <div className="stack">
        {items.length === 0 ? <EmptyState title="Nothing to review">Every figure in the app is either certain or confirmed by you.</EmptyState> : null}
        {GROUPS.map(({ kind, title, why }) => {
          const own = items.filter((i) => i.kind === kind);
          if (own.length === 0) return null;
          return (
            <section className="card" key={kind} aria-labelledby={`review-${kind}`}>
              <div className="card-head">
                <div>
                  <h2 className="card-title" id={`review-${kind}`}>{title}</h2>
                  <p className="card-sub">{why}</p>
                </div>
                <span className="chip red">{plural(own.length, 'question')}</span>
              </div>
              {own.map((item) => (
                <article className="question" key={item.subject}>
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'start', flexWrap: 'nowrap' }}>
                    <h3 className="question-title">{item.question}</h3>
                    {item.amountCents ? <span className="num cell-main">{money(item.amountCents)}</span> : null}
                  </div>
                  <p className="question-detail">{item.detail}</p>
                  <ul className="evidence">{item.evidence.map((e) => <li key={e}>{e}</li>)}</ul>
                  <div className="row">
                    {buttons(item, item.subject, item.question)}
                    {item.search ? <Link to={`/transactions${toQuery({ q: item.search })}`}>See the transactions</Link> : null}
                  </div>
                  {item.parts.length ? (
                    <details>
                      <summary>Answer for each of the {item.parts.length} receipts instead</summary>
                      <div className="list" style={{ marginTop: 10 }}>
                        {item.parts.map((part) => (
                          <div className="list-row" key={part.subject}>
                            <div>
                              <div className="cell-main">{longDate(part.date)} · <span className="num">{money(part.amountCents)}</span></div>
                              <div className="cell-sub">{part.label}</div>
                            </div>
                            {buttons(item, part.subject, `receipt of ${longDate(part.date)}`)}
                          </div>
                        ))}
                      </div>
                    </details>
                  ) : null}
                </article>
              ))}
            </section>
          );
        })}

        {decisions.length ? (
          <section className="card" aria-labelledby="your-answers">
            <div className="card-head">
              <div>
                <h2 className="card-title" id="your-answers">Your answers</h2>
                <p className="card-sub">Forget one and the question comes back.</p>
              </div>
            </div>
            <div className="list">
              {decisions.map((d) => (
                <div className="list-row" key={d.id}>
                  <div>
                    <div className="cell-main">{d.label}</div>
                    <div className="cell-sub">{GROUPS.find((g) => g.kind === d.kind)?.title}</div>
                  </div>
                  <div className="row" style={{ flexWrap: 'nowrap' }}>
                    <span className={`chip ${d.verdict === 'yes' ? 'blue' : 'outline'}`}>{d.verdict === 'yes' ? 'Yes' : 'No'}</span>
                    <button type="button" className="btn small" disabled={forget.isPending} aria-label={`Forget the answer about ${d.label}`} onClick={() => forget.mutate(d.id)}>Forget</button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </>
  );
}
