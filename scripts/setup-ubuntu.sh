#!/usr/bin/env bash
# Prepares LedgerLens on Ubuntu: checks Node.js, installs packages, builds the
# UI, and creates .env and data/ readable only by you. Safe to run again: it
# never overwrites .env or touches an existing database.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if ! command -v node >/dev/null; then
  echo "Node.js is not installed. The Ubuntu package is too old; use nvm (https://github.com/nvm-sh/nvm), then: nvm install 24" >&2
  exit 1
fi
if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)'; then
  echo "Node.js $(node --version) is too old. LedgerLens needs 22.18 or newer. With nvm: nvm install 24" >&2
  exit 1
fi

npm ci --no-fund --no-audit
npm run build

umask 077
[ -f .env ] || cp .env.example .env
chmod 600 .env
mkdir -p data/inbox
chmod 700 data data/inbox

cat <<'DONE'

Ready.
  Try it with invented data:   npm run demo
  Use your own:                npm start      then open http://localhost:4000
  Import a folder of files:    put them in data/inbox/, then: npm run ingest
  Fetch Metro receipts:        fill in IMAP_USER and IMAP_PASSWORD in .env, then: npm run fetch:receipts
DONE
