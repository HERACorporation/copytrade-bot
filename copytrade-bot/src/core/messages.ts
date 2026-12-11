import { dur, esc, links, pct, price, short, usd } from '../format.ts';
import type { SecurityVerdict, TokenMarket, WalletMetrics } from '../types.ts';
import { ageMinutes } from './tokenFilter.ts';
import type { PositionRow, WalletRowFull } from './rows.ts';

// All Telegram texts (Persian, HTML). Technical words (Win rate, PnL, ROI, TP, SL) stay in English.

export const REASON_FA: Record<string, string> = {
  take_profit: 'حد سود',
  stop_loss: 'حد ضرر',
  trailing: 'تریلینگ استاپ',
  max_hold: 'پایان حداکثر زمان نگهداری',
  liquidity_drop: 'افت شدید نقدینگی',
  leader_sold: 'کیف پول مرجع فروخت',
  manual: 'بستن دستی',
  no_price: 'توکن از بازار ناپدید شد (احتمال راگ)',
  sell_failed: 'فروش واقعی انجام نشد',
};

const MODE_FA: Record<string, string> = { paper: 'شبیه‌سازی', live: 'واقعی', watch: 'فقط رصد' };

export const modeFa = (mode: string): string => MODE_FA[mode] ?? mode;

const walletLink = (address: string): string => `<a href="${links.wallet(address)}">${short(address)}</a>`;
export const tokenLink = (symbol: string | null, address: string): string =>
  `<a href="${links.pair(address)}">${esc(symbol ?? short(address))}</a>`;

function holdText(minutes: number | null): string {
  return minutes === null ? '—' : dur(minutes * 60_000);
}

export function msgWalletAdded(address: string, score: number, m: WalletMetrics): string {
  return [
    '✅ <b>کیف پول جدید به واچ‌لیست اضافه شد</b>',
    `${walletLink(address)} — امتیاز <b>${score}</b> از ۱۰۰`,
    `• Win rate: <b>${(m.winRate * 100).toFixed(0)}%</b> (${m.closedTokens} توکن بسته‌شده)`,
    `• PnL تحقق‌یافته: <b>${usd(m.realizedPnlUsd)}</b> | ROI: ${pct(m.roi * 100)}`,
    `• بُردهای بالای +۵۰٪: ${m.bigWins} | بیشترین برد پشت‌سرهم: ${m.winStreak}`,
    `• روز فعال: ${m.activeDays} | سن کیف پول: ${m.walletAgeDays.toFixed(0)} روز | میانه نگهداری: ${holdText(m.medianHoldMin)}`,
    m.labels.includes('dextrading') ? '• منبع: DexTrading (سن کیف پول، روزهای فعال و استریک در این گزارش نیست)' : '',
  ].filter((line) => line !== '').join('\n');
}

export function msgWalletDropped(address: string, score: number, reasons: string[]): string {
  return [
    '⚠️ <b>کیف پول از واچ‌لیست خارج شد</b>',
    `${walletLink(address)} (امتیاز قبلی ${score})`,
    ...reasons.slice(0, 4).map((r) => `• ${esc(r)}`),
  ].join('\n');
}

export interface SignalView {
  wallet: string;
  walletInfo: WalletRowFull | null;
  market: TokenMarket;
  security: SecurityVerdict;
  spentUsd: number;
  spentBnb: number;
  leaderPriceUsd: number | null;
  chasePct: number | null;
  now: number;
  /** Line describing what the bot did with the signal (position opened, tracked only, paused...) */
  action: string;
  txHash: string;
}

