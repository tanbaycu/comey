import {
  decryptSecret,
  encryptSecret,
  extractCleanTransferMemo,
  getBankMetadata,
  matchesOrderCode,
  randomBase64Url,
  randomHex,
  sanitizeTransferNote,
  sha256Hex,
  timingSafeEqual,
} from '@comey/core';
import { Hono } from 'hono';
import type {
  BankAccountRow,
  PaymentSessionRow,
  TelegramBotRow,
  TelegramQrMessageRow,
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
const BOT_COMMANDS_VERSION = 2;

const BOT_MENU_COMMANDS: Array<{ command: string; description: string }> = [
  { command: 'bank', description: 'QR ngân hàng cá nhân (VCB, Cake, Sacombank, MoMo, ZaloPay)' },
  { command: 'qr', description: 'Tạo VietQR theo số tiền (VD: /qr 50k CAFE)' },
  { command: 'stats', description: 'Thu chi hôm nay & 7 ngày' },
  { command: 'recent', description: 'Giao dịch vào/ra gần nhất' },
  { command: 'check', description: 'Tra cứu mã đơn / nội dung' },
  { command: 'banks', description: 'Tài khoản kết nối tự động' },
  { command: 'id', description: 'Chat ID & Link Web Comey' },
];

interface PersonalBankQrEntry {
  key: 'vcb' | 'cake' | 'stb' | 'momo' | 'zalopay';
  label: string;
  fullTitle: string;
  holderName: string;
  accountInfo?: string;
  bankCode?: string;
  photoUrl: string;
  buttonStyle: 'primary' | 'success' | 'danger';
  aliases: readonly string[];
}

const PERSONAL_BANK_QRS: readonly PersonalBankQrEntry[] = [
  {
    key: 'vcb',
    label: 'Vietcombank',
    fullTitle: 'Vietcombank',
    holderName: 'TRAN MINH TAN',
    accountInfo: 'Alias: <code>TANBAYCU</code>  |  STK: <code>1045864832</code>',
    bankCode: 'VCB',
    photoUrl: 'https://telegraph-image-b5g.pages.dev/file/FQET2w.jpg',
    buttonStyle: 'success',
    aliases: ['vcb', 'vietcombank'],
  },
  {
    key: 'cake',
    label: 'Cake',
    fullTitle: 'Cake by VPBank',
    holderName: 'TRẦN MINH TÂN',
    accountInfo: 'STK: <code>0835117727</code>',
    bankCode: 'CAKE',
    photoUrl: 'https://telegraph-image-b5g.pages.dev/file/pf3Z4h.jpg',
    buttonStyle: 'success',
    aliases: ['cake', 'vpbank'],
  },
  {
    key: 'stb',
    label: 'Sacombank',
    fullTitle: 'Sacombank',
    holderName: 'TRẦN MINH TÂN',
    accountInfo: 'STK: <code>060350843976</code>',
    bankCode: 'SACOMBANK',
    photoUrl: 'https://telegraph-image-b5g.pages.dev/file/j5oiyE.jpg',
    buttonStyle: 'primary',
    aliases: ['stb', 'sacombank', 'sacom'],
  },
  {
    key: 'momo',
    label: 'MoMo',
    fullTitle: 'MoMo VietQR',
    holderName: 'TRAN MINH TAN',
    accountInfo: 'TK: <code>*******508</code>',
    photoUrl: 'https://telegraph-image-b5g.pages.dev/file/QFkwYO.jpg',
    buttonStyle: 'danger',
    aliases: ['momo', 'mm'],
  },
  {
    key: 'zalopay',
    label: 'ZaloPay',
    fullTitle: 'ZaloPay Đa Năng',
    holderName: 'TRAN MINH TAN',
    photoUrl: 'https://telegraph-image-b5g.pages.dev/file/EsEDBT.jpg',
    buttonStyle: 'primary',
    aliases: ['zalopay', 'zalo', 'zp'],
  },
];

function findPersonalBankQr(query: string): PersonalBankQrEntry | undefined {
  const norm = query.trim().toLowerCase().replace(/\s+/g, '');
  if (!norm) return undefined;
  return PERSONAL_BANK_QRS.find(
    (entry) => entry.key === norm || entry.aliases.includes(norm)
  );
}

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

interface TgInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
  style?: 'primary' | 'success' | 'danger';
}

interface TgReplyMarkup {
  inline_keyboard: TgInlineButton[][];
}

interface TgView {
  text: string;
  reply_markup: TgReplyMarkup;
}

