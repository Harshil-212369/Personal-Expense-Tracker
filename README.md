# LedgerLens

[![CI](https://github.com/Harshil-212369/Personal-Expense-Tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/Harshil-212369/Personal-Expense-Tracker/actions/workflows/ci.yml)

A personal expense tracker that reads your card statements and grocery receipts, proves it read them correctly, and shows where the money went. It runs entirely on your own computer.

![Dashboard](docs/screenshots/dashboard.png)

Every screenshot here shows invented data from a seeded generator. No real statement, receipt or person appears anywhere in this repository, and the build enforces that (see [Privacy](#privacy-by-construction)).

## What it does

- **Reads statements and proves the result.** Drop in a CIBC credit card statement (PDF), a bank CSV export, or a Metro receipt email (`.eml`). The parser recomputes every total the document prints (purchases, credits, payments, transaction count) and marks the import *Verified* only if each one matches to the cent.
- **Counts each dollar once.** A file imported twice is a no-op. The same transactions arriving as PDF and as CSV are recognized as duplicates. Two identical transit fares on one day are both kept.
- **Itemizes groceries.** A receipt email is parsed into line items with weights and unit prices, then linked to the statement line it explains.
- **Subscriptions.** Finds the companies that bill you on a rhythm, what each costs per month and per year, price rises, and the ones that stopped. Worked out by rules on your computer, not by a model.
- **Student discount.** Adds up what the student discount saved at Metro, read from the discount lines on your receipts, apart from flyer and loyalty savings.
- **A review page for anything uncertain.** A possible subscription or an unlabelled 10% discount stays out of its total until you answer. Answers are remembered and can be undone.
- **Analytics.** Spending pace against the previous statement, category and merchant breakdowns, a calendar heatmap, recurring-charge detection, and outlier detection that compares a purchase with your own history.
- **Categorization that learns.** Correct one transaction and it offers to become a rule for every past and future transaction from that merchant.
- **Optional AI, off by default.** With `AI_ENABLED=true` and an Anthropic API key, Claude can read statement layouts the built-in parsers don't know, categorize unfamiliar merchants, and narrate insights. Without both settings, your data goes to no AI service. The insights, subscriptions and discounts do not need it.

| Subscriptions | Student discount |
|---|---|
| ![Subscriptions](docs/screenshots/subscriptions.png) | ![Student discount](docs/screenshots/student-discount.png) |

In the charts, red means *more than before* or *needs your attention*, and blue means everything else.

| Import preview with reconciliation | Receipt behind a statement line |
|---|---|
| ![Import](docs/screenshots/import.png) | ![Receipt](docs/screenshots/receipt.png) |

## Quick start

Requires Node.js 22.18 or newer. No database to install and no compiler: the server uses Node's built-in SQLite module and runs TypeScript directly.

```bash
git clone https://github.com/Harshil-212369/Personal-Expense-Tracker.git
cd Personal-Expense-Tracker
npm install
npm run demo
```

Open http://localhost:4000. `npm run demo` builds the UI, generates six months of synthetic statements and receipts, and imports them through the real pipeline.

With your own data:

```bash
npm run build
npm start
```

Then use the **Import** page, or drop files into `data/inbox/` and run `npm run ingest`. Your database lives in `data/`, which is git-ignored.

### On Ubuntu

The Node.js package in Ubuntu's own repositories is too old, so install it with [nvm](https://github.com/nvm-sh/nvm), then run the setup script. It installs the packages, builds the UI, and creates `.env` and `data/` readable only by you. It is safe to run again.

```bash
nvm install 24
npm run setup:ubuntu
npm start                # then open http://localhost:4000
```

### Fetch Metro receipts

Metro emails a receipt when you ask for one. Two ways to get them in:

- **By hand:** save the email as `.eml` (in Gmail: ⋮ → *Download message*) and drop it on the Import page.
- **From your mailbox:** the server connects from your computer straight to your mail provider over TLS, looks only for mail from Metro's senders, and opens the mailbox read-only.

For Gmail, turn on 2-Step Verification, create an [app password](https://myaccount.google.com/apppasswords), and put both lines in `.env`:

```bash
IMAP_USER=you@example.com
IMAP_PASSWORD=your-app-password
```

```bash
npm run fetch:receipts -- --dry-run     # shows what it would import
npm run fetch:receipts                  # the last year; add --days 30 for less
```

An app password gives access to the whole mailbox, so keep it only in `.env` and revoke it in your Google account if you stop using this. Running the command again skips receipts already on file.

For development, `npm run dev` runs the API on port 4000 and the Vite dev server on port 5173 with hot reload.

## Stack

| Layer | Choice |
|---|---|
| Front end | React 19, TypeScript, Vite, React Router, TanStack Query, hand-built SVG charts on d3-scale |
| API | Node.js, Express 5, Zod validation, RFC 9457 problem-details errors |
| Storage | SQLite (`node:sqlite`), SQL migrations, integer cents, `STRICT` tables with `CHECK` constraints |
| Parsing | pdf.js text layer with coordinates, postal-mime, csv-parse, ImapFlow for the optional mailbox fetch |
| AI (optional) | Anthropic SDK with schema-constrained output |
| Tests | Node test runner + Supertest, Vitest + Testing Library, Postman CLI, Playwright (Chromium, Firefox, WebKit) + axe-core |
| Delivery | GitHub Actions, Docker, Dependabot, gitleaks, an `npm audit` gate with dated exceptions |

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React dashboard]
  end
  subgraph Server[Express API on 127.0.0.1]
    G[Host, origin and token guards]
    R[Routes + Zod validation]
    I[Import pipeline]
    A[Analytics]
    C[Rules engine]
  end
  P[Parsers<br/>PDF, CSV, receipt email]
  DB[(SQLite)]
  AI[Claude API<br/>opt-in]

  UI -->|REST, same origin| G --> R
  R --> I --> P
  I -->|reconcile, dedupe, link receipts| DB
  R --> A --> DB
  I --> C --> DB
  I -.->|minimized, redacted text| AI
  A -.->|aggregates only| AI
```

The API contract lives in one file, [`server/src/contracts.ts`](server/src/contracts.ts). The server validates requests against it and the web app imports its types, so the two cannot drift apart without a compile error. More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacy by construction

A finance app's repository should make it hard to leak finances. Four layers, each independent of the others:

1. **`.gitignore` by type.** Statements, exports, databases, photos and key files are ignored by extension wherever they sit, with one allowlisted folder for synthetic fixtures.
2. **Pre-commit and pre-push guard.** [`scripts/privacy-guard.mjs`](scripts/privacy-guard.mjs) has no dependencies and scans exactly what is staged. It refuses data files, API keys and tokens, private keys, Luhn-valid card numbers, Canadian SINs, and any string in your personal, git-ignored `.privacy-denylist` (address, account digits, loyalty number). It installs itself on `npm install`.
3. **CI.** The same guard runs on every tracked file, and gitleaks scans the full history.
4. **Synthetic fixtures only.** Tests, the demo and the screenshots come from a seeded generator, so there is never a reason to commit a real document.

At runtime the server binds to loopback, refuses to start on any other interface without an API token, rejects requests whose `Host` is not local (DNS rebinding) and cross-origin writes (CSRF), never logs request bodies or query strings, and parses uploads in memory without writing them to disk.

Full threat model and what the optional AI features send: [docs/SECURITY.md](docs/SECURITY.md).

## API

All routes are under `/api`. Errors are `application/problem+json`. Money is integer cents.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Status, version, whether AI and token auth are on |
| GET, POST | `/transactions` | List with filters, search, sort, pagination; create |
| GET, PATCH, DELETE | `/transactions/:id` | Read, update, delete |
| GET, POST | `/categories` | List, create |
| PATCH, DELETE | `/categories/:id` | Rename or delete a custom category |
| GET, POST | `/rules` | List, create (re-categorizes existing transactions) |
| DELETE | `/rules/:id` | Delete |
| POST | `/rules/apply` | Re-run the rules |
| GET, POST | `/imports` | History; upload a file (`?dryRun=true` previews, `?parser=ai` uses Claude) |
| GET, DELETE | `/imports/:id` | Read; roll back everything the import added |
| GET | `/receipts`, `/receipts/:id` | Receipts and their line items |
| GET | `/analytics/subscriptions` | Recurring charges, monthly cost, price changes, spending split by month |
| GET | `/analytics/student-discount` | Student, unconfirmed and other savings, by month and by trip |
| GET | `/review` | Open questions and your past answers |
| POST | `/review/decisions` | Answer a question |
| DELETE | `/review/decisions/:id` | Forget an answer |
| GET | `/analytics/summary`, `/categories`, `/timeseries`, `/merchants`, `/calendar`, `/recurring`, `/anomalies`, `/habits`, `/groceries`, `/insights` | Analytics, by `from`/`to` or by `importId` (one statement) |
| POST | `/ai/insights`, `/ai/categorize` | Opt-in; 503 unless AI is enabled |

The Postman collection in [`postman/`](postman) documents and tests every route.

## Testing

```bash
npm run verify      # privacy guard, lint, typecheck, unit tests
npm run test:api    # Postman collection against a throwaway server and database
npm run test:e2e    # Playwright journey in Chromium, Firefox and WebKit against the production build (run npm run build first)
```

| Suite | What it covers |
|---|---|
| Server (179 tests, 90% line-coverage gate) | Parsers against synthetic statements, import idempotency and rollback, receipt linking, every route, security guards, analytics arithmetic, subscription and discount detection, the mailbox fetch against a fake mail server on this computer, the AI path against a local fake of the API |
| Web (35 tests) | Formatting, period logic, components, and page flows against a mocked API |
| Privacy guard (20 tests) | File rules, secret patterns, card and SIN detection, the denylist |
| API contract (49 requests) | Status codes, response shapes, and cross-endpoint invariants such as "categories sum to the headline total" |
| End to end (24 tests × 3 browsers) | The same journey in Chromium, Firefox and WebKit, each against its own server and empty database: first run, import, dashboard, corrections, receipts, subscriptions, review answers, undo; axe accessibility checks in both themes; phone layout |

## Project layout

```
server/   Express API, parsers, analytics, migrations, tests, synthetic data generator
web/      React app
e2e/      Playwright journey and screenshot capture
postman/  API collection
scripts/  privacy guard, git hook installer, API test runner
docs/     architecture and security notes, screenshots
```

## Supported documents

| Document | Parser | Verified against |
|---|---|---|
| CIBC credit card eStatement (PDF) | Built in | Six printed figures, including the transaction count |
| CIBC transaction export (CSV) | Built in | Nothing: CSV exports print no totals |
| Any CSV with date, description and amount columns | Built in | Nothing |
| Metro digital receipt (`.eml`) | Built in | Items + discounts = subtotal; subtotal + tax = total; item count. Built on synthetic receipts: check the first real ones against the paper |
| Other statement layouts | Claude, opt-in | Whatever totals the document prints |

## Roadmap

- A timer that fetches new receipts on its own
- More statement layouts (chequing accounts, other banks)
- Budgets per category with pace alerts
- An MCP server exposing the analytics to AI assistants
- CodeQL analysis once the repository is public

## License

MIT. See [LICENSE](LICENSE).
