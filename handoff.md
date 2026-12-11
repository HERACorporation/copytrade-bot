<!-- HANDOFF-DOC v1 — agent-agnostic resume protocol -->

> **You are reading a handoff document.** A previous agent has handed off its
> working state so you can continue seamlessly. This doc is not a memo — it is
> your input instruction.
>
> **MANDATORY steps BEFORE you do anything:**
>
> 1. **Read the entire doc** (including Section 4 "Decisions & Constraints"
>    and Section 7 "Pitfalls"). No action without full context.
> 2. **Verify the env snapshot** (Section 6): Are you in the right working
>    directory? Does the git branch match? Are the listed processes still
>    running? If not: STOP, report the discrepancy to the user.
> 3. **Read referenced artifacts** (Section 8) if critical context lives there.
> 4. **Confirm to the user in 3–5 lines**: mission understood, next step per
>    Section 3 is X, risks per Section 7 are Y. Ask explicitly:
>    "Should I begin with the next step?"
> 5. **Only act after user confirmation.** Respect verbatim-quoted constraints
>    in Section 4 — the previous agent did not add them for decoration.
>
> **If you are Claude Code with the `handoff` plugin:** Run
> `/handoff:handoff-resume <path-to-this-doc>` — the skill orchestrates steps 1–4
> automatically and marks the index status.
>
> **If you are a different agent** (Codex, Cursor, Gemini, GPT, …): You have
> no skills/slash-commands, but the 5 steps above are all you need. Treat them
> as your immediate TODO list.

---

# Handoff: افزودن DexTrading به‌عنوان منبع پشتیبان (fallback) در ربات کپی‌ترید BSC

> **Status:** open · **Created:** 2026-12-11 18:59 (Tehran) · **Project:** copytrade-bot
> **Original Agent:** Claude (claude.ai، Claude Sonnet 5.5) · **Depth:** rich

<!-- این فایل یک «هندآف زنده» است: کاربر خواسته بعد از هر کار به‌روز شود. وضعیت فعلی = بخش‌های 2، 3 و «Work Log» در انتهای فایل. -->

## 1. Mission