function buildAdminIdView(chatId: string, baseUrl: string): TgView {
  const hostLabel = baseUrl.replace(/^https?:\/\//i, '');
  const keyboard: TgInlineButton[][] = [];
  if (baseUrl.startsWith('https://')) {
    keyboard.push([{ text: '↗ Mở Web Comey', url: baseUrl, style: 'primary' }]);
  }
  keyboard.push([
    { text: '🏦 QR Ngân hàng', callback_data: 'cmd:bank', style: 'success' },
    { text: '📊 Thống kê', callback_data: 'cmd:stats', style: 'primary' },
  ]);

  return {
    text: [
      `ID: <code>${escHtml(chatId)}</code>`,
      `Web: <a href="${escHtml(baseUrl)}">${escHtml(hostLabel)}</a>`,
    ].join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

function buildCommandHelpView(chatId: string, baseUrl: string): TgView {
  const hostLabel = baseUrl.replace(/^https?:\/\//i, '');
  const keyboard: TgInlineButton[][] = [
    [
      { text: '🏦 QR Ngân hàng', callback_data: 'cmd:bank', style: 'success' },
      { text: '+ VietQR theo tiền', callback_data: 'cmd:qrpad', style: 'success' },
    ],
    [
      { text: '📊 Thống kê', callback_data: 'cmd:stats', style: 'primary' },
      { text: '⚡ Gần đây', callback_data: 'cmd:recent', style: 'primary' },
    ],
  ];
  if (baseUrl.startsWith('https://')) {
    keyboard.push([{ text: '↗ Mở Web Comey', url: baseUrl, style: 'primary' }]);
  }

  return {
    text: [
      `<b>Comey Admin</b> — ID <code>${escHtml(chatId)}</code>`,
      `Web: <a href="${escHtml(baseUrl)}">${escHtml(hostLabel)}</a>`,
    ].join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

function buildPersonalBankPickerView(): TgView {
  return {
    text: '<b>Chọn QR nhận tiền</b> — TRẦN MINH TÂN',
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Vietcombank', callback_data: 'myqr:vcb', style: 'success' },
          { text: 'Cake', callback_data: 'myqr:cake', style: 'success' },
        ],
        [
          { text: 'Sacombank', callback_data: 'myqr:stb', style: 'primary' },
          { text: 'MoMo', callback_data: 'myqr:momo', style: 'danger' },
          { text: 'ZaloPay', callback_data: 'myqr:zalopay', style: 'primary' },
        ],
        [
          { text: '+ VietQR theo tiền', callback_data: 'cmd:qrpad', style: 'primary' },
          { text: '✕ Đóng', callback_data: 'delmsg', style: 'danger' },
        ],
      ],
    },
  };
}

function buildPersonalQrCaptionAndMarkup(item: PersonalBankQrEntry): {
  caption: string;
  reply_markup: TgReplyMarkup;
} {
  const captionLines = [`<b>${escHtml(item.fullTitle)}</b> — ${escHtml(item.holderName)}`];
  if (item.accountInfo) {
    captionLines.push(item.accountInfo);
  }

  const mkBtn = (entry: PersonalBankQrEntry): TgInlineButton => {
    const active = entry.key === item.key;
    return {
      text: `${active ? '✓ ' : ''}${entry.label}`,
      callback_data: `myqr:${entry.key}`,
      ...(active ? { style: 'success' as const } : {}),
    };
  };

  return {
    caption: captionLines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [mkBtn(PERSONAL_BANK_QRS[0]!), mkBtn(PERSONAL_BANK_QRS[1]!)],
        [mkBtn(PERSONAL_BANK_QRS[2]!), mkBtn(PERSONAL_BANK_QRS[3]!), mkBtn(PERSONAL_BANK_QRS[4]!)],
        [{ text: '✕ Xóa QR', callback_data: 'delqr', style: 'danger' }],
      ],
    },
  };
}

function buildQrPadView(): TgView {
  return {
    text: [
      '<b>Tạo nhanh VietQR</b>',
      'Chọn mức tiền 1 chạm bên dưới hoặc gõ <code>/qr 50k NỘI_DUNG</code>',
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '20.000 đ', callback_data: 'qramt:20000', style: 'success' },
          { text: '50.000 đ', callback_data: 'qramt:50000', style: 'success' },
          { text: '100.000 đ', callback_data: 'qramt:100000', style: 'success' },
        ],
        [
          { text: '200.000 đ', callback_data: 'qramt:200000', style: 'primary' },
          { text: '500.000 đ', callback_data: 'qramt:500000', style: 'primary' },
          { text: '1.000.000 đ', callback_data: 'qramt:1000000', style: 'primary' },
        ],
        [{ text: '✕ Đóng', callback_data: 'delmsg', style: 'danger' }],
      ],
    },
  };
}

function formatSignedVnd(amount: number): string {
  if (amount > 0) return `+${formatVndPlain(amount)}`;
  return formatVndPlain(amount);
}

