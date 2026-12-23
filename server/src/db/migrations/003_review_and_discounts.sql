-- Basket-level discounts as printed on a receipt. Only the printed text and
-- figures are stored; whether a line is the student discount is decided when it
-- is read, so a better rule (or your own answer) applies to old receipts too.
CREATE TABLE receipt_discounts (
  id            INTEGER PRIMARY KEY,
  receipt_id    INTEGER NOT NULL REFERENCES receipts (id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  heading       TEXT,
  label         TEXT    NOT NULL,
  -- Label without the department name, so "DAIRY Discount 10%" and
  -- "MEAT Discount 10%" are recognized as the same offer.
  wording       TEXT    NOT NULL,
  rate_percent  REAL,
  base_cents    INTEGER,
  -- Money saved, as a positive number of cents.
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0)
) STRICT;

CREATE INDEX receipt_discounts_receipt ON receipt_discounts (receipt_id);

-- Your answers to the questions on the Review page. `subject` is a stable key
-- (a merchant, a receipt fingerprint), not a row id, so an answer survives
-- undoing an import and importing the same file again.
CREATE TABLE review_decisions (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL,
  subject     TEXT NOT NULL,
  verdict     TEXT NOT NULL CHECK (verdict IN ('yes', 'no')),
  label       TEXT NOT NULL,
  decided_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (kind, subject)
) STRICT;