ربات (Cloudflare Worker + D1 + تلگرام) داده‌ی بازار را از GeckoTerminal/DexScreener و داده‌ی کیف‌پول را از Mobula می‌گیرد. از داخل Worker، GeckoTerminal و DexScreener خطای HTTP 429 می‌دهند و کاربر Mobula را نمی‌خواهد. مأموریت: افزودن **DexTrading** (https://dextrading.com — بدون API key) به‌عنوان منبع پشتیبان/جایگزین برای این سرویس‌ها، بدون شکستن رفتار فعلی.

## 2. Current State

- ✅ همه‌ی فایل‌های اصلی پروژه خوانده شد (sources/*, core/*, telegram/commands.ts, config.ts, http.ts, types.ts).
- ✅ تحقیق: DexTrading یک **سرور MCP رایگان و بدون کلید** دارد: `POST https://dextrading.com/api/mcp` (JSON-RPC 2.0، Streamable HTTP). جواب ابزار در `result.content[0].text` به‌صورت **JSON** است.
- ✅ ابزارهای MCP (فقط خواندنی): `find_traders_to_copy`, `trader_report_card`, `compare_traders`, `build_copy_squad`, `smart_money_buying_now` (جزئیات در بخش 8).
- 🔄 در حال تحقیق: شکل دقیق خروجی `trader_report_card` و `find_traders_to_copy` و اینکه آیا سایت (صفحه‌ی توکن) داده‌ی قیمت/امنیت به‌صورت JSON می‌دهد یا نه.
- ⏸️ هنوز هیچ فایل کدی تغییر نکرده است.

## 3. Next Step

پیدا کردن شکل خروجی `trader_report_card` / `find_traders_to_copy` (صفحات glama.ai و مقاله‌ی dev.to «Build a Copy-Trading Research Agent with a Free MCP Server») و سپس نوشتن `src/sources/dextrading.ts`.

## 4. Decisions & Constraints

**محل اعمال تغییرات و هندآف:**
> "لطفا تغییرات رو توی mcp local اعمال کن و لطفا هر کاری میکنی چه تحقیق چه نغییر چه هرکاری توی یه فایل handoff.md اپدیت کن که اگه توکن تموم شد بتونم بدم به یه agent دیگه و بدئنه از کجا شروع کنه"
Constraint: تغییرات مستقیم روی فایل‌های پروژه در `C:\Users\me\Desktop\copytrade-bot` (از طریق filesystem MCP). این فایل بعد از هر قدم به‌روز شود.

**نقش DexTrading:**
> "ببین میشه با همون روش قدیمی دریافت داده به کمک json اون داده ها رو بگیریم و به عنوان fallback برای این ۲ تا باشه تا کار رو انجام بده"
> "main کار اصلیت کار روی اضافه کردن این dextrading باشه"
Constraint: DexTrading منبع پشتیبان (fallback) برای GeckoTerminal/DexScreener و Mobula است؛ کار اصلی همین است.

**Mobula:**
> "من با این mobula اصلا حال نمیکنم جالب نیست"
Constraint: ربات باید بدون `MOBULA_API_KEY` هم کشف و ارزیابی کیف‌پول را انجام دهد (با DexTrading).

## 5. Changed Files

| File | Lines | Status | Note |
|------|-------|--------|------|
| handoff.md | new | created, uncommitted | همین فایل |

## 6. Env Snapshot

- **Working Directory:** `C:\Users\me\Desktop\copytrade-bot` (ویندوز کاربر؛ دسترسی فقط از طریق filesystem MCP — ایجنت روی این ماشین shell ندارد و نمی‌تواند `npm` اجرا کند).
- **Deploy:** هر push روی شاخه‌ی `main` در GitHub → workflow `.github/workflows/deploy.yml` (typecheck + test + `scripts/deploy.ts`).
- **Test Setup:** `npm run check` (typecheck + `node --test`، Node ≥ 22.18). تست‌ها APIها را mock می‌کنند (`test/helpers/net.ts`).
- **Notable Environment Vars:** `MOBULA_API_KEY` تنظیم نشده؛ RPC کار می‌کند (selftest: بلاک 138690141).

## 7. Pitfalls & Learnings

- سندباکس claude.ai به `dextrading.com` دسترسی شبکه ندارد (allowlist) و `web_fetch` فقط GET است؛ پس فراخوانی زنده‌ی MCP از محیط ایجنت ممکن نیست. اولین تست واقعی = `/selftest` در تلگرام بعد از دیپلوی.
- 429 از GeckoTerminal/DexScreener به‌احتمال زیاد به‌خاطر IP مشترک Cloudflare Workers است (سهمیه‌ی هر IP بین همه‌ی Workerها تقسیم می‌شود).
- طبق README مخزن رسمی، ابزارهای MCP دیتای **قیمت/نقدینگی/امنیت توکن** ندارند (فقط کیف‌پول‌ها و خرید smart money). باید صفحه‌ی توکن سایت هم بررسی شود.

## 8. References

- مخزن رسمی: https://github.com/harrywalkr/dextrading-skills (فایل‌های `skills/dextrading-copy-trading/SKILL.md`، `examples/bnb-chain-smart-money.mjs`)
- راهنمای MCP: https://dextrading.com/mcp
- نمونه‌ی فراخوانی:
  `curl -s https://dextrading.com/api/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"smart_money_buying_now","arguments":{"chain":"bsc"}}}'`
- آرگومان‌ها: `find_traders_to_copy` (chain: solana|bsc|base|robinhood، period: 24h|7d|30d، style: any|scalper|dayTrader|swing|holder، limit 1-10) · `trader_report_card` (wallet، chain اختیاری) · `compare_traders` (wallets 2-5، chain) · `build_copy_squad` (chain، size 2-8، style، agree، include) · `smart_money_buying_now` (chain، period: 24h|7d، limit 1-15)
- خروجی تأییدشده‌ی `smart_money_buying_now` (از کد نمونه‌ی رسمی): `{ chain, period, asOf, disclosure, coins: [{ coin, address, signal, provenWallets, boughtUsd, soldUsd, stillHoldingPct, tokenPage, topBuyers: [{ wallet, boughtUsd, profit30dUsd }] }] }`
- صفحات سایت: `https://dextrading.com/tokens/bsc/<token>` · `https://dextrading.com/wallet/<wallet>/bsc`

## Work Log

- 18:59 — بارگذاری filesystem MCP، تأیید نبودِ handoff.md، کلون مخزن dextrading-skills در سندباکس و خواندن همه‌ی فایل‌هایش، ساخت همین فایل.
