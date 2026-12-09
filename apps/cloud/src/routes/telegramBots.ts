import {
  decryptSecret,
  encryptSecret,
  getBankMetadata,
  randomBase64Url,
  randomHex,
  sha256Hex,
  timingSafeEqual,
} from '@comey/core';
import { Hono } from 'hono';
import type {
  BankAccountRow,
  PaymentSessionRow,
  TelegramBotRow,
  TransactionRow,
} from '../db/types.js';
import type { AppContextEnv } from '../env.js';
import { requireLiveAuth, requireScope, requireWorkspaceAuth } from '../middleware/auth.js';
import { checkLocalRateLimit, getClientIp } from '../middleware/rateLimit.js';
import { recordAuditLog } from '../services/audit.js';

const TELEGRAM_BOT_TOKEN_REGEX = /^\d{4,20}:[A-Za-z0-9_-]{16,120}$/;
const TELEGRAM_CHAT_ID_REGEX = /^-?\d{4,24}$/;
const MAX_QR_AMOUNT_VND = 500_000_000_000;
const VN_OFFSET_MS = 7 * 3600 * 1000;

export function parseAllowedChatIds(
  raw: unknown
): { ok: true; chatIds: string[] } | { ok: false; reason: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, chatIds: [] };
  }

  const tokens = Array.isArray(raw)
    ? raw.map((item) => String(item ?? '').trim()).filter(Boolean)
    : String(raw)
        .split(/[\s,;]+/)
        .map((item) => item.trim())
        .filter(Boolean);

  if (tokens.length === 0) {
    return { ok: true, chatIds: [] };
  }
  if (tokens.length > 20) {
    return { ok: false, reason: 'Tối đa 20 Chat ID cho mỗi Bot Telegram' };
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of tokens) {
    if (!TELEGRAM_CHAT_ID_REGEX.test(id)) {
      return {
        ok: false,
        reason: `Chat ID không hợp lệ: ${id} (phải là số nguyên, VD: 987654321 hoặc -1001234567890)`,
      };
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return { ok: true, chatIds: out };
}

function parseStoredChatIds(raw: string | null): string[] {
  if (!raw) return [];
  const parsed = parseAllowedChatIds(raw);
  return parsed.ok ? parsed.chatIds : [];
}

function sanitizeTelegramBot(row: TelegramBotRow) {
  return {
    id: row.id,
    name: row.name,
    botUsername: row.bot_username,
    allowedChatIds: parseStoredChatIds(row.allowed_chat_ids),
    defaultBankAccountId: row.default_bank_account_id,
    notifyIncoming: row.notify_incoming === 1,
    enabled: row.enabled === 1,
    lastWebhookAt: row.last_webhook_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function escHtml(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeLike(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function formatVndPlain(amount: number): string {
  if (!Number.isFinite(amount)) return '0 đ';
  const rounded = Math.round(amount);
  const sign = rounded < 0 ? '-' : '';
  const digits = Math.abs(rounded)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}${digits} đ`;
}

function formatVnTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms + VN_OFFSET_MS);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd}/${mm} ${hh}:${mi}`;
}

function getVnDayStartUtcIso(nowMs: number): string {
  const shifted = new Date(nowMs + VN_OFFSET_MS);
  const startShiftedMs = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    0,
    0,
    0,
    0
  );
  return new Date(startShiftedMs - VN_OFFSET_MS).toISOString();
}

export function parseTelegramAmountToken(raw: string): number | null {
  const cleaned = raw.trim().toLowerCase().replace(/[,_\s]/g, '');
  if (!cleaned) return null;

  // Support Vietnamese shorthand like "1tr5" -> 1_500_000, "2tr" -> 2_000_000
  const trCompact = /^(\d+)tr(\d+)?$/.exec(cleaned);
  if (trCompact) {
    const whole = Number(trCompact[1]);
    const fracStr = trCompact[2] ?? '';
    const frac = fracStr ? Number(`0.${fracStr}`) : 0;
    const val = Math.round((whole + frac) * 1_000_000);
    return Number.isSafeInteger(val) && val > 0 && val <= MAX_QR_AMOUNT_VND ? val : null;
  }

  const unitMatch = /^(\d+(?:\.\d+)?)(k|m)$/.exec(cleaned);
  if (unitMatch) {
    const num = Number(unitMatch[1]);
    const mult = unitMatch[2] === 'm' ? 1_000_000 : 1_000;
    const val = Math.round(num * mult);
    return Number.isSafeInteger(val) && val > 0 && val <= MAX_QR_AMOUNT_VND ? val : null;
  }

  // Plain digits with optional dot thousands separators (e.g. "80.000" -> 80000)
  const digitsOnly = cleaned.replace(/\./g, '');
  if (!/^\d{1,12}$/.test(digitsOnly)) return null;
  const val = Number(digitsOnly);
  return Number.isSafeInteger(val) && val > 0 && val <= MAX_QR_AMOUNT_VND ? val : null;
}

function resolvePublicBaseUrl(configured: string | undefined, requestUrl: string): string {
  const raw = (configured || '').trim();
  if (raw) return raw.replace(/\/+$/, '');
  return new URL(requestUrl).origin.replace(/\/+$/, '');
}

async function callTelegramApi<T = unknown>(
  fetchFn: typeof fetch,
  botToken: string,
  method: string,
  payload?: Record<string, unknown>
): Promise<{ ok: boolean; status: number; result?: T; description?: string }> {
  try {
    const url = `https://api.telegram.org/bot${botToken}/${method}`;
    const init: RequestInit = payload
      ? {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Comey-Telegram-Bot/1.0',
          },
          body: JSON.stringify(payload),
        }
      : {
          method: 'GET',
          headers: { 'User-Agent': 'Comey-Telegram-Bot/1.0' },
        };
    const resp = await fetchFn(url, init);
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      result?: T;
      description?: string;
    } | null;
    return {
      ok: resp.ok && data?.ok === true,
      status: resp.status,
      result: data?.result,
      description: data?.description,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      description: err instanceof Error ? err.message : 'Telegram network error',
    };
  }
}

function buildCommandHelpHtml(chatId: string): string {
  return [
    '<b>Comey Bot — Trợ lý đối soát &amp; VietQR 24/7</b>',
    `Chat ID: <code>${escHtml(chatId)}</code>`,
    '',
    '<b>Các lệnh hỗ trợ:</b>',
    '/stats — Thống kê doanh thu hôm nay, 7 ngày &amp; tổng',
    '/recent — 5 giao dịch tiền vào mới nhất',
    '/check <code>MÃ_ĐƠN</code> — Tra cứu đơn hàng / nội dung CK',
    '/qr <code>80k DON102</code> — Sinh ảnh VietQR gửi thẳng vào chat',
    '/banks — Danh sách tài khoản ngân hàng đang kết nối',
    '/id — Xem Chat ID hiện tại',
  ].join('\n');
}

export interface TelegramBotRouteOptions {
  telegramFetch?: typeof fetch;
}

export function createTelegramBotRoutes(options?: TelegramBotRouteOptions): {
  management: Hono<AppContextEnv>;
  webhook: Hono<AppContextEnv>;
} {
  const fetchFn = options?.telegramFetch ?? globalThis.fetch;

  const management = new Hono<AppContextEnv>();
  management.use('*', requireWorkspaceAuth);

  management.get('/', requireScope('webhooks:read'), async (c) => {
    const workspaceId = c.get('workspaceId');
    const rows = await c.env.DB.prepare(
      `SELECT * FROM telegram_bots WHERE workspace_id = ? ORDER BY created_at DESC`
    )
      .bind(workspaceId)
      .all<TelegramBotRow>();
    return c.json({
      ok: true,
      bots: rows.results.map(sanitizeTelegramBot),
    });
  });

  management.post('/', requireLiveAuth, requireScope('webhooks:write'), async (c) => {
    const workspaceId = c.get('workspaceId');
    const body = (await c.req.json().catch(() => null)) as {
      name?: string;
      botToken?: string;
      allowedChatIds?: string | string[] | null;
      defaultBankAccountId?: string | null;
      notifyIncoming?: boolean;
    } | null;

    const botToken = String(body?.botToken || '').trim();
    if (!TELEGRAM_BOT_TOKEN_REGEX.test(botToken)) {
      return c.json(
        {
          ok: false,
          error: 'Telegram Bot Token không đúng định dạng (lấy từ @BotFather, VD: 123456789:AAH...)',
        },
        400
      );
    }

    const parsedChats = parseAllowedChatIds(body?.allowedChatIds);
    if (!parsedChats.ok) {
      return c.json({ ok: false, error: parsedChats.reason }, 400);
    }

    let defaultBankAccountId: string | null = body?.defaultBankAccountId
      ? String(body.defaultBankAccountId).trim()
      : null;
    if (defaultBankAccountId) {
      const bankRow = await c.env.DB.prepare(
        `SELECT id FROM bank_accounts WHERE id = ? AND workspace_id = ?`
      )
        .bind(defaultBankAccountId, workspaceId)
        .first<{ id: string }>();
      if (!bankRow) {
        return c.json({ ok: false, error: 'Tài khoản ngân hàng mặc định không tồn tại' }, 404);
      }
    } else {
      defaultBankAccountId = null;
    }

    const meRes = await callTelegramApi<{ username?: string; first_name?: string }>(
      fetchFn,
      botToken,
      'getMe'
    );
    if (!meRes.ok || !meRes.result) {
      return c.json(
        {
          ok: false,
          error: `Bot Token không hợp lệ hoặc Telegram từ chối: ${meRes.description || 'Unauthorized'}`,
        },
        400
      );
    }

    const botUsername = meRes.result.username || null;
    const name =
      String(body?.name || '').trim() ||
      (botUsername ? `@${botUsername}` : meRes.result.first_name || 'Comey Telegram Bot');

    const webhookToken = `tgwh_${randomBase64Url(24)}`;
    const webhookTokenHash = await sha256Hex(webhookToken);
    const secretHeader = randomHex(24);

    const [botTokenEnc, secretHeaderEnc] = await Promise.all([
      encryptSecret(botToken, c.env.MASTER_ENCRYPTION_KEY),
      encryptSecret(secretHeader, c.env.MASTER_ENCRYPTION_KEY),
    ]);

    const id = `tgb_${randomHex(10)}`;
    const nowIso = new Date().toISOString();
    const notifyIncoming = body?.notifyIncoming === false ? 0 : 1;

    const baseUrl = resolvePublicBaseUrl(c.env.PUBLIC_BASE_URL, c.req.url);
    let webhookSynced = false;
    let webhookNote: string | null = null;

    if (baseUrl.startsWith('https://')) {
      const whRes = await callTelegramApi(fetchFn, botToken, 'setWebhook', {
        url: `${baseUrl}/telegram/webhook/${webhookToken}`,
        secret_token: secretHeader,
        allowed_updates: ['message'],
        drop_pending_updates: false,
      });
      webhookSynced = whRes.ok;
      if (!whRes.ok) {
        webhookNote = whRes.description || 'Chưa đồng bộ được Webhook với Telegram';
      }
    } else {
      webhookNote =
        'Đang chạy HTTP local; hãy bấm "Đồng bộ Webhook" sau khi truy cập bản HTTPS Cloudflare.';
    }

    await c.env.DB.prepare(
      `INSERT INTO telegram_bots (
        id, workspace_id, name, bot_username, bot_token_enc,
        webhook_token_hash, secret_header_enc, allowed_chat_ids,
        default_bank_account_id, notify_incoming, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
      .bind(
        id,
        workspaceId,
        name,
        botUsername,
        botTokenEnc,
        webhookTokenHash,
        secretHeaderEnc,
        parsedChats.chatIds.length > 0 ? parsedChats.chatIds.join(',') : null,
        defaultBankAccountId,
        notifyIncoming,
        nowIso,
        nowIso
      )
      .run();

    await recordAuditLog(c.env, {
      workspaceId,
      actorType: c.get('apiKeyId') ? 'api_key' : 'user',
      actorId: c.get('apiKeyId') ?? c.get('userId'),
      action: 'telegram_bot.create',
      resourceType: 'telegram_bot',
      resourceId: id,
      ip: getClientIp(c),
      meta: { botUsername, webhookSynced, chatCount: parsedChats.chatIds.length },
    });

    const created = await c.env.DB.prepare(
      `SELECT * FROM telegram_bots WHERE id = ? AND workspace_id = ?`
    )
      .bind(id, workspaceId)
      .first<TelegramBotRow>();

    return c.json(
      {
        ok: true,
        bot: sanitizeTelegramBot(created!),
        webhookSynced,
        webhookNote,
      },
      201
    );
  });

  management.patch('/:id', requireLiveAuth, requireScope('webhooks:write'), async (c) => {
    const workspaceId = c.get('workspaceId');
    const id = c.req.param('id');
    const existing = await c.env.DB.prepare(
      `SELECT * FROM telegram_bots WHERE id = ? AND workspace_id = ?`
    )
      .bind(id, workspaceId)
      .first<TelegramBotRow>();
    if (!existing) {
      return c.json({ ok: false, error: 'Không tìm thấy Bot Telegram' }, 404);
    }

    const body = (await c.req.json().catch(() => null)) as {
      name?: string;
      allowedChatIds?: string | string[] | null;
      defaultBankAccountId?: string | null;
      notifyIncoming?: boolean;
      enabled?: boolean;
    } | null;

    let nextChatIdsStr = existing.allowed_chat_ids;
    if (body?.allowedChatIds !== undefined) {
      const parsed = parseAllowedChatIds(body.allowedChatIds);
      if (!parsed.ok) {
        return c.json({ ok: false, error: parsed.reason }, 400);
      }
      nextChatIdsStr = parsed.chatIds.length > 0 ? parsed.chatIds.join(',') : null;
    }

    let nextBankId = existing.default_bank_account_id;
    if (body?.defaultBankAccountId !== undefined) {
      if (body.defaultBankAccountId === null || body.defaultBankAccountId === '') {
        nextBankId = null;
      } else {
        const bankRow = await c.env.DB.prepare(
          `SELECT id FROM bank_accounts WHERE id = ? AND workspace_id = ?`
        )
          .bind(body.defaultBankAccountId, workspaceId)
          .first<{ id: string }>();
        if (!bankRow) {
          return c.json({ ok: false, error: 'Tài khoản ngân hàng không tồn tại' }, 404);
        }
        nextBankId = bankRow.id;
      }
    }

    const nextName =
      body?.name !== undefined ? String(body.name).trim() || existing.name : existing.name;
    const nextNotify =
      body?.notifyIncoming !== undefined
        ? body.notifyIncoming
          ? 1
          : 0
        : existing.notify_incoming;
    const nextEnabled =
      body?.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled;
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE telegram_bots
       SET name = ?, allowed_chat_ids = ?, default_bank_account_id = ?,
           notify_incoming = ?, enabled = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    )
      .bind(nextName, nextChatIdsStr, nextBankId, nextNotify, nextEnabled, nowIso, id, workspaceId)
      .run();

    const updated = await c.env.DB.prepare(
      `SELECT * FROM telegram_bots WHERE id = ? AND workspace_id = ?`
    )
      .bind(id, workspaceId)
      .first<TelegramBotRow>();

    return c.json({ ok: true, bot: sanitizeTelegramBot(updated!) });
  });

  management.post(
    '/:id/sync-webhook',
    requireLiveAuth,
    requireScope('webhooks:write'),
    async (c) => {
      const workspaceId = c.get('workspaceId');
      const id = c.req.param('id');
      const existing = await c.env.DB.prepare(
        `SELECT * FROM telegram_bots WHERE id = ? AND workspace_id = ?`
      )
        .bind(id, workspaceId)
        .first<TelegramBotRow>();
      if (!existing) {
        return c.json({ ok: false, error: 'Không tìm thấy Bot Telegram' }, 404);
      }

      const baseUrl = resolvePublicBaseUrl(c.env.PUBLIC_BASE_URL, c.req.url);
      if (!baseUrl.startsWith('https://')) {
        return c.json(
          {
            ok: false,
            error:
              'Telegram yêu cầu Webhook HTTPS công khai. Hãy truy cập bản đã deploy trên Cloudflare Workers.',
          },
          400
        );
      }

      const botToken = await decryptSecret(existing.bot_token_enc, c.env.MASTER_ENCRYPTION_KEY);
      const webhookToken = `tgwh_${randomBase64Url(24)}`;
      const webhookTokenHash = await sha256Hex(webhookToken);
      const secretHeader = randomHex(24);
      const secretHeaderEnc = await encryptSecret(secretHeader, c.env.MASTER_ENCRYPTION_KEY);

      const whRes = await callTelegramApi(fetchFn, botToken, 'setWebhook', {
        url: `${baseUrl}/telegram/webhook/${webhookToken}`,
        secret_token: secretHeader,
        allowed_updates: ['message'],
        drop_pending_updates: false,
      });

      if (!whRes.ok) {
        return c.json(
          {
            ok: false,
            error: `Telegram từ chối setWebhook: ${whRes.description || 'Unknown error'}`,
          },
          502
        );
      }

      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE telegram_bots
         SET webhook_token_hash = ?, secret_header_enc = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      )
        .bind(webhookTokenHash, secretHeaderEnc, nowIso, id, workspaceId)
        .run();

      const updated = await c.env.DB.prepare(
        `SELECT * FROM telegram_bots WHERE id = ? AND workspace_id = ?`
      )
        .bind(id, workspaceId)
        .first<TelegramBotRow>();

      return c.json({ ok: true, bot: sanitizeTelegramBot(updated!), webhookSynced: true });
    }
  );

  management.post('/:id/test', requireLiveAuth, requireScope('webhooks:write'), async (c) => {
    const workspaceId = c.get('workspaceId');
    const id = c.req.param('id');
    const existing = await c.env.DB.prepare(
      `SELECT * FROM telegram_bots WHERE id = ? AND workspace_id = ?`
    )
      .bind(id, workspaceId)
      .first<TelegramBotRow>();
    if (!existing) {
      return c.json({ ok: false, error: 'Không tìm thấy Bot Telegram' }, 404);
    }

    const body = (await c.req.json().catch(() => null)) as { chatId?: string } | null;
    const allowed = parseStoredChatIds(existing.allowed_chat_ids);
    const targetChatId = body?.chatId?.trim() || allowed[0] || '';
    if (!TELEGRAM_CHAT_ID_REGEX.test(targetChatId)) {
      return c.json(
        {
          ok: false,
          error:
            'Chưa có Chat ID. Hãy mở Bot trên Telegram, bấm /start để lấy Chat ID rồi lưu vào danh sách được phép.',
        },
        400
      );
    }

    const botToken = await decryptSecret(existing.bot_token_enc, c.env.MASTER_ENCRYPTION_KEY);
    const sendRes = await callTelegramApi(fetchFn, botToken, 'sendMessage', {
      chat_id: targetChatId,
      parse_mode: 'HTML',
      text: [
        '<b>Kết nối Comey Bot thành công</b>',
        `Bot: <b>${escHtml(existing.name)}</b>`,
        `Chat ID: <code>${escHtml(targetChatId)}</code>`,
        'Gõ /stats, /recent, /check hoặc /qr 80k DON102 ngay trong khung chat này.',
      ].join('\n'),
    });

    if (!sendRes.ok) {
      return c.json(
        {
          ok: false,
          error: `Telegram không gửi được tin nhắn: ${sendRes.description || 'Forbidden'}`,
        },
        502
      );
    }

    return c.json({ ok: true, chatId: targetChatId });
  });

  management.delete('/:id', requireLiveAuth, requireScope('webhooks:write'), async (c) => {
    const workspaceId = c.get('workspaceId');
    const id = c.req.param('id');
    const existing = await c.env.DB.prepare(
      `SELECT * FROM telegram_bots WHERE id = ? AND workspace_id = ?`
    )
      .bind(id, workspaceId)
      .first<TelegramBotRow>();
    if (!existing) {
      return c.json({ ok: false, error: 'Không tìm thấy Bot Telegram' }, 404);
    }

    try {
      const botToken = await decryptSecret(existing.bot_token_enc, c.env.MASTER_ENCRYPTION_KEY);
      await callTelegramApi(fetchFn, botToken, 'deleteWebhook', { drop_pending_updates: false });
    } catch {
      // Best-effort cleanup on remote Telegram
    }

    await c.env.DB.prepare(`DELETE FROM telegram_bots WHERE id = ? AND workspace_id = ?`)
      .bind(id, workspaceId)
      .run();

    await recordAuditLog(c.env, {
      workspaceId,
      actorType: c.get('apiKeyId') ? 'api_key' : 'user',
      actorId: c.get('apiKeyId') ?? c.get('userId'),
      action: 'telegram_bot.delete',
      resourceType: 'telegram_bot',
      resourceId: id,
      ip: getClientIp(c),
    });

    return c.json({ ok: true });
  });

  // Public Serverless Telegram Webhook Receiver (mounted outside /v1/*)
  const webhook = new Hono<AppContextEnv>();

  webhook.post('/:webhookToken', async (c) => {
    const webhookToken = c.req.param('webhookToken');
    const rl = checkLocalRateLimit(
      c.env.DB,
      `tg_wh:${webhookToken.slice(0, 24)}`,
      180,
      60_000
    );
    if (!rl.allowed) {
      return c.json({ ok: false, error: 'Rate limit exceeded' }, 429);
    }

    const tokenHash = await sha256Hex(webhookToken);
    const bot = await c.env.DB.prepare(
      `SELECT * FROM telegram_bots WHERE webhook_token_hash = ? AND enabled = 1`
    )
      .bind(tokenHash)
      .first<TelegramBotRow>();

    if (!bot) {
      return c.json({ ok: false, error: 'Not Found' }, 404);
    }

    const providedSecret = (c.req.header('x-telegram-bot-api-secret-token') || '').trim();
    const expectedSecret = await decryptSecret(bot.secret_header_enc, c.env.MASTER_ENCRYPTION_KEY);
    if (!providedSecret) {
      return c.json({ ok: false, error: 'Unauthorized' }, 401);
    }
    const [provHash, expHash] = await Promise.all([
      sha256Hex(providedSecret),
      sha256Hex(expectedSecret),
    ]);
    if (!timingSafeEqual(provHash, expHash)) {
      return c.json({ ok: false, error: 'Unauthorized' }, 401);
    }

    const nowMs = Date.now();
    const lastMs = bot.last_webhook_at ? Date.parse(bot.last_webhook_at) : 0;
    if (!Number.isFinite(lastMs) || nowMs - lastMs >= 60_000) {
      await c.env.DB.prepare(`UPDATE telegram_bots SET last_webhook_at = ? WHERE id = ?`)
        .bind(new Date(nowMs).toISOString(), bot.id)
        .run();
    }

    const update = (await c.req.json().catch(() => null)) as {
      message?: {
        chat?: { id?: number | string };
        text?: string;
      };
    } | null;

    const msg = update?.message;
    const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : null;
    const rawText = typeof msg?.text === 'string' ? msg.text.trim() : '';

    if (!chatId || !rawText.startsWith('/')) {
      return c.json({ ok: true });
    }

    const firstToken = rawText.split(/\s+/)[0] ?? '';
    const cmd = firstToken.slice(1).split('@')[0]?.toLowerCase() ?? '';
    const argsText = rawText.slice(firstToken.length).trim();

    const botToken = await decryptSecret(bot.bot_token_enc, c.env.MASTER_ENCRYPTION_KEY);
    const allowedIds = parseStoredChatIds(bot.allowed_chat_ids);
    const isWhitelisted = allowedIds.length > 0 && allowedIds.includes(chatId);

    const replyText = async (html: string) => {
      await callTelegramApi(fetchFn, botToken, 'sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: html,
      });
    };

    if (!isWhitelisted) {
      if (cmd === 'start' || cmd === 'help' || cmd === 'id') {
        await replyText(
          [
            '<b>Xin chào từ Comey Bot</b>',
            `Chat ID của cuộc trò chuyện này: <code>${escHtml(chatId)}</code>`,
            '',
            'Để kích hoạt tự động báo tiền về và mở khóa lệnh <code>/stats</code>, <code>/recent</code>, <code>/check</code>, <code>/qr</code>:',
            '1. Mở giao diện Web Comey -> mục <b>Bot Telegram</b>',
            `2. Dán <code>${escHtml(chatId)}</code> vào ô <b>Chat ID được phép</b> rồi lưu lại.`,
          ].join('\n')
        );
      } else {
        await replyText(
          `Chat ID <code>${escHtml(chatId)}</code> chưa được cấp quyền. Hãy thêm ID này trong mục <b>Bot Telegram</b> trên giao diện Web Comey.`
        );
      }
      return c.json({ ok: true });
    }

    if (cmd === 'start' || cmd === 'help' || cmd === 'id') {
      await replyText(buildCommandHelpHtml(chatId));
      return c.json({ ok: true });
    }

    if (cmd === 'stats') {
      const todayIso = getVnDayStartUtcIso(nowMs);
      const weekIso = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();

      const [todayRow, weekRow, allRow, testRow, sessRow] = await Promise.all([
        c.env.DB.prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
           FROM transactions
           WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
        )
          .bind(bot.workspace_id, todayIso)
          .first<{ total: number; cnt: number }>(),
        c.env.DB.prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
           FROM transactions
           WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
        )
          .bind(bot.workspace_id, weekIso)
          .first<{ total: number; cnt: number }>(),
        c.env.DB.prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
           FROM transactions
           WHERE workspace_id = ? AND direction = 'in' AND is_test = 0`
        )
          .bind(bot.workspace_id)
          .first<{ total: number; cnt: number }>(),
        c.env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM transactions WHERE workspace_id = ? AND direction = 'in' AND is_test = 1`
        )
          .bind(bot.workspace_id)
          .first<{ cnt: number }>(),
        c.env.DB.prepare(
          `SELECT
             SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid_cnt,
             SUM(CASE WHEN status IN ('pending', 'underpaid') THEN 1 ELSE 0 END) AS pending_cnt
           FROM payment_sessions
           WHERE workspace_id = ?`
        )
          .bind(bot.workspace_id)
          .first<{ paid_cnt: number | null; pending_cnt: number | null }>(),
      ]);

      const lines = [
        '<b>Thống kê dòng tiền Comey</b>',
        '',
        `Hôm nay (GMT+7): <b>${formatVndPlain(Number(todayRow?.total ?? 0))}</b> (${Number(todayRow?.cnt ?? 0)} GD)`,
        `7 ngày qua: <b>${formatVndPlain(Number(weekRow?.total ?? 0))}</b> (${Number(weekRow?.cnt ?? 0)} GD)`,
        `Tổng lũy kế: <b>${formatVndPlain(Number(allRow?.total ?? 0))}</b> (${Number(allRow?.cnt ?? 0)} GD)`,
        '',
        `Phiên QR hoàn tất: <b>${Number(sessRow?.paid_cnt ?? 0)}</b> | Đang chờ: <b>${Number(sessRow?.pending_cnt ?? 0)}</b>`,
      ];
      if (Number(testRow?.cnt ?? 0) > 0) {
        lines.push(`Giao dịch mô phỏng (Test): ${Number(testRow?.cnt ?? 0)} GD`);
      }

      await replyText(lines.join('\n'));
      return c.json({ ok: true });
    }

    if (cmd === 'recent') {
      const txRows = await c.env.DB.prepare(
        `SELECT * FROM transactions
         WHERE workspace_id = ? AND direction = 'in'
         ORDER BY created_at DESC
         LIMIT 5`
      )
        .bind(bot.workspace_id)
        .all<TransactionRow>();

      if (txRows.results.length === 0) {
        await replyText(
          'Chưa có giao dịch tiền vào nào. Bạn có thể chạy <b>Mô phỏng giao dịch</b> trên Web Comey để kiểm thử.'
        );
        return c.json({ ok: true });
      }

      const lines = ['<b>5 giao dịch tiền vào gần nhất</b>', ''];
      for (const tx of txRows.results) {
        const tag = tx.is_test === 1 ? '[TEST] ' : '';
        lines.push(
          `${tag}<b>+${formatVndPlain(tx.amount)}</b> (${escHtml(tx.bank_code)})`
        );
        lines.push(
          `ND: <code>${escHtml(tx.content.slice(0, 72))}</code> (${formatVnTime(tx.occurred_at || tx.created_at)})`
        );
        lines.push('');
      }
      await replyText(lines.join('\n').trim());
      return c.json({ ok: true });
    }

    if (cmd === 'check') {
      if (!argsText) {
        await replyText(
          'Cú pháp: <code>/check MÃ_ĐƠN</code> hoặc <code>/check TỪ_KHÓA</code>\nVí dụ: <code>/check DON102</code>'
        );
        return c.json({ ok: true });
      }

      const keyword = argsText.slice(0, 64);
      const upperKeyword = keyword.toUpperCase();
      const likePattern = `%${escapeLike(upperKeyword)}%`;

      const [sessionRow, txRows] = await Promise.all([
        c.env.DB.prepare(
          `SELECT * FROM payment_sessions
           WHERE workspace_id = ? AND (UPPER(order_code) = ? OR short_id = ?)
           ORDER BY created_at DESC
           LIMIT 1`
        )
          .bind(bot.workspace_id, upperKeyword, keyword)
          .first<PaymentSessionRow>(),
        c.env.DB.prepare(
          `SELECT * FROM transactions
           WHERE workspace_id = ?
             AND (UPPER(matched_order_code) = ? OR bank_tx_id = ? OR UPPER(content) LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC
           LIMIT 5`
        )
          .bind(bot.workspace_id, upperKeyword, keyword, likePattern)
          .all<TransactionRow>(),
      ]);

      if (!sessionRow && txRows.results.length === 0) {
        await replyText(
          `Không tìm thấy phiên QR hay giao dịch nào khớp với <code>${escHtml(keyword)}</code>.`
        );
        return c.json({ ok: true });
      }

      const lines = [`<b>Kết quả tra cứu: ${escHtml(keyword)}</b>`, ''];
      if (sessionRow) {
        lines.push(
          `Phiên QR <code>${escHtml(sessionRow.order_code)}</code>: <b>${escHtml(sessionRow.status.toUpperCase())}</b>`
        );
        lines.push(
          `Cần thu: ${formatVndPlain(sessionRow.expected_amount)} | Đã nhận: <b>${formatVndPlain(sessionRow.received_amount)}</b>`
        );
        lines.push('');
      }
      if (txRows.results.length > 0) {
        lines.push(`<b>Giao dịch khớp (${txRows.results.length}):</b>`);
        for (const tx of txRows.results) {
          const tag = tx.is_test === 1 ? '[TEST] ' : '';
          lines.push(
            `- ${tag}<b>+${formatVndPlain(tx.amount)}</b> (${escHtml(tx.bank_code)}) | <code>${escHtml(tx.content.slice(0, 60))}</code> (${formatVnTime(tx.occurred_at || tx.created_at)})`
          );
        }
      }

      await replyText(lines.join('\n').trim());
      return c.json({ ok: true });
    }

    if (cmd === 'qr') {
      const parts = argsText.split(/\s+/).filter(Boolean);
      const amount = parts[0] ? parseTelegramAmountToken(parts[0]) : null;
      if (!amount) {
        await replyText(
          'Cú pháp: <code>/qr SỐ_TIỀN [NỘI_DUNG]</code>\nVí dụ: <code>/qr 80k DON102</code> hoặc <code>/qr 250000 CAFE</code>'
        );
        return c.json({ ok: true });
      }

      const note = parts.slice(1).join(' ').slice(0, 72) || `CM${Date.now().toString().slice(-6)}`;

      let bankAccount: BankAccountRow | null = null;
      if (bot.default_bank_account_id) {
        bankAccount = await c.env.DB.prepare(
          `SELECT * FROM bank_accounts WHERE id = ? AND workspace_id = ? AND enabled = 1`
        )
          .bind(bot.default_bank_account_id, bot.workspace_id)
          .first<BankAccountRow>();
      }
      if (!bankAccount) {
        bankAccount = await c.env.DB.prepare(
          `SELECT * FROM bank_accounts WHERE workspace_id = ? AND enabled = 1 ORDER BY created_at ASC LIMIT 1`
        )
          .bind(bot.workspace_id)
          .first<BankAccountRow>();
      }

      if (!bankAccount) {
        await replyText(
          'Workspace chưa có tài khoản ngân hàng nào. Hãy thêm tài khoản ở mục <b>Ngân hàng</b> trên Web Comey trước khi dùng <code>/qr</code>.'
        );
        return c.json({ ok: true });
      }

      const baseUrl = resolvePublicBaseUrl(c.env.PUBLIC_BASE_URL, c.req.url);
      const bankMeta = getBankMetadata(bankAccount.bank_code);
      const bankLabel = bankMeta?.name ?? bankAccount.bank_code;
      const qrPngUrl = `${baseUrl}/qr?bank=${encodeURIComponent(bankAccount.bank_code)}&acc=${encodeURIComponent(bankAccount.account_number)}&amount=${amount}&des=${encodeURIComponent(note)}&format=png`;

      const caption = [
        `<b>VietQR thanh toán: ${formatVndPlain(amount)}</b>`,
        `Ngân hàng: <b>${escHtml(bankLabel)}</b>`,
        `STK: <code>${escHtml(bankAccount.account_number)}</code>`,
        `Chủ TK: <b>${escHtml(bankAccount.account_name)}</b>`,
        `Nội dung: <code>${escHtml(note)}</code>`,
      ].join('\n');

      const photoRes = await callTelegramApi(fetchFn, botToken, 'sendPhoto', {
        chat_id: chatId,
        photo: qrPngUrl,
        caption,
        parse_mode: 'HTML',
      });

      if (!photoRes.ok) {
        await replyText(`${caption}\n\nLink ảnh QR: ${escHtml(qrPngUrl)}`);
      }
      return c.json({ ok: true });
    }

    if (cmd === 'banks') {
      const bankRows = await c.env.DB.prepare(
        `SELECT * FROM bank_accounts WHERE workspace_id = ? AND enabled = 1 ORDER BY created_at ASC`
      )
        .bind(bot.workspace_id)
        .all<BankAccountRow>();

      if (bankRows.results.length === 0) {
        await replyText('Chưa có tài khoản ngân hàng nào trong Workspace.');
        return c.json({ ok: true });
      }

      const lines = [`<b>Tài khoản ngân hàng đang kết nối (${bankRows.results.length})</b>`, ''];
      for (const acc of bankRows.results) {
        const meta = getBankMetadata(acc.bank_code);
        const isDefault = bot.default_bank_account_id === acc.id ? ' (Mặc định /qr)' : '';
        lines.push(
          `- <b>${escHtml(meta?.name ?? acc.bank_code)}</b>${isDefault}: <code>${escHtml(acc.account_number)}</code> (${escHtml(acc.account_name)})`
        );
      }
      await replyText(lines.join('\n'));
      return c.json({ ok: true });
    }

    await replyText(`Không nhận diện lệnh <code>/${escHtml(cmd)}</code>.\n\n${buildCommandHelpHtml(chatId)}`);
    return c.json({ ok: true });
  });

  return { management, webhook };
}
