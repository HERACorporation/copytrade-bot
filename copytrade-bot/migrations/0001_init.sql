-- Key/value state: block cursor, flags, budgets, config overrides, retry outbox
CREATE TABLE kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Prevents two runs of the same job from overlapping
CREATE TABLE locks (
  name       TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Tokens: stage-1 verdicts plus a cache of security checks
CREATE TABLE tokens (
  address            TEXT PRIMARY KEY,
  symbol             TEXT,
  pair_address       TEXT,
  decimals           INTEGER,
  source             TEXT NOT NULL DEFAULT 'discovery',  -- discovery | signal
  first_seen_at      INTEGER NOT NULL,
  last_checked_at    INTEGER NOT NULL,
  status             TEXT NOT NULL,            -- passed | rejected | signal (security cached only)
  reasons            TEXT NOT NULL DEFAULT '[]',
  sec_ok             INTEGER,                  -- security cache: 1 ok, 0 rejected, NULL never checked
  sec_checked_at     INTEGER,
  sec_reasons        TEXT NOT NULL DEFAULT '[]',
  buy_tax            REAL,
  sell_tax           REAL,
  price_usd          REAL,
  liquidity_usd      REAL,
  change_h1          REAL,
  change_h24         REAL,
  pair_created_at    INTEGER,
  wallets_scanned_at INTEGER
);
CREATE INDEX idx_tokens_scan ON tokens (status, wallets_scanned_at);

-- Candidate and watched wallets (stage 2). status = 'watching' is the watchlist.
CREATE TABLE wallets (
  address              TEXT PRIMARY KEY,
  status               TEXT NOT NULL,          -- queued | watching | rejected | paused | removed
  source               TEXT NOT NULL DEFAULT 'discovery',  -- discovery | manual
  score                REAL NOT NULL DEFAULT 0,
  win_rate             REAL,
  realized_pnl_usd     REAL,
  roi                  REAL,
  closed_tokens        INTEGER,
  big_wins             INTEGER,
  active_days          INTEGER,
  profitable_day_ratio REAL,
  win_streak           INTEGER,
  median_hold_min      REAL,
  wallet_age_days      REAL,
  reasons              TEXT NOT NULL DEFAULT '[]',
  priority             REAL NOT NULL DEFAULT 0,
  attempts             INTEGER NOT NULL DEFAULT 0,
  funded_at            INTEGER,
  added_at             INTEGER NOT NULL,
  analyzed_at          INTEGER,
  next_check_at        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_wallets_status ON wallets (status, priority);

-- Which discovered pumps each wallet profited from ("pump predictor" evidence)
CREATE TABLE wallet_hits (
  wallet         TEXT NOT NULL,
  token          TEXT NOT NULL,
  pnl_usd        REAL,
  first_trade_at INTEGER,
  seen_at        INTEGER NOT NULL,
  PRIMARY KEY (wallet, token)
);

-- Every buy by a watched wallet (stage 3). 'pending' = could not be evaluated yet, retried every minute.
CREATE TABLE signals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet           TEXT NOT NULL,
  token            TEXT NOT NULL,
  symbol           TEXT,
  tx_hash          TEXT NOT NULL,
  block            INTEGER NOT NULL,
  bought_at        INTEGER NOT NULL,           -- leader's buy time (estimated from the block), ms
  leader_amount    TEXT NOT NULL,              -- raw token units the leader received
  spent_bnb        REAL NOT NULL DEFAULT 0,
  spent_stable_usd REAL NOT NULL DEFAULT 0,
  spent_usd        REAL,
  leader_price_usd REAL,
  price_usd        REAL,
  state            TEXT NOT NULL,              -- pending | passed | rejected | expired | skipped
  reasons          TEXT NOT NULL DEFAULT '[]',
  attempts         INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  evaluated_at     INTEGER,
  UNIQUE (tx_hash, wallet, token)
);
CREATE INDEX idx_signals_state ON signals (state, created_at);
CREATE INDEX idx_signals_token ON signals (token, created_at);

-- Copy positions. mode: paper = simulated, live = real, watch = tracked only (no money, e.g. a limit was reached)
CREATE TABLE positions (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  token                 TEXT NOT NULL,
  symbol                TEXT,
  leader                TEXT NOT NULL,
  signal_id             INTEGER,
  mode                  TEXT NOT NULL,          -- paper | live | watch
  status                TEXT NOT NULL,          -- opening | open | closing | closed
  entry_price_usd       REAL NOT NULL,
  peak_price_usd        REAL NOT NULL,
  last_price_usd        REAL NOT NULL,
  entry_liquidity_usd   REAL,
  size_bnb              REAL NOT NULL,
  bnb_usd               REAL,
  decimals              INTEGER,
  token_amount          TEXT,                   -- raw units held (live)
  buy_tax               REAL NOT NULL DEFAULT 0,
  sell_tax              REAL NOT NULL DEFAULT 0,
  leader_amount         TEXT,
  leader_sold_fraction  REAL NOT NULL DEFAULT 0,
  buy_tx                TEXT,
  approve_tx            TEXT,
  sell_tx               TEXT,
  tx_sent_at            INTEGER,
  proceeds_bnb          REAL,
  pnl_pct               REAL,
  pnl_bnb               REAL,
  close_reason          TEXT,
  close_requested       TEXT,
  sell_attempts         INTEGER NOT NULL DEFAULT 0,
  approve_attempts      INTEGER NOT NULL DEFAULT 0,
  missing_since         INTEGER,
  note                  TEXT,
  opened_at             INTEGER NOT NULL,
  closed_at             INTEGER
);
-- At most one active position per token: protects against double buys
CREATE UNIQUE INDEX uniq_active_position ON positions (token) WHERE status IN ('opening', 'open', 'closing');
CREATE INDEX idx_positions_status ON positions (status);
CREATE INDEX idx_positions_closed ON positions (closed_at);
