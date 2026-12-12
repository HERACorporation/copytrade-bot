import type { Kv } from './db.ts';
import type { Env } from './types.ts';
import { num } from './util.ts';

// Every filter threshold. Each one can be changed live from Telegram with /set NAME VALUE.
// For "max" style limits, 0 switches the check off.
export const FILTER_DEFAULTS = {
  // stage 1: token discovery ("pumping" = any one of the three)
  PUMP_H1_PCT: 30,
  PUMP_H6_PCT: 80,
  PUMP_H24_PCT: 150,
  MIN_TOKEN_AGE_MIN: 60,
  MAX_TOKEN_AGE_DAYS: 30,
  MIN_LIQUIDITY_USD: 20_000,
  MIN_VOLUME_H24_USD: 50_000,
  MIN_TXNS_H1: 50,
  MIN_MCAP_USD: 50_000,
  MAX_MCAP_USD: 50_000_000,
  // buy signals from watched wallets
  SIGNAL_MIN_TOKEN_AGE_MIN: 10,
  SIGNAL_MIN_LIQUIDITY_USD: 20_000,
  SIGNAL_REQUIRE_PUMP: 0, // 1 = only copy tokens that already pumped (usually too late)
  MAX_CHASE_PCT: 35, // skip if price is already this far above the leader's entry
  MIN_LEADER_BUY_USD: 100,
  MAX_SIGNAL_DELAY_MIN: 10,
  NOTIFY_REJECTED: 0,
  // token security (applies to both stages)
  MAX_BUY_TAX_PCT: 10,
  MAX_SELL_TAX_PCT: 10,
  MAX_CREATOR_PCT: 10,
  MAX_OWNER_PCT: 10,
  MAX_TOP10_PCT: 50,
  MIN_LP_LOCKED_PCT: 80,
  MIN_HOLDERS: 100,
  TOKEN_RECHECK_MIN: 60, // how long a verdict is trusted before the token is checked again
  // stage 2: which traders of a pumped token become candidates
  CANDIDATE_MIN_PNL_USD: 300,
  CANDIDATE_MAX_SUPPLY_PCT: 5,
  CANDIDATE_MAX_PER_TOKEN: 8,
  // stage 2: what makes a wallet worth copying
  WALLET_HISTORY_DAYS: 90,
  WALLET_MAX_PAGES: 5, // 100 trades per page, 1 Mobula credit per page
  MIN_WALLET_AGE_DAYS: 30,
  MIN_CLOSED_TOKENS: 15,
  MAX_CLOSED_TOKENS: 1500,
  MIN_WIN_RATE_PCT: 55,
  MIN_REALIZED_PNL_USD: 2000,
  MIN_ROI_PCT: 15,
  MIN_ACTIVE_DAYS: 10,
  MIN_PROFITABLE_DAY_PCT: 50,
  MIN_WIN_STREAK: 4,
  MAX_TRADES_PER_ACTIVE_DAY: 40,
  MIN_MEDIAN_HOLD_MIN: 3,
  MAX_MEV_SHARE_PCT: 20,
  MAX_INACTIVE_DAYS: 7,
  MIN_SCORE: 60,
  MAX_WATCHED_WALLETS: 40,
  REEVAL_HOURS: 72,
  // stage 2 through DexTrading (free, no key): ranked BNB Chain traders and their report cards.
  // The card has no wallet age, streak or ROI, so it is judged on its own fields (win rate, profit, hold time, cautions...).
  DT_ENABLED: 1, // 0 = do not use DexTrading
  DT_PERIOD_DAYS: 30, // ranking window: 7 or 30
  DT_RANK_EVERY_MIN: 60, // how often the ranking is read
  DT_TRADERS_LIMIT: 15, // traders read per ranking (max 20)
  DT_MIN_CLOSED: 10, // wins + losses
  DT_MIN_ALLIN_RATIO: 0.5, // profit with unsold coins must be this share of the profit taken (0 = off)
  DT_MAX_CAUTIONS: 1, // warnings on the card (profit from one coin, coins that went to zero...)
  DT_MAX_BEST_COIN_SHARE_PCT: 70, // share of the profit that may come from one coin (0 = off)
  DT_MIN_SCORE: 55,
  DT_RECHECK_PER_CYCLE: 2, // report-card re-checks of watched wallets per cycle
  DT_COINS_EVERY_MIN: 30, // how often the smart-money coin list feeds stage 1
  DT_COINS_LIMIT: 15,
  // exits
  TAKE_PROFIT_PCT: 100,
  STOP_LOSS_PCT: 30,
  TRAIL_ACTIVATE_PCT: 50,
  TRAIL_PCT: 25,
  MAX_HOLD_HOURS: 24,
  LIQUIDITY_DROP_EXIT_PCT: 50,
  COPY_SELL_PCT: 50, // close our position once watched wallets sold this much
  // pace and budgets
  REPORT_EVERY_MIN: 10,
  DAILY_REPORT_HOUR: 9, // local hour (TZ_OFFSET_MIN)
  MOBULA_DAILY_CREDITS: 320, // free plan = 10,000 per month
  MAX_TOKENS_PER_CYCLE: 5,
  MAX_WALLETS_PER_CYCLE: 5,
  MARKET_FALLBACK_MAX: 4, // tokens DexPaprika may be asked about per run when DexScreener fails (0 = off)
  SECURITY_MIN_SOURCES: 2, // 1 = accept a token when only one of GoPlus / honeypot.is answers (less safe)
};