async function buildStatsView(
  db: D1Database,
  workspaceId: string,
  nowMs: number
): Promise<TgView> {
  const todayIso = getVnDayStartUtcIso(nowMs);
  const weekIso = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  const [todayIn, todayOut, weekIn, weekOut, pendingSess, pendingQr] = await Promise.all([
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
         FROM transactions
         WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
      )
      .bind(workspaceId, todayIso)
      .first<{ total: number; cnt: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
         FROM transactions
         WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
      )
      .bind(workspaceId, todayIso)
      .first<{ total: number; cnt: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM transactions
         WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
      )
      .bind(workspaceId, weekIso)
      .first<{ total: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM transactions
         WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
      )
      .bind(workspaceId, weekIso)
      .first<{ total: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM payment_sessions
         WHERE workspace_id = ? AND status IN ('pending', 'underpaid')`
      )
      .bind(workspaceId)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM telegram_qr_messages
         WHERE workspace_id = ? AND status = 'pending' AND expires_at > ?`
      )
      .bind(workspaceId, nowIso)
      .first<{ cnt: number }>()
      .catch(() => ({ cnt: 0 })),
  ]);

  const tIn = Number(todayIn?.total ?? 0);
  const tInCnt = Number(todayIn?.cnt ?? 0);
  const tOut = Number(todayOut?.total ?? 0);
  const tOutCnt = Number(todayOut?.cnt ?? 0);
  const net = tIn - tOut;
  const wIn = Number(weekIn?.total ?? 0);
  const wOut = Number(weekOut?.total ?? 0);
  const totalPendingQr = Number(pendingSess?.cnt ?? 0) + Number(pendingQr?.cnt ?? 0);

  const lines = [
    '<b>Thu / Chi hôm nay</b>',
    `🟢 +${formatVndPlain(tIn)} (${tInCnt})   🔴 -${formatVndPlain(tOut)} (${tOutCnt})`,
    `Ròng: <b>${formatSignedVnd(net)}</b>`,
    '',
    '<b>7 ngày qua</b>',
    `🟢 +${formatVndPlain(wIn)}   🔴 -${formatVndPlain(wOut)}`,
    `QR đang chờ: <b>${totalPendingQr}</b>`,
  ];

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '↻ Làm mới', callback_data: 'cmd:stats', style: 'primary' },
          { text: '⚡ Biến động', callback_data: 'cmd:recent' },
        ],
        [{ text: '+ Tạo VietQR nhanh', callback_data: 'cmd:qrpad', style: 'success' }],
      ],
    },
  };
}

async function buildRecentView(
  db: D1Database,
  workspaceId: string,
  filter: 'all' | 'in' | 'out' = 'all'
): Promise<TgView> {
  const dirClause = filter === 'in' || filter === 'out' ? ` AND direction = ?` : '';
  const stmt = db.prepare(
    `SELECT * FROM transactions
     WHERE workspace_id = ?${dirClause}
     ORDER BY created_at DESC
     LIMIT 6`
  );
  const txRows =
    filter === 'in' || filter === 'out'
      ? await stmt.bind(workspaceId, filter).all<TransactionRow>()
      : await stmt.bind(workspaceId).all<TransactionRow>();

  const reply_markup: TgReplyMarkup = {
    inline_keyboard: [
      [
        {
          text: 'Tất cả',
          callback_data: 'cmd:recent',
          ...(filter === 'all' ? { style: 'primary' as const } : {}),
        },
        {
          text: 'Tiền vào',
          callback_data: 'cmd:recent:in',
          ...(filter === 'in' ? { style: 'success' as const } : {}),
        },
        {
          text: 'Tiền ra',
          callback_data: 'cmd:recent:out',
          ...(filter === 'out' ? { style: 'danger' as const } : {}),
        },
      ],
      [
        { text: '📊 Thống kê', callback_data: 'cmd:stats', style: 'primary' },
        { text: '+ Tạo QR', callback_data: 'cmd:qrpad', style: 'success' },
      ],
    ],
  };

  if (txRows.results.length === 0) {
    const emptyLabel =
      filter === 'in'
        ? 'Chưa có biến động tiền vào.'
        : filter === 'out'
          ? 'Chưa có biến động tiền ra.'
          : 'Chưa có biến động nào.';
    return {
      text: emptyLabel,
      reply_markup,
    };
  }

  const heading =
    filter === 'in'
      ? '<b>6 giao dịch tiền vào gần nhất</b>'
      : filter === 'out'
        ? '<b>6 giao dịch tiền ra gần nhất</b>'
        : '<b>6 biến động gần nhất</b>';

  const lines = [heading, ''];
  for (const tx of txRows.results) {
    const isOut = tx.direction === 'out';
    const icon = isOut ? '🔴' : '🟢';
    const sign = isOut ? '-' : '+';
    const tag = tx.is_test === 1 ? ' <code>[TEST]</code>' : '';
    const memo = extractCleanTransferMemo(tx.content).slice(0, 64);
    const timeStr = formatVnTime(tx.occurred_at || tx.created_at);
    lines.push(
      `${icon} <b>${sign}${formatVndPlain(tx.amount)}</b>  ${escHtml(tx.bank_code)}${tag} — ${timeStr}`
    );
    if (memo) {
      lines.push(`<code>${escHtml(memo)}</code>`);
    }
  }

  return {
    text: lines.join('\n').trim(),
    reply_markup,
  };
}

