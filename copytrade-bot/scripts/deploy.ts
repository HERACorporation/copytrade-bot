// One-command deploy used by the GitHub workflow (and usable locally): node scripts/deploy.ts
//   1. checks the secrets            2. finds or creates the D1 database     3. applies the migrations
//   4. deploys the Worker and its secrets in one step      5. registers the Telegram webhook   6. tells you in Telegram
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSecrets, findDatabaseId, readD1Name, readTradeMode, readWorkerName, redact, setDatabaseId, uuidFrom, validateEnv, workersDevUrl,
} from './lib.ts';

const env = process.env;
const tomlPath = 'wrangler.toml';
const secrets = buildSecrets(env);
const sensitive = [...Object.values(secrets), env.CLOUDFLARE_API_TOKEN ?? ''];
const say = (text: string): void => console.log(redact(text, sensitive));
const fail = (text: string): never => {
  console.error(redact(`\n❌ ${text}`, sensitive));
  process.exit(1);
};

function wrangler(args: string[], input?: string): { ok: boolean; out: string } {
  const run = spawnSync('npx', ['--no-install', 'wrangler', ...args], { env, encoding: 'utf8', input, maxBuffer: 32 * 1024 * 1024 });
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  return { ok: run.status === 0, out };
}

async function telegram(method: string, body: Record<string, unknown>): Promise<{ ok: boolean; result?: any; description?: string }> {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await response.json().catch(() => ({ ok: false, description: `HTTP ${response.status}` }))) as { ok: boolean; result?: any; description?: string };
}

let toml = readFileSync(tomlPath, 'utf8');
const workerName = readWorkerName(toml);
const dbName = readD1Name(toml);
const tradeMode = readTradeMode(toml);

// 1 ---------------------------------------------------------------- secrets
say('1/6 Checking the GitHub secrets');
const { errors, warnings } = validateEnv(env, tradeMode);
for (const warning of warnings) say(`⚠️  ${warning}`);
if (errors.length > 0) fail(`Fix these and run the workflow again:\n  - ${errors.join('\n  - ')}`);

const me = await telegram('getMe', {});
if (!me.ok) fail(`Telegram refused TELEGRAM_BOT_TOKEN (${me.description ?? 'unknown error'}). Create the token again with @BotFather.`);
say(`   Telegram bot: @${me.result?.username}`);

// 2 ---------------------------------------------------------------- D1
say(`2/6 D1 database "${dbName}"`);
let databaseId: string | null = null;
const listed = wrangler(['d1', 'list', '--json']);
if (!listed.ok) fail(`Could not list D1 databases. Does the API token have "D1: Edit"?\n${listed.out}`);
databaseId = findDatabaseId(listed.out, dbName);
if (!databaseId) {
  say('   not found, creating it');
  const created = wrangler(['d1', 'create', dbName]);
  if (!created.ok && !/already exists/i.test(created.out)) fail(`Could not create the database:\n${created.out}`);
  databaseId = uuidFrom(created.out) ?? findDatabaseId(wrangler(['d1', 'list', '--json']).out, dbName);
}
if (!databaseId) fail('Could not find the id of the D1 database.');
toml = setDatabaseId(toml, databaseId as string);
writeFileSync(tomlPath, toml);
say(`   database id ${databaseId}`);

// 3 ---------------------------------------------------------------- migrations
say('3/6 Applying database migrations');
const migrated = wrangler(['d1', 'migrations', 'apply', dbName, '--remote']);
say(migrated.out.trim().split('\n').slice(-12).join('\n'));
if (!migrated.ok) fail('The migrations failed (see above). Nothing was deployed.');

// 4 ---------------------------------------------------------------- deploy (+ secrets in the same version)
say('4/6 Deploying the Worker with its secrets');
const dir = mkdtempSync(join(tmpdir(), 'copytrade-'));
const secretsFile = join(dir, 'secrets.json');
let deployOut = '';
try {
  writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
  const deployed = wrangler(['deploy', '--secrets-file', secretsFile]);
  deployOut = deployed.out;
  say(deployed.out.trim().split('\n').slice(-15).join('\n'));
  if (!deployed.ok) fail('wrangler deploy failed (see above). If it says a workers.dev subdomain is missing, open the Cloudflare dashboard > Workers & Pages once and choose a subdomain, then run the workflow again.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 5 ---------------------------------------------------------------- webhook
say('5/6 Registering the Telegram webhook');
let url = workersDevUrl(deployOut, workerName);
if (!url) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/subdomain`, {
    headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
  }).catch(() => null);
  const json = (await response?.json().catch(() => null)) as { result?: { subdomain?: string } } | null;
  if (json?.result?.subdomain) url = `https://${workerName}.${json.result.subdomain}.workers.dev`;
}
if (!url) {
  say(`⚠️  Could not work out the Worker address. Open  https://${workerName}.<your-subdomain>.workers.dev/setup/<TELEGRAM_WEBHOOK_SECRET>  in a browser once.`);
} else {
  let registered = false;
  for (let attempt = 1; attempt <= 6 && !registered; attempt++) {
    const response = await fetch(`${url}/setup/${env.TELEGRAM_WEBHOOK_SECRET}`).catch(() => null);
    registered = response?.ok === true;
    if (!registered) await new Promise((resolve) => setTimeout(resolve, 5000)); // a new version needs a few seconds to be served
  }
  say(registered ? `   webhook registered for ${url}` : `⚠️  Could not register the webhook automatically. Open  ${url}/setup/<TELEGRAM_WEBHOOK_SECRET>  in a browser once.`);
}

// 6 ---------------------------------------------------------------- tell the owner
say('6/6 Sending a message to your Telegram chat');
const commit = (env.GITHUB_SHA ?? '').slice(0, 7);
const sent = await telegram('sendMessage', {
  chat_id: env.TELEGRAM_CHAT_ID,
  text: `🚀 نسخه‌ی جدید بات دیپلوی شد${commit ? ` (${commit})` : ''}\nحالت: ${tradeMode === 'live' ? 'واقعی (live)' : 'شبیه‌سازی (paper)'}\nبرای بررسی اتصال سرویس‌ها /selftest را بفرستید.`,
});
if (!sent.ok) say(`⚠️  Telegram did not accept the message (${sent.description}). Open your bot in Telegram, press Start, and check TELEGRAM_CHAT_ID.`);

say('\n✅ Done. Send /selftest to your bot.');