export type FilterKey = keyof typeof FILTER_DEFAULTS;
export type Filters = Record<FilterKey, number>;

export interface MoneyConfig {
  mode: 'paper' | 'live';
  buyBnb: number;
  maxOpen: number;
  maxDailyBuyBnb: number;
  dailyLossLimitBnb: number;
  slippagePct: number;
  maxGasGwei: number;
  gasReserveBnb: number;
}

export interface Limits {
  subrequests: number;
  dbQueries: number;
}

export interface Config {
  filters: Filters;
  money: MoneyConfig;
  limits: Limits;
  tzOffsetMin: number;
}

export function moneyFromEnv(env: Env): MoneyConfig {
  return {
    mode: env.TRADE_MODE === 'live' ? 'live' : 'paper',
    buyBnb: num(env.BUY_AMOUNT_BNB, 0.01),
    maxOpen: num(env.MAX_OPEN_POSITIONS, 5),
    maxDailyBuyBnb: num(env.MAX_DAILY_BUY_BNB, 0.05),
    dailyLossLimitBnb: num(env.DAILY_LOSS_LIMIT_BNB, 0.03),
    slippagePct: num(env.SLIPPAGE_PCT, 12),
    maxGasGwei: num(env.MAX_GAS_GWEI, 3),
    gasReserveBnb: 0.003,
  };
}

export function isFilterKey(key: string): key is FilterKey {
  return Object.prototype.hasOwnProperty.call(FILTER_DEFAULTS, key);
}

export function parseOverrides(raw: string | undefined): Partial<Filters> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Filters> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isFilterKey(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function buildConfig(env: Env, kv: Kv): Config {
  return {
    filters: { ...FILTER_DEFAULTS, ...parseOverrides(kv.get('filters')) },
    money: moneyFromEnv(env),
    limits: {
      subrequests: Math.max(5, num(env.SUBREQUEST_LIMIT, 42)),
      dbQueries: Math.max(5, num(env.D1_QUERY_LIMIT, 45)),
    },
    tzOffsetMin: num(env.TZ_OFFSET_MIN, 210),
  };
}

export function saveOverride(kv: Kv, key: FilterKey, value: number): void {
  const current = parseOverrides(kv.get('filters'));
  current[key] = value;
  kv.set('filters', JSON.stringify(current));
}

export function resetOverrides(kv: Kv, key?: FilterKey): void {
  if (!key) {
    kv.del('filters');
    return;
  }
  const current = parseOverrides(kv.get('filters'));
  delete current[key];
  kv.set('filters', JSON.stringify(current));
}