async function buildCheckView(
  db: D1Database,
  workspaceId: string,
  rawKeyword: string
): Promise<TgView> {
  const keyword = rawKeyword.trim().slice(0, 64);
  const upperKeyword = keyword.toUpperCase();
  const likePattern = `%${escapeLike(upperKeyword)}%`;

  const [sessionRow, txRows] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM payment_sessions
         WHERE workspace_id = ? AND (UPPER(order_code) = ? OR short_id = ?)
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .bind(workspaceId, upperKeyword, keyword)
      .first<PaymentSessionRow>(),
    db
      .prepare(
        `SELECT * FROM transactions
         WHERE workspace_id = ?
           AND (UPPER(matched_order_code) = ? OR bank_tx_id = ? OR UPPER(content) LIKE ? ESCAPE '\\')
         ORDER BY created_at DESC
         LIMIT 5`
      )
      .bind(workspaceId, upperKeyword, keyword, likePattern)
      .all<TransactionRow>(),
  ]);

  const safeCbCode = keyword.slice(0, 48);
  const reply_markup: TgReplyMarkup = {
    inline_keyboard: [
      [
        { text: '↻ Tra lại', callback_data: `chk:${safeCbCode}`, style: 'primary' },
        { text: '⚡ Gần đây', callback_data: 'cmd:recent' },
      ],
    ],
  };

  if (!sessionRow && txRows.results.length === 0) {
    return {
      text: `Không tìm thấy <code>${escHtml(keyword)}</code>.`,
      reply_markup,
    };
  }

  const lines = [`<b>Tra cứu:</b> <code>${escHtml(keyword)}</code>`];
  if (sessionRow) {
    lines.push(
      `QR <code>${escHtml(sessionRow.order_code)}</code>: <b>${escHtml(sessionRow.status.toUpperCase())}</b> (${formatVndPlain(sessionRow.received_amount)} / ${formatVndPlain(sessionRow.expected_amount)})`
    );
  }
  if (txRows.results.length > 0) {
    lines.push('');
    for (const tx of txRows.results) {
      const isOut = tx.direction === 'out';
      const icon = isOut ? '🔴' : '🟢';
      const sign = isOut ? '-' : '+';
      const tag = tx.is_test === 1 ? ' <code>[TEST]</code>' : '';
      const memo = extractCleanTransferMemo(tx.content).slice(0, 56);
      lines.push(
        `${icon} <b>${sign}${formatVndPlain(tx.amount)}</b>  ${escHtml(tx.bank_code)}${tag} — ${formatVnTime(tx.occurred_at || tx.created_at)}`
      );
      if (memo) {
        lines.push(`<code>${escHtml(memo)}</code>`);
      }
    }
  }

  return {
    text: lines.join('\n').trim(),
    reply_markup,
  };
}

async function buildCheckQuickPadView(
  db: D1Database,
  workspaceId: string,
  nowMs: number
): Promise<TgView> {
  const nowIso = new Date(nowMs).toISOString();
  const [pendingQrs, recentTxs] = await Promise.all([
    db
      .prepare(
        `SELECT transfer_note, expected_amount FROM telegram_qr_messages
         WHERE workspace_id = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at DESC
         LIMIT 2`
      )
      .bind(workspaceId, nowIso)
      .all<{ transfer_note: string; expected_amount: number }>()
      .catch(() => ({ results: [] as Array<{ transfer_note: string; expected_amount: number }> })),
    db
      .prepare(
        `SELECT bank_tx_id, matched_order_code, content, amount, direction FROM transactions
         WHERE workspace_id = ?
         ORDER BY created_at DESC
         LIMIT 3`
      )
      .bind(workspaceId)
      .all<{
        bank_tx_id: string;
        matched_order_code: string | null;
        content: string;
        amount: number;
        direction: 'in' | 'out';
      }>(),
  ]);

  const rows: TgInlineButton[][] = [];
  const seen = new Set<string>();

  for (const qr of pendingQrs.results) {
    const code = qr.transfer_note.slice(0, 32);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    rows.push([
      {
        text: `⏳ ${code} (${formatVndPlain(qr.expected_amount)})`,
        callback_data: `chk:${code}`,
        style: 'primary',
      },
    ]);
  }

  for (const tx of recentTxs.results) {
    const labelCode = tx.matched_order_code || extractCleanTransferMemo(tx.content).slice(0, 20) || tx.bank_tx_id;
    const lookupKey = (tx.matched_order_code || tx.bank_tx_id).slice(0, 48);
    if (!lookupKey || seen.has(lookupKey)) continue;
    seen.add(lookupKey);
    const sign = tx.direction === 'out' ? '-' : '+';
    rows.push([
      {
        text: `${labelCode} (${sign}${formatVndPlain(tx.amount)})`,
        callback_data: `chk:${lookupKey}`,
        style: tx.direction === 'out' ? 'danger' : 'success',
      },
    ]);
    if (rows.length >= 4) break;
  }

  rows.push([
    { text: '⚡ Gần đây', callback_data: 'cmd:recent', style: 'primary' },
    { text: '✕ Đóng', callback_data: 'delmsg', style: 'danger' },
  ]);

  return {
    text: [
      '<b>Tra cứu giao dịch</b>',
      'Chọn nhanh mục bên dưới hoặc gõ <code>/check MÃ_ĐƠN</code>',
    ].join('\n'),
    reply_markup: { inline_keyboard: rows },
  };
}

