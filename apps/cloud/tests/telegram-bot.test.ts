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
  formFields?: Record<string, string>;
}

function createMockTelegramFetch(calls: RecordedTelegramCall[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    let body: Record<string, unknown> | null = null;
    let formFields: Record<string, string> | undefined;
    if (typeof init?.body === 'string' && init.body.trim()) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    } else if (init?.body instanceof FormData) {
      formFields = {};
      init.body.forEach((val, key) => {
        formFields![key] = typeof val === 'string' ? val : `File:${val.name}`;
      });
    }
    calls.push({ url, method, body, formFields });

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

  it(
    'registers webhook with secret_token, protects unwhitelisted chats, executes /stats /recent /check /qr /banks, and auto-notifies incoming payments without duplicates',
    { timeout: 20_000 },
    async () => {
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

    // Verify setWebhook was invoked with secret_token, URL, callback_query, and setMyCommands
    const setWebhookCall = calls.find((c) => c.url.endsWith('/setWebhook'));
    expect(setWebhookCall).toBeDefined();
    const webhookUrl = String(setWebhookCall?.body?.url || '');
    const secretToken = String(setWebhookCall?.body?.secret_token || '');
    expect(webhookUrl).toMatch(/^https:\/\/pay\.comey\.test\/telegram\/webhook\/tgwh_/);
    expect(secretToken.length).toBeGreaterThanOrEqual(32);
    expect(setWebhookCall?.body?.allowed_updates).toEqual(['message', 'callback_query']);
    const setCmdsCall = calls.find((c) => c.url.endsWith('/setMyCommands'));
    expect(setCmdsCall).toBeDefined();
    const cmdList = (setCmdsCall?.body?.commands as Array<{ command: string }> | undefined) ?? [];
    expect(cmdList[0]?.command).toBe('start');
    expect(cmdList.some((c) => c.command === 'bank')).toBe(true);
    expect(cmdList.some((c) => c.command === 'chi')).toBe(true);
    expect(cmdList.some((c) => c.command === 'export')).toBe(true);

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
    const qrButtons = JSON.stringify(photoCall?.body?.reply_markup);
    expect(qrButtons).toContain('"callback_data":"chkqr"');
    expect(qrButtons).toContain('"style":"primary"');
    expect(qrButtons).toContain('"icon_custom_emoji_id":"');
    expect(qrButtons).toContain('"callback_data":"delqr"');
    expect(qrButtons).toContain('"style":"danger"');

    // 7b. /qr with no args renders minimalist preset pad (unstyled presets + red danger Đóng), and qramt:50000 generates a 50k VietQR photo
    const callsBeforePad = calls.length;
    const padRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({ message: { chat: { id: 55512345 }, text: '/qr' } }),
      }),
      env
    );
    expect(padRes.status).toBe(200);
    const padCall = calls.slice(callsBeforePad).find((c) => c.url.endsWith('/sendMessage'));
    expect(JSON.stringify(padCall?.body?.reply_markup)).toContain('"callback_data":"qramt:50000"');
    expect(JSON.stringify(padCall?.body?.reply_markup)).toContain('"style":"danger"');

    const callsBeforePreset = calls.length;
    const presetRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cb_qr_50k',
            data: 'qramt:50000',
            message: { message_id: 888, chat: { id: 55512345 } },
          },
        }),
      }),
      env
    );
    expect(presetRes.status).toBe(200);
    const presetPhoto = calls.slice(callsBeforePreset).find((c) => c.url.endsWith('/sendPhoto'));
    expect(presetPhoto).toBeDefined();
    expect(String(presetPhoto?.body?.photo)).toContain('amount=50000');

    const checkCall = calls.find(
      (c) => c.url.endsWith('/sendMessage') && String(c.body?.text || '').includes('Tra cứu:')
    );
    expect(checkCall).toBeDefined();
    expect(String(checkCall?.body?.text)).toContain('PAID');

    const banksCall = calls.find(
      (c) => c.url.endsWith('/sendMessage') && String(c.body?.text || '').includes('Tài khoản (')
    );
    expect(banksCall).toBeDefined();
    expect(String(banksCall?.body?.text)).toContain('0901234567');

    // 8. Auto-delete paid /qr photo when matching incoming payment arrives (with raw MBVCB memo)
    const callsBeforeQr = calls.length;
    const qrRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({ message: { chat: { id: 55512345 }, text: '/qr 150k QRTEST1' } }),
      }),
      env
    );
    expect(qrRes.status).toBe(200);
    const qrPhotoCallIdx = calls.findIndex((c, idx) => idx >= callsBeforeQr && c.url.endsWith('/sendPhoto'));
    expect(qrPhotoCallIdx).toBeGreaterThanOrEqual(callsBeforeQr);
    // Mock fetch returns result.message_id = calls.length at call time (1-based index = qrPhotoCallIdx + 1)
    const expectedQrMessageId = qrPhotoCallIdx + 1;

    const callsBeforePaid = calls.length;
    const paidSimResp = await app.fetch(
      new Request(`${ORIGIN}/v1/simulator/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          bankAccountId,
          amount: 150_000,
          content:
            'MBVCB.17039842796.6343BFTVG2RMBM7E.QRTEST1.CT tu 1045864832 TRAN MINH TAN toi 0901234567 TRAN MINH TAN tai MB',
        }),
      }),
      env
    );
    expect(paidSimResp.status).toBe(200);

    const deleteCall = calls
      .slice(callsBeforePaid)
      .find((c) => c.url.endsWith('/deleteMessage') && c.body?.message_id === expectedQrMessageId);
    expect(deleteCall).toBeDefined();
    expect(String(deleteCall?.body?.chat_id)).toBe('55512345');

    const paidAlert = calls
      .slice(callsBeforePaid)
      .find((c) => c.url.endsWith('/sendMessage') && String(c.body?.text || '').includes('✓ QR'));
    expect(paidAlert).toBeDefined();
    expect(String(paidAlert?.body?.text)).toContain('<code>QRTEST1</code>');
    expect(String(paidAlert?.body?.text)).not.toContain('MBVCB.17039842796');

    // 9. Manual inline button callback_query "delqr" deletes QR photo cleanly
    const callsBeforeCb = calls.length;
    const cbRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cb_del_01',
            data: 'delqr',
            message: { message_id: 777, chat: { id: 55512345 } },
          },
        }),
      }),
      env
    );
    expect(cbRes.status).toBe(200);
    expect(
      calls
        .slice(callsBeforeCb)
        .some((c) => c.url.endsWith('/deleteMessage') && c.body?.message_id === 777)
    ).toBe(true);
    expect(
      calls
        .slice(callsBeforeCb)
        .some((c) => c.url.endsWith('/answerCallbackQuery') && c.body?.callback_query_id === 'cb_del_01')
    ).toBe(true);

    // 10. Outgoing transfer (-45.000 đ) sends red alert and does NOT mark pending sessions paid
    const pendingSessResp = await app.fetch(
      new Request(`${ORIGIN}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          bankAccountId,
          orderCode: 'CAFE45',
          amount: 45_000,
          ttlSeconds: 900,
        }),
      }),
      env
    );
    expect(pendingSessResp.status).toBe(201);
    const pendingSessData = (await pendingSessResp.json()) as { session: { id: string } };

    const callsBeforeOut = calls.length;
    const outSimResp = await app.fetch(
      new Request(`${ORIGIN}/v1/simulator/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          bankAccountId,
          direction: 'out',
          amount: 45_000,
          content: 'Mua ca phe CAFE45',
          senderName: 'HIGHLANDS COFFEE',
        }),
      }),
      env
    );
    expect(outSimResp.status).toBe(200);
    const outAlert = calls
      .slice(callsBeforeOut)
      .find((c) => c.url.endsWith('/sendMessage') && String(c.body?.text || '').includes('-45.000 đ'));
    expect(outAlert).toBeDefined();
    expect(String(outAlert?.body?.text)).toContain('-45.000 đ');
    expect(String(outAlert?.body?.text)).toContain('HIGHLANDS COFFEE');
    expect(String(outAlert?.body?.text)).not.toContain('🔴');

    const sessAfterOut = await app.fetch(
      new Request(`${ORIGIN}/v1/sessions/${pendingSessData.session.id}`, {
        headers: { Cookie: cookie },
      }),
      env
    );
    const sessAfterOutData = (await sessAfterOut.json()) as { session: { status: string } };
    expect(sessAfterOutData.session.status).toBe('pending');

    // 11. Web API GET /v1/transactions exposes full Sender & Receiver STKs, names, and banks
    const txListResp = await app.fetch(
      new Request(`${ORIGIN}/v1/transactions?limit=10`, { headers: { Cookie: cookie } }),
      env
    );
    expect(txListResp.status).toBe(200);
    const txListData = (await txListResp.json()) as {
      transactions: Array<{
        direction: 'in' | 'out';
        content: string;
        senderAccount: string | null;
        senderName: string | null;
        senderBank: string | null;
        receiverAccount: string | null;
        receiverName: string | null;
        receiverBank: string | null;
      }>;
    };
    const inTx = txListData.transactions.find(
      (t) => t.direction === 'in' && t.content.includes('QRTEST1')
    );
    expect(inTx?.senderAccount).toBe('1045864832');
    expect(inTx?.receiverAccount).toBe('0901234567');
    expect(inTx?.receiverName).toBe('TRAN MINH TAN');
    expect(inTx?.receiverBank).toBe('MB');

    const outTx = txListData.transactions.find(
      (t) => t.direction === 'out' && t.content.includes('CAFE45')
    );
    expect(outTx?.senderAccount).toBe('0901234567');
    expect(outTx?.senderName).toBe('TRAN MINH TAN');
    expect(outTx?.senderBank).toBe('MB');
    expect(outTx?.receiverAccount).toBe('190333444555');
    expect(outTx?.receiverName).toBe('HIGHLANDS COFFEE');

    // 12. /id returns Chat ID + Web Dashboard link button with zero command tutorial lines
    const callsBeforeId = calls.length;
    const idRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({ message: { chat: { id: 55512345 }, text: '/id' } }),
      }),
      env
    );
    expect(idRes.status).toBe(200);
    const idMsg = calls.slice(callsBeforeId).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(idMsg?.body?.text)).toContain('55512345');
    expect(String(idMsg?.body?.text)).toContain(ORIGIN);
    expect(String(idMsg?.body?.text)).not.toContain('/stats');
    expect(JSON.stringify(idMsg?.body?.reply_markup)).toContain(`"url":"${ORIGIN}"`);

    // 13. /bank picker, direct /bank cake shortcut, and seamless editMessageMedia swap to Sacombank
    const callsBeforeBankPicker = calls.length;
    const bankPickerRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({ message: { chat: { id: 55512345 }, text: '/bank' } }),
      }),
      env
    );
    expect(bankPickerRes.status).toBe(200);
    const bankPickerMsg = calls
      .slice(callsBeforeBankPicker)
      .find((c) => c.url.endsWith('/sendMessage'));
    const pickerJson = JSON.stringify(bankPickerMsg?.body?.reply_markup);
    expect(pickerJson).toContain('"callback_data":"myqr:vcb"');
    expect(pickerJson).toContain('"callback_data":"myqr:cake"');
    expect(pickerJson).toContain('"callback_data":"myqr:stb"');
    expect(pickerJson).toContain('"callback_data":"myqr:momo"');
    expect(pickerJson).toContain('"callback_data":"myqr:zalopay"');

    const callsBeforeCakeQr = calls.length;
    const bankCakeRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({ message: { chat: { id: 55512345 }, text: '/bank cake' } }),
      }),
      env
    );
    expect(bankCakeRes.status).toBe(200);
    const cakePhoto = calls.slice(callsBeforeCakeQr).find((c) => c.url.endsWith('/sendPhoto'));
    expect(String(cakePhoto?.body?.photo)).toBe(
      'https://telegraph-image-b5g.pages.dev/file/pf3Z4h.jpg'
    );
    expect(String(cakePhoto?.body?.caption)).toContain('0835117727');

    const callsBeforeSwap = calls.length;
    const swapRes = await app.fetch(
      new Request(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secretToken,
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cb_swap_stb',
            data: 'myqr:stb',
            message: {
              message_id: 901,
              chat: { id: 55512345 },
              photo: [{ file_id: 'fake_photo_id' }],
            },
          },
        }),
      }),
      env
    );
    expect(swapRes.status).toBe(200);
    const editMediaCall = calls
      .slice(callsBeforeSwap)
      .find((c) => c.url.endsWith('/editMessageMedia'));
    expect(editMediaCall).toBeDefined();
    expect(JSON.stringify(editMediaCall?.body?.media)).toContain(
      'https://telegraph-image-b5g.pages.dev/file/j5oiyE.jpg'
    );
    expect(JSON.stringify(editMediaCall?.body?.media)).toContain('060350843976');

    // 14. Super-Bot /start Hub + /chi /thu + undo_tx + /split + /no + /budget + /link + /export + /calc + /sys
    const sendBotCmd = async (text: string) => {
      const r = await app.fetch(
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
      expect(r.status).toBe(200);
    };

    const sendBotCb = async (data: string, messageId = 950) => {
      const r = await app.fetch(
        new Request(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Bot-Api-Secret-Token': secretToken,
          },
          body: JSON.stringify({
            callback_query: {
              id: `cb_${data}`,
              data,
              message: { message_id: messageId, chat: { id: 55512345 } },
            },
          }),
        }),
        env
      );
      expect(r.status).toBe(200);
    };

    // /start Super Hub (Telegram custom emojis + semantic Row 1 focal inline colors only)
    const cStart = calls.length;
    await sendBotCmd('/start');
    const hubMsg = calls.slice(cStart).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(hubMsg?.body?.text)).toContain('<tg-emoji emoji-id="');
    expect(String(hubMsg?.body?.text)).toContain('<b>Comey</b>');
    expect(String(hubMsg?.body?.text)).not.toContain('🟢');
    expect(String(hubMsg?.body?.text)).not.toContain('🔴');
    const hubMarkup = JSON.stringify(hubMsg?.body?.reply_markup);
    expect(hubMarkup).toContain('"callback_data":"cmd:debts"');
    expect(hubMarkup).toContain('"callback_data":"cmd:export"');
    expect(hubMarkup).toContain('"icon_custom_emoji_id":"');
    const hubRows = (
      hubMsg?.body?.reply_markup as {
        inline_keyboard: Array<Array<{ style?: string; icon_custom_emoji_id?: string }>>;
      }
    )?.inline_keyboard;
    expect(hubRows?.[0]?.[0]?.style).toBe('success');
    expect(hubRows?.[0]?.[1]?.style).toBe('primary');
    expect(hubRows?.[0]?.[0]?.icon_custom_emoji_id).toMatch(/^\d+$/);
    expect(hubRows?.slice(1).flat().every((b) => b.style === undefined)).toBe(true);

    // /chi 35k bun bo + undo_tx
    const cChi = calls.length;
    await sendBotCmd('/chi 35k bun bo');
    const chiMsg = calls.slice(cChi).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(chiMsg?.body?.text)).toContain('-35.000 đ');
    const undoMatch = /"callback_data":"(undo_tx:[^"]+)"/.exec(
      JSON.stringify(chiMsg?.body?.reply_markup)
    );
    expect(undoMatch?.[1]).toBeDefined();
    await sendBotCb(undoMatch![1]!);

    // /thu 200k ban do
    const cThu = calls.length;
    await sendBotCmd('/thu 200k ban do');
    const thuMsg = calls.slice(cThu).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(thuMsg?.body?.text)).toContain('+200.000 đ');

    // /split 450k 3 lau -> 150.000 đ / người
    const cSplit = calls.length;
    await sendBotCmd('/split 450k 3 lau');
    const splitPhoto = calls.slice(cSplit).find((c) => c.url.endsWith('/sendPhoto'));
    expect(String(splitPhoto?.body?.photo)).toContain('amount=150000');
    expect(String(splitPhoto?.body?.caption)).toContain('150.000 đ / người');

    // /no Nam 150k com -> receivable debt + debtok settle
    const cNo = calls.length;
    await sendBotCmd('/no Nam 150k com');
    const noMsg = calls.slice(cNo).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(noMsg?.body?.text)).toContain('Nam');
    expect(String(noMsg?.body?.text)).toContain('150.000 đ');
    const debtOkMatch = /"callback_data":"(debtok:[^"]+)"/.exec(
      JSON.stringify(noMsg?.body?.reply_markup)
    );
    expect(debtOkMatch?.[1]).toBeDefined();
    await sendBotCb(debtOkMatch![1]!);

    // /budget 100k + simulated outgoing 90k triggers >=80% budget warning on alert
    await sendBotCmd('/budget 100k');
    const cBudgetAlert = calls.length;
    const outBudgetResp = await app.fetch(
      new Request(`${ORIGIN}/v1/simulator/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          bankAccountId,
          direction: 'out',
          amount: 90_000,
          content: 'Mua sam thang',
        }),
      }),
      env
    );
    expect(outBudgetResp.status).toBe(200);
    const budgetAlert = calls
      .slice(cBudgetAlert)
      .find((c) => c.url.endsWith('/sendMessage') && String(c.body?.text || '').includes('hạn mức'));
    expect(budgetAlert).toBeDefined();

    // /link 150k LINK01 -> hosted /p/<shortId> link
    const cLink = calls.length;
    await sendBotCmd('/link 150k LINK01');
    const linkMsg = calls.slice(cLink).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(linkMsg?.body?.text)).toContain(`${ORIGIN}/p/`);
    expect(String(linkMsg?.body?.text)).toContain('LINK01');

    // /export -> uploads CSV via sendDocument
    const cExport = calls.length;
    await sendBotCmd('/export month');
    const docCall = calls.slice(cExport).find((c) => c.url.endsWith('/sendDocument'));
    expect(docCall).toBeDefined();
    expect(docCall?.formFields?.document).toMatch(/^File:comey-saoke-month-.*\.csv$/);

    // /calc 125k * 2 + 50k -> 300.000 đ
    const cCalc = calls.length;
    await sendBotCmd('/calc 125k * 2 + 50k');
    const calcMsg = calls.slice(cCalc).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(calcMsg?.body?.text)).toContain('300.000 đ');
    expect(JSON.stringify(calcMsg?.body?.reply_markup)).toContain('"callback_data":"qramt:300000"');

    // /sys + toggle_notify
    const cSys = calls.length;
    await sendBotCmd('/sys');
    const sysMsg = calls.slice(cSys).find((c) => c.url.endsWith('/sendMessage'));
    expect(String(sysMsg?.body?.text)).toContain('Trạng thái hệ thống Comey');
    await sendBotCb('toggle_notify');
  });

  it('hard-locks public registration when ALLOW_PUBLIC_SIGNUP is false', async () => {
    const calls: RecordedTelegramCall[] = [];
    const { env, app } = setupTestEnv(calls);

    // Bootstrap first owner while signup is enabled
    await bootstrapWorkspace(app, env);

    // Lock public signup
    const lockedEnv: Env = { ...env, ALLOW_PUBLIC_SIGNUP: 'false' };

    const healthResp = await app.fetch(new Request(`${ORIGIN}/health`), lockedEnv);
    expect(healthResp.status).toBe(200);
    const healthData = (await healthResp.json()) as { ok: boolean; allowPublicSignup: boolean };
    expect(healthData.allowPublicSignup).toBe(false);

    const regResp = await app.fetch(
      new Request(`${ORIGIN}/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({
          email: 'stranger@example.com',
          password: 'Password123!',
          name: 'Stranger',
        }),
      }),
      lockedEnv
    );
    expect(regResp.status).toBe(403);
  });

  it('auto-falls back transparently when Telegram rejects icon_custom_emoji_id with HTTP 400 (non-Premium bot)', async () => {
    const calls: RecordedTelegramCall[] = [];
    const { d1 } = createTestD1Database(MIGRATION_PATH);
    const env: Env = {
      DB: d1,
      MASTER_ENCRYPTION_KEY: 'test_master_encryption_key_32_bytes!!',
      SESSION_SECRET: 'test_session_secret_32_bytes!!',
      INBOUND_EMAIL_DOMAIN: 'in.comey.test',
      PUBLIC_BASE_URL: ORIGIN,
      ALLOW_PUBLIC_SIGNUP: 'true',
    };

    const strictNonPremiumFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : null;
      calls.push({ url, method: init?.method ?? 'GET', body });

      if (url.endsWith('/getMe')) {
        return new Response(
          JSON.stringify({ ok: true, result: { id: 123, is_bot: true, username: 'free_bot' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/sendMessage') && bodyStr.includes('"icon_custom_emoji_id"')) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: BUTTON_CUSTOM_EMOJI_INVALID' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const app = createApp({ webhookFetch: strictNonPremiumFetch });
    const cookie = await bootstrapWorkspace(app, env);
    const botResp = await app.fetch(
      new Request(`${ORIGIN}/v1/telegram-bots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          name: 'Free Owner Bot',
          botToken: BOT_TOKEN,
          allowedChatIds: ['55512345'],
        }),
      }),
      env
    );
    expect(botResp.status).toBe(201);
    const whCall = calls.find((c) => c.url.endsWith('/setWebhook'));
    const webhookUrl = String(whCall?.body?.url || '');
    const secretToken = String(whCall?.body?.secret_token || '');

    const before = calls.length;
    const res = await app.fetch(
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
    expect(res.status).toBe(200);
    const sent = calls.slice(before).filter((c) => c.url.endsWith('/sendMessage'));
    expect(sent.length).toBe(2);
    expect(JSON.stringify(sent[0]?.body?.reply_markup)).toContain('"icon_custom_emoji_id":"');
    expect(JSON.stringify(sent[1]?.body?.reply_markup)).not.toContain('"icon_custom_emoji_id"');
    expect(String(sent[1]?.body?.text)).toContain('<tg-emoji emoji-id="');
  });
});
