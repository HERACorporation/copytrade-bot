async function call(name, args) {
  const res = await fetch('https://dextrading.com/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const j = await res.json();
  const text = j.result?.content?.[0]?.text ?? JSON.stringify(j);
  console.log('\n====', name, res.status, '====');
  console.log(text.slice(0, 4500));
  return text;
}

const traders = await call('find_traders_to_copy', { chain: 'bsc', period: '7d', style: 'dayTrader', limit: 1 });
let wallet = '';
try {
  const parsed = JSON.parse(traders);
  const row = parsed.traders?.[0] ?? parsed.wallets?.[0] ?? parsed.results?.[0];
  wallet = row?.wallet ?? row?.address ?? '';
  console.log('WALLET_KEY', wallet, 'TOP_KEYS', Object.keys(parsed));
} catch (e) {
  console.log('parse traders failed', e.message);
}
if (wallet) await call('trader_report_card', { wallet, chain: 'bsc' });
await call('smart_money_buying_now', { chain: 'bsc', period: '24h', limit: 1 });