export function msgSignalPassed(v: SignalView): string {
  const m = v.market;
  const w = v.walletInfo;
  const age = ageMinutes(m, v.now);
  const who = w ? `${walletLink(v.wallet)} (امتیاز ${w.score}${w.win_rate !== null ? `، Win ${(w.win_rate * 100).toFixed(0)}%` : ''})` : walletLink(v.wallet);
  const lines = [
    '🟢 <b>سیگنال معتبر — خرید کیف پول واچ‌لیست</b>',
    `${who} خرید:`,
    `🪙 <b>${esc(m.symbol)}</b> — <a href="${links.token(m.address)}">${short(m.address)}</a>`,
    `💵 مبلغ خرید او: <b>${usd(v.spentUsd)}</b>${v.spentBnb > 0 ? ` (${v.spentBnb.toFixed(3)} BNB)` : ''}${v.leaderPriceUsd ? ` | قیمت ورود او: $${price(v.leaderPriceUsd)}` : ''}`,
    `📈 قیمت فعلی: <b>$${price(m.priceUsd)}</b>${v.chasePct !== null ? ` (${pct(v.chasePct)} نسبت به ورود او)` : ''}`,
    `💧 نقدینگی ${usd(m.liquidityUsd)}${m.marketCapUsd ? ` | MC ${usd(m.marketCapUsd)}` : ''} | سن ${age === null ? '؟' : dur(age * 60_000)}`,
    `⏱ تغییر قیمت: 1h ${pct(m.change.h1)} | 6h ${pct(m.change.h6)} | 24h ${pct(m.change.h24)}`,
    `🛡 امنیت: ✅ تأیید شد (tax خرید ${v.security.buyTaxPct.toFixed(1)}٪ / فروش ${v.security.sellTaxPct.toFixed(1)}٪)${
      v.security.warnings.length ? `\n⚠️ هشدار: ${esc(v.security.warnings.join('، '))}` : ''
    }`,
    `📌 ${v.action}`,
    `🔗 <a href="${links.tx(v.txHash)}">تراکنش</a> · <a href="${links.pair(m.pairAddress)}">DexScreener</a> · <a href="${links.dextools(m.pairAddress)}">DEXTools</a> · <a href="${links.gmgn(m.address)}">GMGN</a>`,
  ];
  return lines.join('\n');
}

export function msgSignalRejected(wallet: string, symbol: string | null, token: string, reasons: string[], txHash: string): string {
  return [
    '🔴 <b>خرید کیف پول واچ‌لیست از فیلتر رد شد</b>',
    `${walletLink(wallet)} خرید ${tokenLink(symbol, token)}`,
    ...reasons.slice(0, 5).map((r) => `• ${esc(r)}`),
    `<a href="${links.tx(txHash)}">تراکنش</a>`,
  ].join('\n');
}

export function pnlLine(pnlPct: number | null, pnlBnb: number | null): string {
  if (pnlPct === null) return '—';
  const bnb = pnlBnb !== null && pnlBnb !== 0 ? ` (${pnlBnb > 0 ? '+' : ''}${pnlBnb.toFixed(4)} BNB)` : '';
  return `<b>${pct(pnlPct, 1)}</b>${bnb}`;
}

export function msgPositionClosed(p: PositionRow, now: number): string {
  const icon = (p.pnl_pct ?? 0) >= 0 ? '🏁' : '🔻';
  return [
    `${icon} <b>موقعیت بسته شد</b> — ${tokenLink(p.symbol, p.token)} (${modeFa(p.mode)})`,
    `دلیل: ${REASON_FA[p.close_reason ?? ''] ?? esc(p.close_reason ?? '—')}`,
    `ورود $${price(p.entry_price_usd)} ← خروج $${price(p.last_price_usd)} | PnL: ${pnlLine(p.pnl_pct, p.pnl_bnb)}`,
    `مدت نگهداری: ${dur((p.closed_at ?? now) - p.opened_at)} | کیف پول مرجع: ${walletLink(p.leader)}`,
  ].join('\n');
}

export function msgPositionOpened(p: { symbol: string | null; token: string; mode: string; sizeBnb: number; price: number; note?: string }): string {
  return `📌 <b>موقعیت ${modeFa(p.mode)} باز شد</b>: ${tokenLink(p.symbol, p.token)} | ${p.sizeBnb} BNB @ $${price(p.price)}${p.note ? `\n${esc(p.note)}` : ''}`;
}
