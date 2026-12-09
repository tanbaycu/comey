import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Env } from '../src/env.js';
import { parseTelegramAmountToken } from '../src/routes/telegramBots.js';
import { createTestD1Database } from './helpers/sqliteD1.js';

const MIGRATION_PATH = resolve(import.meta.dirname, '../migrations');
const ORIGIN = 'https://pay.comey.test';
const BOT_TOKEN = '123456789:AAHtestTokenForComeyBot_0123456789';

interface RecordedTelegramCall {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

function createMockTelegramFetch(calls: RecordedTelegramCall[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string' && init.body.trim()) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    calls.push({ url, method, body });

    if (url.endsWith('/getMe')) {
      return new Response(
        JSON.stringify({
          ok: true,
          result: { id: 123456789, is_bot: true, first_name: 'Comey Bot', username: 'comey_pay_bot' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

function setupTestEnv(calls: RecordedTelegramCall[]) {
  const { d1 } = createTestD1Database(MIGRATION_PATH);
  const env: Env = {
    DB: d1,
    MASTER_ENCRYPTION_KEY: 'test_master_encryption_key_32_bytes!!',
    SESSION_SECRET: 'test_session_secret_32_bytes!!',
    INBOUND_EMAIL_DOMAIN: 'in.comey.test',
    PUBLIC_BASE_URL: ORIGIN,
    ALLOW_PUBLIC_SIGNUP: 'true',
  };
  const app = createApp({ webhookFetch: createMockTelegramFetch(calls) });
  return { env, app };
}

async function bootstrapWorkspace(app: ReturnType<typeof createApp>, env: Env): Promise<string> {
  const regResp = await app.fetch(
    new Request(`${ORIGIN}/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'tg-owner@comey.vn',
        password: 'Password123!',
        name: 'TG Merchant',
        workspaceName: 'TG Shop',
      }),
    }),
    env
  );
  expect(regResp.status).toBe(201);
  return (regResp.headers.get('set-cookie') || '').split(';')[0] || '';
}

describe('Serverless Telegram Bot (2-in-1 Commands & Auto Payment Alerts)', () => {
  it('parses Vietnamese shorthand amount tokens safely', () => {
    expect(parseTelegramAmountToken('80000')).toBe(80_000);
    expect(parseTelegramAmountToken('80.000')).toBe(80_000);
    expect(parseTelegramAmountToken('80k')).toBe(80_000);
    expect(parseTelegramAmountToken('150K')).toBe(150_000);
    expect(parseTelegramAmountToken('1.5m')).toBe(1_500_000);
    expect(parseTelegramAmountToken('1tr5')).toBe(1_500_000);
    expect(parseTelegramAmountToken('2tr')).toBe(2_000_000);
    expect(parseTelegramAmountToken('0')).toBeNull();
    expect(parseTelegramAmountToken('-50k')).toBeNull();
    expect(parseTelegramAmountToken('abc')).toBeNull();
  });

  it('registers webhook with secret_token, protects unwhitelisted chats, executes /stats /recent /check /qr /banks, and auto-notifies incoming payments without duplicates', async () => {
    const calls: RecordedTelegramCall[] = [];
    const { env, app } = setupTestEnv(calls);
    const cookie = await bootstrapWorkspace(app, env);

    // 1. Add MB bank account
    const accResp = await app.fetch(
      new Request(`${ORIGIN}/v1/bank-accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          bankCode: 'MB',
          accountNumber: '0901234567',
          accountName: 'TRAN MINH TAN',
          strictAuth: true,
        }),
      }),
      env
    );
    expect(accResp.status).toBe(201);
    const accData = (await accResp.json()) as { bankAccount: { id: string } };
    const bankAccountId = accData.bankAccount.id;

    // 2. Create Telegram Bot (without allowedChatIds yet — tests pairing flow!)
    const botResp = await app.fetch(
      new Request(`${ORIGIN}/v1/telegram-bots`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          name: 'Shop Bot',
          botToken: BOT_TOKEN,
          defaultBankAccountId: bankAccountId,
          notifyIncoming: true,
        }),
      }),
      env
    );
    expect(botResp.status).toBe(201);
    const botData = (await botResp.json()) as {
      ok: boolean;
      webhookSynced: boolean;
      bot: { id: string; botUsername: string; allowedChatIds: string[] };
    };
    expect(botData.webhookSynced).toBe(true);
    expect(botData.bot.botUsername).toBe('comey_pay_bot');

    // Verify setWebhook was invoked with secret_token and URL
    const setWebhookCall = calls.find((c) => c.url.endsWith('/setWebhook'));
    expect(setWebhookCall).toBeDefined();
    const webhookUrl = String(setWebhookCall?.body?.url || '');
    const secretToken = String(setWebhookCall?.body?.secret_token || '');
    expect(webhookUrl).toMatch(/^https:\/\/pay\.comey\.test\/telegram\/webhook\/tgwh_/);
    expect(secretToken.length).toBeGreaterThanOrEqual(32);

    // Verify GET /v1/telegram-bots never leaks token or secrets
    const listResp = await app.fetch(
      new Request(`${ORIGIN}/v1/telegram-bots`, { headers: { Cookie: cookie } }),
      env
    );
    const listText = await listResp.text();
    expect(listText).not.toContain(BOT_TOKEN);
    expect(listText).not.toContain(secretToken);

    // 3. Reject forged webhook call (missing/bad secret header)
    const badSecretResp = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
        },
        body: JSON.stringify({ message: { chat: { id: 999999 }, text: '/stats' } }),
      }),
      env
    );
    expect(badSecretResp.status).toBe(401);

    // 4. Unwhitelisted chat calling /start gets Chat ID pairing instructions, /stats is blocked
    const startResp = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({ message: { chat: { id: 55512345 }, text: '/start' } }),
      }),
      env
    );
    expect(startResp.status).toBe(200);
    expect(String(calls[calls.length - 1]?.body?.text)).toContain('55512345');

    const blockedStatsResp = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({ message: { chat: { id: 55512345 }, text: '/stats' } }),
      }),
      env
    );
    expect(blockedStatsResp.status).toBe(200);
    expect(String(calls[calls.length - 1]?.body?.text)).toContain('chưa được cấp quyền');

    // 5. Whitelist chat ID 55512345 via PATCH
    const patchResp = await app.fetch(
      new Request(`${ORIGIN}/v1/telegram-bots/${botData.bot.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          Origin: ORIGIN,
        },
        body: JSON.stringify({ allowedChatIds: ['55512345'] }),
      }),
      env
    );
    expect(patchResp.status).toBe(200);

    // 6. Create a session + simulate payment -> triggers automatic Telegram alert via Bot!
    const sessResp = await app.fetch(
      new Request(`${ORIGIN}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          bankAccountId,
          orderCode: 'DON99',
          amount: 150_000,
          ttlSeconds: 900,
        }),
      }),
      env
    );
    expect(sessResp.status).toBe(201);

    const callsBeforeSim = calls.length;
    const simResp = await app.fetch(
      new Request(`${ORIGIN}/v1/simulator/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          bankAccountId,
          amount: 150_000,
          content: 'CHUYEN KHOAN DON99',
        }),
      }),
      env
    );
    expect(simResp.status).toBe(200);
    const alertCalls = calls.slice(callsBeforeSim).filter((c) => c.url.endsWith('/sendMessage'));
    expect(alertCalls.length).toBe(1);
    expect(String(alertCalls[0]?.body?.chat_id)).toBe('55512345');
    expect(String(alertCalls[0]?.body?.text)).toContain('DON99');

    // 7. Test whitelisted interactive commands: /stats, /recent, /check DON99, /qr 150k DON99, /banks
    for (const text of ['/stats', '/recent', '/check DON99', '/qr 150k DON99', '/banks']) {
      const res = await app.fetch(
        new Request(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Bot-Api-Secret-Token': secretToken,
          },
          body: JSON.stringify({ message: { chat: { id: 55512345 }, text } }),
        }),
        env
      );
      expect(res.status).toBe(200);
    }

    const photoCall = calls.find((c) => c.url.endsWith('/sendPhoto'));
    expect(photoCall).toBeDefined();
    expect(String(photoCall?.body?.photo)).toBe(
      `${ORIGIN}/qr?bank=MB&acc=0901234567&amount=150000&des=DON99&format=png`
    );
    expect(String(photoCall?.body?.caption)).toContain('150.000 đ');

    const checkCall = calls.find(
      (c) => c.url.endsWith('/sendMessage') && String(c.body?.text || '').includes('Kết quả tra cứu')
    );
    expect(checkCall).toBeDefined();
    expect(String(checkCall?.body?.text)).toContain('PAID');

    const banksCall = calls.find(
      (c) =>
        c.url.endsWith('/sendMessage') &&
        String(c.body?.text || '').includes('Tài khoản ngân hàng đang kết nối')
    );
    expect(banksCall).toBeDefined();
    expect(String(banksCall?.body?.text)).toContain('0901234567');
  });
});