async function buildBanksView(db: D1Database, bot: TelegramBotRow): Promise<TgView> {
  const bankRows = await db
    .prepare(
      `SELECT * FROM bank_accounts WHERE workspace_id = ? AND enabled = 1 ORDER BY created_at ASC`
    )
    .bind(bot.workspace_id)
    .all<BankAccountRow>();

  if (bankRows.results.length === 0) {
    return {
      text: 'Chưa có tài khoản ngân hàng nào.',
      reply_markup: {
        inline_keyboard: [[{ text: '📊 Thống kê', callback_data: 'cmd:stats', style: 'primary' }]],
      },
    };
  }

  const lines = [`<b>Tài khoản (${bankRows.results.length})</b>`, ''];
  const switchButtons: TgInlineButton[] = [];

  for (const acc of bankRows.results) {
    const meta = getBankMetadata(acc.bank_code);
    const shortName = meta?.shortName ?? acc.bank_code;
    const isDefault =
      bot.default_bank_account_id === acc.id ||
      (!bot.default_bank_account_id && bankRows.results[0]?.id === acc.id);
    const star = isDefault ? ' ★' : '';
    lines.push(
      `<b>${escHtml(shortName)}</b> <code>${escHtml(acc.account_number)}</code> — ${escHtml(acc.account_name)}${star}`
    );
    if (bankRows.results.length > 1) {
      switchButtons.push({
        text: `${isDefault ? '✓ ' : ''}${shortName} *${acc.account_number.slice(-4)}`,
        callback_data: `setbank:${acc.id}`,
        ...(isDefault ? { style: 'success' as const } : {}),
      });
    }
  }

  const keyboard: TgInlineButton[][] = [];
  for (let i = 0; i < switchButtons.length; i += 2) {
    keyboard.push(switchButtons.slice(i, i + 2));
  }
  keyboard.push([
    { text: '+ Tạo VietQR', callback_data: 'cmd:qrpad', style: 'success' },
    { text: '📊 Thống kê', callback_data: 'cmd:stats', style: 'primary' },
  ]);

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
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
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false,
      });
      webhookSynced = whRes.ok;
      if (whRes.ok) {
        await callTelegramApi(fetchFn, botToken, 'setMyCommands', {
          commands: BOT_MENU_COMMANDS,
        });
      } else {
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
        default_bank_account_id, notify_incoming, enabled, commands_synced, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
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
        webhookSynced ? BOT_COMMANDS_VERSION : 0,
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
        allowed_updates: ['message', 'callback_query'],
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

      await callTelegramApi(fetchFn, botToken, 'setMyCommands', {
        commands: BOT_MENU_COMMANDS,
      });

      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE telegram_bots
         SET webhook_token_hash = ?, secret_header_enc = ?, commands_synced = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      )
        .bind(webhookTokenHash, secretHeaderEnc, BOT_COMMANDS_VERSION, nowIso, id, workspaceId)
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
        `<b>${escHtml(existing.name)}</b> đã kết nối`,
        `ID: <code>${escHtml(targetChatId)}</code>`,
        'Dùng <code>/qr 50k ND</code>, <code>/stats</code>, <code>/recent</code>, <code>/check</code>.',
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
      callback_query?: {
        id?: string;
        data?: string;
        message?: {
          message_id?: number;
          chat?: { id?: number | string };
          photo?: Array<Record<string, unknown>>;
        };
      };
    } | null;

    const botToken = await decryptSecret(bot.bot_token_enc, c.env.MASTER_ENCRYPTION_KEY);
    const allowedIds = parseStoredChatIds(bot.allowed_chat_ids);
    const baseUrl = resolvePublicBaseUrl(c.env.PUBLIC_BASE_URL, c.req.url);

    // Seamless zero-touch upgrade whenever BOT_COMMANDS_VERSION bumps (adds /bank, callback_query, etc.)
    if ((bot.commands_synced ?? 0) < BOT_COMMANDS_VERSION) {
      if (baseUrl.startsWith('https://')) {
        await Promise.all([
          callTelegramApi(fetchFn, botToken, 'setWebhook', {
            url: `${baseUrl}/telegram/webhook/${webhookToken}`,
            secret_token: expectedSecret,
            allowed_updates: ['message', 'callback_query'],
            drop_pending_updates: false,
          }),
          callTelegramApi(fetchFn, botToken, 'setMyCommands', {
            commands: BOT_MENU_COMMANDS,
          }),
        ]);
        await c.env.DB.prepare(`UPDATE telegram_bots SET commands_synced = ? WHERE id = ?`)
          .bind(BOT_COMMANDS_VERSION, bot.id)
          .run()
          .catch(() => {});
      }
    }

    const trackStaticBankQr = async (
      targetChatId: string,
      messageId: number,
      bankCode?: string
    ) => {
      await c.env.DB.prepare(
        `UPDATE telegram_qr_messages
         SET status = 'deleted'
         WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND status = 'pending'`
      )
        .bind(bot.id, targetChatId, messageId)
        .run()
        .catch(() => {});

      if (!bankCode) return;
      const connectedAcc = await c.env.DB.prepare(
        `SELECT id FROM bank_accounts
         WHERE workspace_id = ? AND UPPER(bank_code) = ? AND enabled = 1
         ORDER BY created_at ASC
         LIMIT 1`
      )
        .bind(bot.workspace_id, bankCode.toUpperCase())
        .first<{ id: string }>()
        .catch(() => null);
      if (!connectedAcc) return;

      const qrId = `tgqr_${randomHex(10)}`;
      const createdIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + 30 * 60 * 1000).toISOString();
      await c.env.DB.prepare(
        `INSERT INTO telegram_qr_messages (
          id, workspace_id, bot_id, bank_account_id, chat_id, message_id,
          expected_amount, transfer_note, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, '', 'pending', ?, ?)`
      )
        .bind(
          qrId,
          bot.workspace_id,
          bot.id,
          connectedAcc.id,
          targetChatId,
          messageId,
          expiresIso,
          createdIso
        )
        .run()
        .catch(() => {});
    };

    const sendPersonalBankQrPhoto = async (
      targetChatId: string,
      item: PersonalBankQrEntry
    ): Promise<void> => {
      const { caption, reply_markup } = buildPersonalQrCaptionAndMarkup(item);
      const photoRes = await callTelegramApi<{ message_id?: number }>(
        fetchFn,
        botToken,
        'sendPhoto',
        {
          chat_id: targetChatId,
          photo: item.photoUrl,
          caption,
          parse_mode: 'HTML',
          reply_markup,
        }
      );
      if (photoRes.ok && typeof photoRes.result?.message_id === 'number') {
        await trackStaticBankQr(targetChatId, photoRes.result.message_id, item.bankCode);
      } else if (!photoRes.ok) {
        await callTelegramApi(fetchFn, botToken, 'sendMessage', {
          chat_id: targetChatId,
          parse_mode: 'HTML',
          text: `${caption}\n${escHtml(item.photoUrl)}`,
          reply_markup,
        });
      }
    };

    const sendVietQrToChat = async (
      targetChatId: string,
      amount: number,
      rawNote: string
    ): Promise<boolean> => {
      const cleanNote =
        sanitizeTransferNote(rawNote, 48).toUpperCase() || `QR${nowMs.toString().slice(-5)}`;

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
        await callTelegramApi(fetchFn, botToken, 'sendMessage', {
          chat_id: targetChatId,
          parse_mode: 'HTML',
          text: 'Chưa có tài khoản ngân hàng nào. Thêm ở mục <b>Ngân hàng</b> trên Web Comey.',
        });
        return false;
      }

      const baseUrl = resolvePublicBaseUrl(c.env.PUBLIC_BASE_URL, c.req.url);
      const bankMeta = getBankMetadata(bankAccount.bank_code);
      const bankLabel = bankMeta?.shortName ?? bankAccount.bank_code;
      const qrPngUrl = `${baseUrl}/qr?bank=${encodeURIComponent(bankAccount.bank_code)}&acc=${encodeURIComponent(bankAccount.account_number)}&amount=${amount}&des=${encodeURIComponent(cleanNote)}&format=png`;

      const caption = [
        `<b>${formatVndPlain(amount)}</b> — ${escHtml(bankLabel)} <code>${escHtml(bankAccount.account_number)}</code>`,
        `<code>${escHtml(cleanNote)}</code> — ${escHtml(bankAccount.account_name)}`,
      ].join('\n');

      const qrMarkup: TgReplyMarkup = {
        inline_keyboard: [
          [
            { text: '↻ Kiểm tra', callback_data: 'chkqr', style: 'primary' },
            { text: '✕ Xóa QR', callback_data: 'delqr', style: 'danger' },
          ],
        ],
      };

      const photoRes = await callTelegramApi<{ message_id?: number }>(
        fetchFn,
        botToken,
        'sendPhoto',
        {
          chat_id: targetChatId,
          photo: qrPngUrl,
          caption,
          parse_mode: 'HTML',
          reply_markup: qrMarkup,
        }
      );

      if (photoRes.ok && typeof photoRes.result?.message_id === 'number') {
        const qrId = `tgqr_${randomHex(10)}`;
        const createdIso = new Date(nowMs).toISOString();
        const expiresIso = new Date(nowMs + 24 * 3600 * 1000).toISOString();
        await c.env.DB.prepare(
          `INSERT INTO telegram_qr_messages (
            id, workspace_id, bot_id, bank_account_id, chat_id, message_id,
            expected_amount, transfer_note, status, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
          .bind(
            qrId,
            bot.workspace_id,
            bot.id,
            bankAccount.id,
            targetChatId,
            photoRes.result.message_id,
            amount,
            cleanNote,
            expiresIso,
            createdIso
          )
          .run()
          .catch(() => {});
        return true;
      }

      if (!photoRes.ok) {
        await callTelegramApi(fetchFn, botToken, 'sendMessage', {
          chat_id: targetChatId,
          parse_mode: 'HTML',
          text: `${caption}\n${escHtml(qrPngUrl)}`,
        });
      }
      return false;
    };

    // Handle inline button taps (colored buttons: delqr, chkqr, qramt, cmd:*, chk:*, setbank:*, delmsg)
    const cb = update?.callback_query;
    if (cb?.id) {
      const cbChatId = cb.message?.chat?.id !== undefined ? String(cb.message.chat.id) : null;
      const cbMessageId = cb.message?.message_id;
      const cbData = String(cb.data || '');
      const cbAllowed = cbChatId !== null && allowedIds.length > 0 && allowedIds.includes(cbChatId);

      if (!cbAllowed || !cbChatId) {
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Chưa cấp quyền',
        });
        return c.json({ ok: true });
      }

      if (cbData === 'delqr' && typeof cbMessageId === 'number') {
        await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
          chat_id: cbChatId,
          message_id: cbMessageId,
        });
        await c.env.DB.prepare(
          `UPDATE telegram_qr_messages
           SET status = 'deleted'
           WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND status = 'pending'`
        )
          .bind(bot.id, cbChatId, cbMessageId)
          .run()
          .catch(() => {});
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Đã xóa mã QR',
        });
        return c.json({ ok: true });
      }

      if (cbData === 'delmsg' && typeof cbMessageId === 'number') {
        await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
          chat_id: cbChatId,
          message_id: cbMessageId,
        });
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
        });
        return c.json({ ok: true });
      }

      if (cbData === 'chkqr' && typeof cbMessageId === 'number') {
        const qrRow = await c.env.DB.prepare(
          `SELECT * FROM telegram_qr_messages
           WHERE bot_id = ? AND chat_id = ? AND message_id = ?
           LIMIT 1`
        )
          .bind(bot.id, cbChatId, cbMessageId)
          .first<TelegramQrMessageRow>()
          .catch(() => null);

        let isPaid = qrRow?.status === 'paid';
        if (qrRow && !isPaid) {
          const recentIn = await c.env.DB.prepare(
            `SELECT id, amount, content FROM transactions
             WHERE bank_account_id = ? AND direction = 'in' AND created_at >= ?
             ORDER BY created_at DESC
             LIMIT 20`
          )
            .bind(qrRow.bank_account_id, qrRow.created_at)
            .all<{ id: string; amount: number; content: string }>();
          const matched = recentIn.results.find(
            (t) =>
              t.amount >= qrRow.expected_amount && matchesOrderCode(t.content, qrRow.transfer_note)
          );
          if (matched) {
            isPaid = true;
            await c.env.DB.prepare(
              `UPDATE telegram_qr_messages SET status = 'paid', matched_tx_id = ?, paid_at = ? WHERE id = ?`
            )
              .bind(matched.id, new Date(nowMs).toISOString(), qrRow.id)
              .run()
              .catch(() => {});
          }
        }

        if (isPaid) {
          await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
            chat_id: cbChatId,
            message_id: cbMessageId,
          });
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: '✓ Đã nhận đủ tiền, đã ẩn mã QR!',
          });
        } else {
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: 'Đang chờ tiền về...',
          });
        }
        return c.json({ ok: true });
      }

      if (cbData.startsWith('qramt:')) {
        const parsedAmt = parseTelegramAmountToken(cbData.slice(6));
        if (parsedAmt) {
          if (typeof cbMessageId === 'number') {
            await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
              chat_id: cbChatId,
              message_id: cbMessageId,
            });
          }
          await sendVietQrToChat(cbChatId, parsedAmt, '');
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `Đã tạo QR ${formatVndPlain(parsedAmt)}`,
          });
          return c.json({ ok: true });
        }
      }

      if (cbData === 'cmd:bank' && typeof cbMessageId === 'number') {
        const view = buildPersonalBankPickerView();
        const isPhotoMsg = Array.isArray(cb.message?.photo) && cb.message.photo.length > 0;
        if (isPhotoMsg) {
          await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
            chat_id: cbChatId,
            message_id: cbMessageId,
          });
          await callTelegramApi(fetchFn, botToken, 'sendMessage', {
            chat_id: cbChatId,
            parse_mode: 'HTML',
            text: view.text,
            reply_markup: view.reply_markup,
          });
        } else {
          await callTelegramApi(fetchFn, botToken, 'editMessageText', {
            chat_id: cbChatId,
            message_id: cbMessageId,
            parse_mode: 'HTML',
            text: view.text,
            reply_markup: view.reply_markup,
          });
        }
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
        });
        return c.json({ ok: true });
      }

      if (cbData.startsWith('myqr:')) {
        const key = cbData.slice(5).trim();
        const item = findPersonalBankQr(key);
        if (item) {
          const isPhotoMsg = Array.isArray(cb.message?.photo) && cb.message.photo.length > 0;
          if (isPhotoMsg && typeof cbMessageId === 'number') {
            const { caption, reply_markup } = buildPersonalQrCaptionAndMarkup(item);
            const editRes = await callTelegramApi(fetchFn, botToken, 'editMessageMedia', {
              chat_id: cbChatId,
              message_id: cbMessageId,
              media: {
                type: 'photo',
                media: item.photoUrl,
                caption,
                parse_mode: 'HTML',
              },
              reply_markup,
            });
            if (editRes.ok) {
              await trackStaticBankQr(cbChatId, cbMessageId, item.bankCode);
            } else {
              await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
                chat_id: cbChatId,
                message_id: cbMessageId,
              });
              await sendPersonalBankQrPhoto(cbChatId, item);
            }
          } else {
            if (typeof cbMessageId === 'number') {
              await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
                chat_id: cbChatId,
                message_id: cbMessageId,
              });
            }
            await sendPersonalBankQrPhoto(cbChatId, item);
          }
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: item.fullTitle,
          });
          return c.json({ ok: true });
        }
      }

      if (cbData === 'cmd:qrpad' && typeof cbMessageId === 'number') {
        const view = buildQrPadView();
        await callTelegramApi(fetchFn, botToken, 'editMessageText', {
          chat_id: cbChatId,
          message_id: cbMessageId,
          parse_mode: 'HTML',
          text: view.text,
          reply_markup: view.reply_markup,
        });
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
        });
        return c.json({ ok: true });
      }

      if (
        (cbData === 'cmd:stats' ||
          cbData === 'cmd:recent' ||
          cbData === 'cmd:recent:in' ||
          cbData === 'cmd:recent:out' ||
          cbData === 'cmd:banks') &&
        typeof cbMessageId === 'number'
      ) {
        const view =
          cbData === 'cmd:stats'
            ? await buildStatsView(c.env.DB, bot.workspace_id, nowMs)
            : cbData === 'cmd:banks'
              ? await buildBanksView(c.env.DB, bot)
              : await buildRecentView(
                  c.env.DB,
                  bot.workspace_id,
                  cbData === 'cmd:recent:in' ? 'in' : cbData === 'cmd:recent:out' ? 'out' : 'all'
                );
        await callTelegramApi(fetchFn, botToken, 'editMessageText', {
          chat_id: cbChatId,
          message_id: cbMessageId,
          parse_mode: 'HTML',
          text: view.text,
          reply_markup: view.reply_markup,
        });
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Đã cập nhật',
        });
        return c.json({ ok: true });
      }

      if (cbData.startsWith('chk:') && typeof cbMessageId === 'number') {
        const kw = cbData.slice(4).trim();
        if (kw) {
          const view = await buildCheckView(c.env.DB, bot.workspace_id, kw);
          await callTelegramApi(fetchFn, botToken, 'editMessageText', {
            chat_id: cbChatId,
            message_id: cbMessageId,
            parse_mode: 'HTML',
            text: view.text,
            reply_markup: view.reply_markup,
          });
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: 'Đã tra cứu',
          });
          return c.json({ ok: true });
        }
      }

      if (cbData.startsWith('setbank:') && typeof cbMessageId === 'number') {
        const targetAccId = cbData.slice(8).trim();
        const bankRow = await c.env.DB.prepare(
          `SELECT id FROM bank_accounts WHERE id = ? AND workspace_id = ? AND enabled = 1`
        )
          .bind(targetAccId, bot.workspace_id)
          .first<{ id: string }>();
        if (bankRow) {
          const nowIso = new Date(nowMs).toISOString();
          await c.env.DB.prepare(
            `UPDATE telegram_bots SET default_bank_account_id = ?, updated_at = ? WHERE id = ?`
          )
            .bind(bankRow.id, nowIso, bot.id)
            .run();
          const updatedBot: TelegramBotRow = { ...bot, default_bank_account_id: bankRow.id };
          const view = await buildBanksView(c.env.DB, updatedBot);
          await callTelegramApi(fetchFn, botToken, 'editMessageText', {
            chat_id: cbChatId,
            message_id: cbMessageId,
            parse_mode: 'HTML',
            text: view.text,
            reply_markup: view.reply_markup,
          });
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: 'Đã đổi tài khoản mặc định cho /qr',
          });
          return c.json({ ok: true });
        }
      }

      await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
        callback_query_id: cb.id,
      });
      return c.json({ ok: true });
    }

    const msg = update?.message;
    const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : null;
    const rawText = typeof msg?.text === 'string' ? msg.text.trim() : '';

    if (!chatId || !rawText.startsWith('/')) {
      return c.json({ ok: true });
    }

    const firstToken = rawText.split(/\s+/)[0] ?? '';
    const cmd = firstToken.slice(1).split('@')[0]?.toLowerCase() ?? '';
    const argsText = rawText.slice(firstToken.length).trim();

    const isWhitelisted = allowedIds.length > 0 && allowedIds.includes(chatId);

    const replyText = async (html: string, replyMarkup?: TgReplyMarkup) => {
      await callTelegramApi(fetchFn, botToken, 'sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: html,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    };

    if (!isWhitelisted) {
      if (cmd === 'start' || cmd === 'help' || cmd === 'id') {
        await replyText(
          [
            `<b>Comey Bot</b> — Chat ID: <code>${escHtml(chatId)}</code>`,
            '',
            'Dán ID trên vào mục <b>Bot Telegram</b> trên Web Comey để kích hoạt.',
          ].join('\n')
        );
      } else {
        await replyText(
          `Chat ID <code>${escHtml(chatId)}</code> chưa được cấp quyền. Thêm ID này trên Web Comey.`
        );
      }
      return c.json({ ok: true });
    }

    if (cmd === 'id') {
      const view = buildAdminIdView(chatId, baseUrl);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'start' || cmd === 'help') {
      const view = buildCommandHelpView(chatId, baseUrl);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'bank') {
      if (argsText) {
        const matched = findPersonalBankQr(argsText);
        if (matched) {
          await sendPersonalBankQrPhoto(chatId, matched);
          return c.json({ ok: true });
        }
      }
      const view = buildPersonalBankPickerView();
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'stats') {
      const view = await buildStatsView(c.env.DB, bot.workspace_id, nowMs);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'recent') {
      const view = await buildRecentView(c.env.DB, bot.workspace_id, 'all');
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'check') {
      if (!argsText) {
        const pad = await buildCheckQuickPadView(c.env.DB, bot.workspace_id, nowMs);
        await replyText(pad.text, pad.reply_markup);
        return c.json({ ok: true });
      }

      const view = await buildCheckView(c.env.DB, bot.workspace_id, argsText);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'qr') {
      const parts = argsText.split(/\s+/).filter(Boolean);
      const amount = parts[0] ? parseTelegramAmountToken(parts[0]) : null;
      if (!amount) {
        const pad = buildQrPadView();
        await replyText(pad.text, pad.reply_markup);
        return c.json({ ok: true });
      }

      await sendVietQrToChat(chatId, amount, parts.slice(1).join(' '));
      return c.json({ ok: true });
    }

    if (cmd === 'banks') {
      const view = await buildBanksView(c.env.DB, bot);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    const helpView = buildCommandHelpView(chatId, baseUrl);
    await replyText(`Không có lệnh <code>/${escHtml(cmd)}</code>.\n\n${helpView.text}`, helpView.reply_markup);
    return c.json({ ok: true });
  });

  return { management, webhook };
}
