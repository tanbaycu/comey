import {
  createPaymentSession,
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
  SoundboxRow,
  TelegramBotRow,
  TelegramDebtRow,
  TelegramQrMessageRow,
  TransactionRow,
} from '../db/types.js';
import type { AppContextEnv } from '../env.js';
import { requireLiveAuth, requireScope, requireWorkspaceAuth } from '../middleware/auth.js';
import { checkLocalRateLimit, getClientIp } from '../middleware/rateLimit.js';
import { recordAuditLog } from '../services/audit.js';
import {
  buildTransactionsCsv,
  evaluateVndExpression,
  getVnClockInfo,
  renderProgressBar,
  sendTelegramDocument,
  stripCustomEmojisFromPayload,
  TG_BTN_ICON,
  TG_EMOJI,
} from '../services/telegramSuperBot.js';

const TELEGRAM_BOT_TOKEN_REGEX = /^\d{4,20}:[A-Za-z0-9_-]{16,120}$/;
const TELEGRAM_CHAT_ID_REGEX = /^-?\d{4,24}$/;
const MAX_QR_AMOUNT_VND = 500_000_000_000;
const VN_OFFSET_MS = 7 * 3600 * 1000;
const BOT_COMMANDS_VERSION = 4;

const BOT_MENU_COMMANDS: Array<{ command: string; description: string }> = [
  { command: 'start', description: 'Bảng điều khiển Comey' },
  { command: 'bank', description: 'QR cá nhân (VCB, Cake, Sacombank, MoMo, ZaloPay)' },
  { command: 'qr', description: 'Tạo VietQR theo số tiền (VD: /qr 50k CAFE)' },
  { command: 'chi', description: 'Ghi nhanh khoản chi (VD: /chi 35k bún bò)' },
  { command: 'thu', description: 'Ghi nhanh khoản thu (VD: /thu 200k bán đồ)' },
  { command: 'split', description: 'Chia hóa đơn kèm VietQR (VD: /split 450k 3 lẩu)' },
  { command: 'no', description: 'Sổ nợ cá nhân (VD: /no Nam 150k cơm)' },
  { command: 'budget', description: 'Hạn mức chi tháng (VD: /budget 5tr)' },
  { command: 'link', description: 'Tạo link thanh toán (VD: /link 150k DON1)' },
  { command: 'stats', description: 'Thống kê Thu/Chi, Tháng và Đối tác' },
  { command: 'recent', description: 'Biến động giao dịch gần nhất' },
  { command: 'export', description: 'Xuất sao kê Excel (.CSV)' },
  { command: 'check', description: 'Tra cứu mã đơn / nội dung chuyển khoản' },
  { command: 'calc', description: 'Tính tiền nhanh (VD: /calc 125k * 3 + 40k)' },
  { command: 'sys', description: 'Trạng thái hệ thống và bật/tắt thông báo' },
  { command: 'id', description: 'Chat ID và liên kết Web Comey' },
];

interface PersonalBankQrEntry {
  key: 'vcb' | 'cake' | 'stb' | 'momo' | 'zalopay';
  label: string;
  fullTitle: string;
  holderName: string;
  accountInfo?: string;
  bankCode?: string;
  photoUrl: string;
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
    aliases: ['stb', 'sacombank', 'sacom'],
  },
  {
    key: 'momo',
    label: 'MoMo',
    fullTitle: 'MoMo VietQR',
    holderName: 'TRAN MINH TAN',
    accountInfo: 'TK: <code>*******508</code>',
    photoUrl: 'https://telegraph-image-b5g.pages.dev/file/QFkwYO.jpg',
    aliases: ['momo', 'mm'],
  },
  {
    key: 'zalopay',
    label: 'ZaloPay',
    fullTitle: 'ZaloPay Đa Năng',
    holderName: 'TRAN MINH TAN',
    photoUrl: 'https://telegraph-image-b5g.pages.dev/file/EsEDBT.jpg',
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
  const sendOnce = async (bodyPayload?: Record<string, unknown>) => {
    const url = `https://api.telegram.org/bot${botToken}/${method}`;
    const init: RequestInit = bodyPayload
      ? {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Comey-Telegram-Bot/1.0',
          },
          body: JSON.stringify(bodyPayload),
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
  };

  try {
    const first = await sendOnce(payload);
    if (!first.ok && first.status === 400 && payload) {
      const serialized = JSON.stringify(payload);
      const hasBtnIcons = serialized.includes('"icon_custom_emoji_id"');
      const hasTextEmojis = serialized.includes('<tg-emoji');
      if (hasBtnIcons || hasTextEmojis) {
        const desc = String(first.description || '').toUpperCase();
        if (hasBtnIcons && desc.includes('BUTTON_CUSTOM_EMOJI')) {
          const btnFallback = await sendOnce(
            stripCustomEmojisFromPayload(payload, { buttonsOnly: true })
          );
          if (btnFallback.ok || btnFallback.status !== 400 || !hasTextEmojis) {
            return btnFallback;
          }
        }
        return await sendOnce(stripCustomEmojisFromPayload(payload, { buttonsOnly: false }));
      }
    }
    return first;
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
  icon_custom_emoji_id?: string;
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
    keyboard.push([
      {
        text: 'Mở Web',
        url: baseUrl,
        style: 'primary',
        icon_custom_emoji_id: TG_BTN_ICON.EXTERNAL,
      },
    ]);
  }
  keyboard.push([
    {
      text: 'QR cá nhân',
      callback_data: 'cmd:bank',
      style: 'success',
      icon_custom_emoji_id: TG_BTN_ICON.CARD,
    },
    {
      text: 'Menu',
      callback_data: 'cmd:home',
      icon_custom_emoji_id: TG_BTN_ICON.HOME,
    },
  ]);

  return {
    text: [
      `${TG_EMOJI.BRAND} <b>Comey</b>`,
      `${TG_EMOJI.ID_BADGE} ID: <code>${escHtml(chatId)}</code>`,
      `${TG_EMOJI.GLOBE} Web: <a href="${escHtml(baseUrl)}">${escHtml(hostLabel)}</a>`,
    ].join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function buildSuperHomeView(
  db: D1Database,
  bot: TelegramBotRow,
  _baseUrl: string,
  nowMs: number
): Promise<TgView> {
  const vn = getVnClockInfo(nowMs);
  const [dayIn, dayOut, monthIn, monthOut, debtStats] = await Promise.all([
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM transactions
         WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
      )
      .bind(bot.workspace_id, vn.dayStartUtcIso)
      .first<{ total: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM transactions
         WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
      )
      .bind(bot.workspace_id, vn.dayStartUtcIso)
      .first<{ total: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM transactions
         WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
      )
      .bind(bot.workspace_id, vn.monthStartUtcIso)
      .first<{ total: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM transactions
         WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
      )
      .bind(bot.workspace_id, vn.monthStartUtcIso)
      .first<{ total: number }>(),
    db
      .prepare(
        `SELECT
           SUM(CASE WHEN kind = 'receivable' THEN amount ELSE 0 END) AS rec_total,
           SUM(CASE WHEN kind = 'receivable' THEN 1 ELSE 0 END) AS rec_cnt,
           SUM(CASE WHEN kind = 'payable' THEN amount ELSE 0 END) AS pay_total
         FROM telegram_debts
         WHERE workspace_id = ? AND status = 'open'`
      )
      .bind(bot.workspace_id)
      .first<{ rec_total: number | null; rec_cnt: number | null; pay_total: number | null }>()
      .catch(() => null),
  ]);

  const dIn = Number(dayIn?.total ?? 0);
  const dOut = Number(dayOut?.total ?? 0);
  const mIn = Number(monthIn?.total ?? 0);
  const mOut = Number(monthOut?.total ?? 0);
  const mNet = mIn - mOut;
  const budget = Number(bot.monthly_budget_vnd ?? 0);

  const lines = [
    `${TG_EMOJI.BRAND} <b>Comey</b>  |  ${vn.timeLabel} (${vn.dateKey})`,
    '',
    `${TG_EMOJI.INFLOW} Thu hôm nay: <b>+${formatVndPlain(dIn)}</b>`,
    `${TG_EMOJI.OUTFLOW} Chi hôm nay: <b>-${formatVndPlain(dOut)}</b>`,
  ];

  if (budget > 0) {
    const pct = Math.round((mOut / budget) * 100);
    lines.push(
      `${TG_EMOJI.TARGET} Hạn mức T${vn.month}: <code>${renderProgressBar(mOut / budget)}</code> <b>${pct}%</b> (${formatVndPlain(mOut)} / ${formatVndPlain(budget)})`
    );
  } else {
    lines.push(`${TG_EMOJI.MONEY} Ròng tháng ${vn.monthLabel}: <b>${formatSignedVnd(mNet)}</b>`);
  }

  const recCnt = Number(debtStats?.rec_cnt ?? 0);
  const recTotal = Number(debtStats?.rec_total ?? 0);
  const payTotal = Number(debtStats?.pay_total ?? 0);
  if (recCnt > 0 || payTotal > 0) {
    const debtParts: string[] = [];
    if (recCnt > 0) debtParts.push(`Chờ thu ${formatVndPlain(recTotal)} (${recCnt})`);
    if (payTotal > 0) debtParts.push(`Phải trả ${formatVndPlain(payTotal)}`);
    lines.push(`${TG_EMOJI.NOTE} Sổ nợ: ${debtParts.join('  |  ')}`);
  }

  const keyboard: TgInlineButton[][] = [
    [
      {
        text: 'QR cá nhân',
        callback_data: 'cmd:bank',
        style: 'success',
        icon_custom_emoji_id: TG_BTN_ICON.CARD,
      },
      {
        text: 'Tạo VietQR',
        callback_data: 'cmd:qrpad',
        style: 'primary',
        icon_custom_emoji_id: TG_BTN_ICON.QR,
      },
    ],
    [
      {
        text: 'Biến động',
        callback_data: 'cmd:recent',
        icon_custom_emoji_id: TG_BTN_ICON.BOLT,
      },
      {
        text: 'Thống kê',
        callback_data: 'cmd:stats',
        icon_custom_emoji_id: TG_BTN_ICON.STATS,
      },
    ],
    [
      {
        text: 'Link thu tiền',
        callback_data: 'cmd:linkpad',
        icon_custom_emoji_id: TG_BTN_ICON.LINK,
      },
      {
        text: 'Chia hóa đơn',
        callback_data: 'cmd:splitpad',
        icon_custom_emoji_id: TG_BTN_ICON.USERS,
      },
    ],
    [
      {
        text: 'Sổ nợ',
        callback_data: 'cmd:debts',
        icon_custom_emoji_id: TG_BTN_ICON.BOOK,
      },
      {
        text: 'Hạn mức',
        callback_data: 'cmd:budget',
        icon_custom_emoji_id: TG_BTN_ICON.TARGET,
      },
    ],
    [
      {
        text: 'Sao kê CSV',
        callback_data: 'cmd:export',
        icon_custom_emoji_id: TG_BTN_ICON.DOWNLOAD,
      },
      {
        text: 'Hệ thống',
        callback_data: 'cmd:sys',
        icon_custom_emoji_id: TG_BTN_ICON.SHIELD,
      },
    ],
  ];

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

function buildLinkPadView(): TgView {
  return {
    text: [
      `${TG_EMOJI.LINK} <b>Link thu tiền</b>`,
      'Chọn mức tiền hoặc gõ <code>/link 150k MÃ_ĐƠN</code>',
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '50.000 đ', callback_data: 'linkamt:50000' },
          { text: '100.000 đ', callback_data: 'linkamt:100000' },
          { text: '200.000 đ', callback_data: 'linkamt:200000' },
        ],
        [
          { text: '500.000 đ', callback_data: 'linkamt:500000' },
          { text: '1.000.000 đ', callback_data: 'linkamt:1000000' },
        ],
        [
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
          {
            text: 'Đóng',
            callback_data: 'delmsg',
            style: 'danger',
            icon_custom_emoji_id: TG_BTN_ICON.CLOSE,
          },
        ],
      ],
    },
  };
}

function buildSplitPadView(): TgView {
  return {
    text: [
      `${TG_EMOJI.USERS} <b>Chia hóa đơn</b>`,
      'Cú pháp: <code>/split TỔNG_TIỀN SỐ_NGƯỜI [NỘI_DUNG]</code>',
      'Ví dụ: <code>/split 450k 3 lẩu</code>',
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '200k / 2', callback_data: 'splitn:200000:2:CHIA_BILL' },
          { text: '300k / 3', callback_data: 'splitn:300000:3:CHIA_BILL' },
          { text: '500k / 4', callback_data: 'splitn:500000:4:CHIA_BILL' },
        ],
        [
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
          {
            text: 'Đóng',
            callback_data: 'delmsg',
            style: 'danger',
            icon_custom_emoji_id: TG_BTN_ICON.CLOSE,
          },
        ],
      ],
    },
  };
}

function buildExportPadView(): TgView {
  return {
    text: [
      `${TG_EMOJI.DOWNLOAD} <b>Sao kê CSV</b>`,
      'Chọn kỳ dữ liệu để gửi file trực tiếp vào khung chat:',
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: 'Tháng này',
            callback_data: 'exp:month',
            style: 'primary',
            icon_custom_emoji_id: TG_BTN_ICON.DOWNLOAD,
          },
          {
            text: '7 ngày qua',
            callback_data: 'exp:7d',
            icon_custom_emoji_id: TG_BTN_ICON.CALENDAR,
          },
        ],
        [
          {
            text: 'Toàn bộ (500 GD)',
            callback_data: 'exp:all',
            icon_custom_emoji_id: TG_BTN_ICON.BOOK,
          },
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
        ],
      ],
    },
  };
}

async function buildMonthlyStatsView(
  db: D1Database,
  bot: TelegramBotRow,
  nowMs: number
): Promise<TgView> {
  const vn = getVnClockInfo(nowMs);
  const [mIn, mOut, maxOut] = await Promise.all([
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
         FROM transactions
         WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
      )
      .bind(bot.workspace_id, vn.monthStartUtcIso)
      .first<{ total: number; cnt: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
         FROM transactions
         WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
      )
      .bind(bot.workspace_id, vn.monthStartUtcIso)
      .first<{ total: number; cnt: number }>(),
    db
      .prepare(
        `SELECT amount, content, receiver_name FROM transactions
         WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?
         ORDER BY amount DESC LIMIT 1`
      )
      .bind(bot.workspace_id, vn.monthStartUtcIso)
      .first<{ amount: number; content: string; receiver_name: string | null }>(),
  ]);

  const inTotal = Number(mIn?.total ?? 0);
  const inCnt = Number(mIn?.cnt ?? 0);
  const outTotal = Number(mOut?.total ?? 0);
  const outCnt = Number(mOut?.cnt ?? 0);
  const net = inTotal - outTotal;
  const avgDailyOut = Math.round(outTotal / Math.max(1, vn.day));
  const budget = Number(bot.monthly_budget_vnd ?? 0);

  const lines = [
    `${TG_EMOJI.CALENDAR} <b>Báo cáo tháng ${vn.monthLabel}</b>`,
    '',
    `${TG_EMOJI.INFLOW} Thu: <b>+${formatVndPlain(inTotal)}</b> (${inCnt} GD)`,
    `${TG_EMOJI.OUTFLOW} Chi: <b>-${formatVndPlain(outTotal)}</b> (${outCnt} GD)`,
    `${TG_EMOJI.MONEY} Ròng: <b>${formatSignedVnd(net)}</b>`,
    `${TG_EMOJI.STATS} Trung bình chi: <b>${formatVndPlain(avgDailyOut)}/ngày</b>`,
  ];

  if (maxOut?.amount) {
    const label = maxOut.receiver_name || extractCleanTransferMemo(maxOut.content).slice(0, 28) || 'Khoản chi';
    lines.push(`${TG_EMOJI.CHART_DOWN} Chi lớn nhất: <b>${formatVndPlain(maxOut.amount)}</b> (${escHtml(label)})`);
  }

  if (budget > 0) {
    const pct = Math.round((outTotal / budget) * 100);
    const remain = Math.max(0, budget - outTotal);
    lines.push('');
    lines.push(`${TG_EMOJI.TARGET} Hạn mức: <code>${renderProgressBar(outTotal / budget)}</code> <b>${pct}%</b>`);
    lines.push(
      `${TG_EMOJI.CASH} Còn lại: <b>${formatVndPlain(remain)}</b> (${formatVndPlain(Math.round(remain / vn.daysRemainingInMonth))}/ngày)`
    );
  }

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Hôm nay', callback_data: 'cmd:stats' },
          {
            text: 'Tháng này',
            callback_data: 'cmd:stats:month',
            style: 'primary',
            icon_custom_emoji_id: TG_BTN_ICON.CONFIRM,
          },
          { text: 'Đối tác', callback_data: 'cmd:stats:top' },
        ],
        [
          {
            text: 'Xuất CSV tháng',
            callback_data: 'exp:month',
            style: 'success',
            icon_custom_emoji_id: TG_BTN_ICON.DOWNLOAD,
          },
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
        ],
      ],
    },
  };
}

async function buildTopCounterpartiesView(
  db: D1Database,
  workspaceId: string,
  nowMs: number
): Promise<TgView> {
  const since30d = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString();
  const [topIn, topOut] = await Promise.all([
    db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(sender_name), ''), bank_code) AS label,
                SUM(amount) AS total, COUNT(*) AS cnt
         FROM transactions
         WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?
         GROUP BY label
         ORDER BY total DESC
         LIMIT 5`
      )
      .bind(workspaceId, since30d)
      .all<{ label: string; total: number; cnt: number }>(),
    db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(receiver_name), ''), NULLIF(TRIM(content), ''), bank_code) AS label,
                SUM(amount) AS total, COUNT(*) AS cnt
         FROM transactions
         WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?
         GROUP BY label
         ORDER BY total DESC
         LIMIT 5`
      )
      .bind(workspaceId, since30d)
      .all<{ label: string; total: number; cnt: number }>(),
  ]);

  const lines = [`${TG_EMOJI.USERS} <b>Đối tác lớn nhất (30 ngày)</b>`, ''];
  lines.push(`${TG_EMOJI.CHART_UP} <b>Tiền vào nhiều nhất</b>`);
  if (topIn.results.length === 0) {
    lines.push('<i>Chưa có dữ liệu</i>');
  } else {
    topIn.results.forEach((r, idx) => {
      lines.push(
        `${idx + 1}. ${escHtml(r.label.slice(0, 28))} — <b>+${formatVndPlain(Number(r.total))}</b> (${r.cnt})`
      );
    });
  }

  lines.push('');
  lines.push(`${TG_EMOJI.CHART_DOWN} <b>Tiền ra nhiều nhất</b>`);
  if (topOut.results.length === 0) {
    lines.push('<i>Chưa có dữ liệu</i>');
  } else {
    topOut.results.forEach((r, idx) => {
      lines.push(
        `${idx + 1}. ${escHtml(extractCleanTransferMemo(r.label).slice(0, 28))} — <b>-${formatVndPlain(Number(r.total))}</b> (${r.cnt})`
      );
    });
  }

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Hôm nay', callback_data: 'cmd:stats' },
          { text: 'Tháng này', callback_data: 'cmd:stats:month' },
          {
            text: 'Đối tác',
            callback_data: 'cmd:stats:top',
            style: 'primary',
            icon_custom_emoji_id: TG_BTN_ICON.CONFIRM,
          },
        ],
        [
          { text: 'Làm mới', callback_data: 'cmd:stats:top', icon_custom_emoji_id: TG_BTN_ICON.REFRESH },
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
        ],
      ],
    },
  };
}

async function buildBudgetView(
  db: D1Database,
  bot: TelegramBotRow,
  nowMs: number
): Promise<TgView> {
  const vn = getVnClockInfo(nowMs);
  const spentRow = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM transactions
       WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
    )
    .bind(bot.workspace_id, vn.monthStartUtcIso)
    .first<{ total: number }>();

  const spent = Number(spentRow?.total ?? 0);
  const budget = Number(bot.monthly_budget_vnd ?? 0);

  const lines = [`${TG_EMOJI.TARGET} <b>Hạn mức chi tháng ${vn.monthLabel}</b>`, ''];
  if (budget > 0) {
    const pct = Math.round((spent / budget) * 100);
    const remain = budget - spent;
    const perDay = Math.max(0, Math.round(remain / vn.daysRemainingInMonth));
    lines.push(`${TG_EMOJI.OUTFLOW} Đã chi: <b>${formatVndPlain(spent)}</b> / <b>${formatVndPlain(budget)}</b> (${pct}%)`);
    lines.push(`<code>${renderProgressBar(spent / budget, 12)}</code>`);
    if (remain >= 0) {
      lines.push(
        `${TG_EMOJI.MONEY} Còn lại: <b>${formatVndPlain(remain)}</b> (~<b>${formatVndPlain(perDay)}</b>/ngày trong ${vn.daysRemainingInMonth} ngày tới)`
      );
    } else {
      lines.push(`${TG_EMOJI.WARNING} Đã vượt hạn mức: <b>${formatVndPlain(Math.abs(remain))}</b>`);
    }
  } else {
    lines.push(`${TG_EMOJI.OUTFLOW} Đã chi tháng này: <b>${formatVndPlain(spent)}</b>`);
    lines.push('<i>Chưa đặt hạn mức. Chọn mức bên dưới hoặc gõ <code>/budget 5tr</code></i>');
  }

  const mkBudgetBtn = (label: string, val: number): TgInlineButton => ({
    text: label,
    callback_data: `setbudget:${val}`,
    ...(budget === val
      ? { style: 'success' as const, icon_custom_emoji_id: TG_BTN_ICON.CONFIRM }
      : {}),
  });

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          mkBudgetBtn('3 triệu', 3_000_000),
          mkBudgetBtn('5 triệu', 5_000_000),
          mkBudgetBtn('10 triệu', 10_000_000),
        ],
        [
          mkBudgetBtn('15 triệu', 15_000_000),
          {
            text: 'Tắt hạn mức',
            callback_data: 'setbudget:0',
            ...(budget > 0
              ? { style: 'danger' as const, icon_custom_emoji_id: TG_BTN_ICON.CLOSE }
              : {}),
          },
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
        ],
      ],
    },
  };
}

async function buildDebtsView(db: D1Database, workspaceId: string): Promise<TgView> {
  const rows = await db
    .prepare(
      `SELECT * FROM telegram_debts
       WHERE workspace_id = ? AND status = 'open'
       ORDER BY created_at DESC
       LIMIT 10`
    )
    .bind(workspaceId)
    .all<TelegramDebtRow>()
    .catch(() => ({ results: [] as TelegramDebtRow[] }));

  const keyboard: TgInlineButton[][] = [];

  if (rows.results.length === 0) {
    keyboard.push([
      { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
    ]);
    return {
      text: [
        `${TG_EMOJI.NOTE} <b>Sổ nợ cá nhân</b>`,
        'Không có khoản nợ đang mở.',
        '',
        `${TG_EMOJI.INFLOW} Phải thu: <code>/no Nam 150k tiền cơm</code>`,
        `${TG_EMOJI.OUTFLOW} Phải trả: <code>/no -Minh 200k tiền sân</code>`,
      ].join('\n'),
      reply_markup: { inline_keyboard: keyboard },
    };
  }

  let totalRec = 0;
  let totalPay = 0;
  const lines = [`${TG_EMOJI.NOTE} <b>Sổ nợ đang mở (${rows.results.length})</b>`, ''];

  rows.results.forEach((d, idx) => {
    const isPay = d.kind === 'payable';
    if (isPay) totalPay += d.amount;
    else totalRec += d.amount;
    const leadIcon = isPay ? TG_EMOJI.OUTFLOW : TG_EMOJI.INFLOW;
    const noteSuffix = d.note ? ` — ${escHtml(d.note.slice(0, 32))}` : '';
    lines.push(
      `${leadIcon} ${idx + 1}. <b>${escHtml(d.person_name)}</b>: <b>${formatVndPlain(d.amount)}</b>${noteSuffix}`
    );

    if (idx < 4) {
      const btnRow: TgInlineButton[] = [];
      if (!isPay) {
        btnRow.push({
          text: `QR #${idx + 1} (${d.person_name.slice(0, 10)})`,
          callback_data: `debtqr:${d.id}`,
          style: 'primary',
          icon_custom_emoji_id: TG_BTN_ICON.QR,
        });
      }
      btnRow.push({
        text: `Đã xong #${idx + 1}`,
        callback_data: `debtok:${d.id}`,
        style: 'success',
        icon_custom_emoji_id: TG_BTN_ICON.CONFIRM,
      });
      keyboard.push(btnRow);
    }
  });

  lines.push('');
  lines.push(
    `${TG_EMOJI.MONEY} Phải thu: <b>+${formatVndPlain(totalRec)}</b>  |  Phải trả: <b>-${formatVndPlain(totalPay)}</b>`
  );
  lines.push('<i>Thêm: <code>/no Tên 100k ghi chú</code> hoặc <code>/no -Tên 100k</code></i>');

  keyboard.push([
    { text: 'Làm mới', callback_data: 'cmd:debts', icon_custom_emoji_id: TG_BTN_ICON.REFRESH },
    { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
  ]);

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function buildSystemView(
  db: D1Database,
  bot: TelegramBotRow,
  baseUrl: string
): Promise<TgView> {
  const [bankStats, quarantineCnt, failedDlvCnt, soundboxRow] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN strict_auth = 1 THEN 1 ELSE 0 END) AS dkim_cnt
         FROM bank_accounts WHERE workspace_id = ? AND enabled = 1`
      )
      .bind(bot.workspace_id)
      .first<{ total: number; dkim_cnt: number | null }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM quarantine_emails
         WHERE workspace_id = ? AND status = 'quarantined'`
      )
      .bind(bot.workspace_id)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM webhook_deliveries
         WHERE workspace_id = ? AND status IN ('failed', 'retrying')`
      )
      .bind(bot.workspace_id)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT name, enabled FROM soundboxes WHERE workspace_id = ? AND enabled = 1 LIMIT 1`
      )
      .bind(bot.workspace_id)
      .first<Pick<SoundboxRow, 'name' | 'enabled'>>(),
  ]);

  const notifyOn = bot.notify_incoming === 1;
  const digestOn = (bot.daily_digest_enabled ?? 1) === 1;

  const lines = [
    `${TG_EMOJI.SHIELD} <b>Trạng thái hệ thống Comey</b>`,
    '',
    `${TG_EMOJI.BANK} Tài khoản kết nối: <b>${Number(bankStats?.total ?? 0)}</b> (DKIM: ${Number(bankStats?.dkim_cnt ?? 0)})`,
    `${TG_EMOJI.WARNING} Email cách ly: <b>${Number(quarantineCnt?.cnt ?? 0)}</b>`,
    `${TG_EMOJI.SYNC} Webhook chờ xử lý: <b>${Number(failedDlvCnt?.cnt ?? 0)}</b>`,
    `${TG_EMOJI.BOLT} Loa thu ngân: <b>${soundboxRow ? escHtml(soundboxRow.name) : 'Tắt'}</b>`,
    `${notifyOn ? TG_EMOJI.BELL_ON : TG_EMOJI.BELL_OFF} Báo biến động: <b>${notifyOn ? 'Bật' : 'Tắt'}</b>  |  Tổng kết 22:00: <b>${digestOn ? 'Bật' : 'Tắt'}</b>`,
  ];

  const keyboard: TgInlineButton[][] = [
    [
      {
        text: `Báo tiền: ${notifyOn ? 'Bật' : 'Tắt'}`,
        callback_data: 'toggle_notify',
        style: notifyOn ? 'success' : 'danger',
        icon_custom_emoji_id: notifyOn ? TG_BTN_ICON.BELL_ON : TG_BTN_ICON.BELL_OFF,
      },
      {
        text: `Tổng kết 22h: ${digestOn ? 'Bật' : 'Tắt'}`,
        callback_data: 'toggle_digest',
        ...(digestOn ? { style: 'primary' as const } : {}),
        icon_custom_emoji_id: TG_BTN_ICON.CALENDAR,
      },
    ],
    [
      { text: 'Tài khoản', callback_data: 'cmd:banks', icon_custom_emoji_id: TG_BTN_ICON.BANK },
      ...(baseUrl.startsWith('https://')
        ? [
            {
              text: 'Mở Web',
              url: baseUrl,
              style: 'primary' as const,
              icon_custom_emoji_id: TG_BTN_ICON.EXTERNAL,
            },
          ]
        : []),
    ],
    [{ text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME }],
  ];

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: keyboard },
  };
}

function buildPersonalBankPickerView(): TgView {
  return {
    text: `${TG_EMOJI.BANK} <b>QR cá nhân</b> — TRẦN MINH TÂN`,
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Vietcombank', callback_data: 'myqr:vcb' },
          { text: 'Cake', callback_data: 'myqr:cake' },
        ],
        [
          { text: 'Sacombank', callback_data: 'myqr:stb' },
          { text: 'MoMo', callback_data: 'myqr:momo' },
          { text: 'ZaloPay', callback_data: 'myqr:zalopay' },
        ],
        [
          {
            text: 'Tạo VietQR số tiền',
            callback_data: 'cmd:qrpad',
            style: 'primary',
            icon_custom_emoji_id: TG_BTN_ICON.QR,
          },
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
        ],
      ],
    },
  };
}

function buildPersonalQrCaptionAndMarkup(item: PersonalBankQrEntry): {
  caption: string;
  reply_markup: TgReplyMarkup;
} {
  const captionLines = [`${TG_EMOJI.BANK} <b>${escHtml(item.fullTitle)}</b> — ${escHtml(item.holderName)}`];
  if (item.accountInfo) {
    captionLines.push(`${TG_EMOJI.ID_BADGE} ${item.accountInfo}`);
  }

  const mkBtn = (entry: PersonalBankQrEntry): TgInlineButton => {
    const active = entry.key === item.key;
    return {
      text: entry.label,
      callback_data: `myqr:${entry.key}`,
      ...(active
        ? { style: 'success' as const, icon_custom_emoji_id: TG_BTN_ICON.CONFIRM }
        : {}),
    };
  };

  return {
    caption: captionLines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [mkBtn(PERSONAL_BANK_QRS[0]!), mkBtn(PERSONAL_BANK_QRS[1]!)],
        [mkBtn(PERSONAL_BANK_QRS[2]!), mkBtn(PERSONAL_BANK_QRS[3]!), mkBtn(PERSONAL_BANK_QRS[4]!)],
        [
          {
            text: 'Đóng QR',
            callback_data: 'delqr',
            style: 'danger',
            icon_custom_emoji_id: TG_BTN_ICON.TRASH,
          },
        ],
      ],
    },
  };
}

function buildQrPadView(): TgView {
  return {
    text: [
      `${TG_EMOJI.QR} <b>Tạo VietQR</b>`,
      'Chọn mức tiền hoặc gõ <code>/qr 50k NỘI_DUNG</code>',
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '20.000 đ', callback_data: 'qramt:20000' },
          { text: '50.000 đ', callback_data: 'qramt:50000' },
          { text: '100.000 đ', callback_data: 'qramt:100000' },
        ],
        [
          { text: '200.000 đ', callback_data: 'qramt:200000' },
          { text: '500.000 đ', callback_data: 'qramt:500000' },
          { text: '1.000.000 đ', callback_data: 'qramt:1000000' },
        ],
        [
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
          {
            text: 'Đóng',
            callback_data: 'delmsg',
            style: 'danger',
            icon_custom_emoji_id: TG_BTN_ICON.CLOSE,
          },
        ],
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
    `${TG_EMOJI.STATS} <b>Thống kê hôm nay</b>`,
    `${TG_EMOJI.INFLOW} Thu: <b>+${formatVndPlain(tIn)}</b> (${tInCnt} GD)`,
    `${TG_EMOJI.OUTFLOW} Chi: <b>-${formatVndPlain(tOut)}</b> (${tOutCnt} GD)`,
    `${TG_EMOJI.MONEY} Ròng: <b>${formatSignedVnd(net)}</b>`,
    '',
    `${TG_EMOJI.CALENDAR} <b>7 ngày qua</b>`,
    `${TG_EMOJI.INFLOW} Thu: <b>+${formatVndPlain(wIn)}</b>   Chi: <b>-${formatVndPlain(wOut)}</b>`,
    `${TG_EMOJI.TIMER} QR đang chờ: <b>${totalPendingQr}</b>`,
  ];

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: 'Hôm nay',
            callback_data: 'cmd:stats',
            style: 'primary',
            icon_custom_emoji_id: TG_BTN_ICON.CONFIRM,
          },
          { text: 'Tháng này', callback_data: 'cmd:stats:month' },
          { text: 'Đối tác', callback_data: 'cmd:stats:top' },
        ],
        [
          { text: 'Làm mới', callback_data: 'cmd:stats', icon_custom_emoji_id: TG_BTN_ICON.REFRESH },
          {
            text: 'Tạo VietQR',
            callback_data: 'cmd:qrpad',
            style: 'success',
            icon_custom_emoji_id: TG_BTN_ICON.QR,
          },
          { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
        ],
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
     LIMIT 5`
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
          ...(filter === 'all'
            ? { style: 'primary' as const, icon_custom_emoji_id: TG_BTN_ICON.CONFIRM }
            : {}),
        },
        {
          text: 'Tiền vào',
          callback_data: 'cmd:recent:in',
          ...(filter === 'in'
            ? { style: 'success' as const, icon_custom_emoji_id: TG_BTN_ICON.CONFIRM }
            : {}),
        },
        {
          text: 'Tiền ra',
          callback_data: 'cmd:recent:out',
          ...(filter === 'out'
            ? { style: 'danger' as const, icon_custom_emoji_id: TG_BTN_ICON.CONFIRM }
            : {}),
        },
      ],
      [
        { text: 'Thống kê', callback_data: 'cmd:stats', icon_custom_emoji_id: TG_BTN_ICON.STATS },
        { text: 'Sao kê CSV', callback_data: 'cmd:export', icon_custom_emoji_id: TG_BTN_ICON.DOWNLOAD },
        { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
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
      text: `${TG_EMOJI.BOLT} ${emptyLabel}`,
      reply_markup,
    };
  }

  const heading =
    filter === 'in'
      ? `${TG_EMOJI.INFLOW} <b>Tiền vào gần nhất</b>`
      : filter === 'out'
        ? `${TG_EMOJI.OUTFLOW} <b>Tiền ra gần nhất</b>`
        : `${TG_EMOJI.BOLT} <b>Biến động gần nhất</b>`;

  const entries: string[] = [];
  for (const tx of txRows.results) {
    const isOut = tx.direction === 'out';
    const leadIcon = isOut ? TG_EMOJI.OUTFLOW : TG_EMOJI.INFLOW;
    const sign = isOut ? '-' : '+';
    const tag = tx.is_test === 1 ? ' <code>[TEST]</code>' : '';
    const memo = extractCleanTransferMemo(tx.content).slice(0, 64);
    const timeStr = formatVnTime(tx.occurred_at || tx.created_at);
    const entryLines = [
      `${leadIcon} <b>${sign}${formatVndPlain(tx.amount)}</b>  |  ${escHtml(tx.bank_code)}${tag}  <i>${timeStr}</i>`,
    ];
    if (memo) {
      entryLines.push(`<code>${escHtml(memo)}</code>`);
    }
    entries.push(entryLines.join('\n'));
  }

  return {
    text: `${heading}\n\n${entries.join('\n\n')}`,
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
        {
          text: 'Tra lại',
          callback_data: `chk:${safeCbCode}`,
          style: 'primary',
          icon_custom_emoji_id: TG_BTN_ICON.REFRESH,
        },
        { text: 'Biến động', callback_data: 'cmd:recent', icon_custom_emoji_id: TG_BTN_ICON.BOLT },
        { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
      ],
    ],
  };

  if (!sessionRow && txRows.results.length === 0) {
    return {
      text: `${TG_EMOJI.SEARCH} Không tìm thấy <code>${escHtml(keyword)}</code>.`,
      reply_markup,
    };
  }

  const blocks: string[] = [];
  const headerLines = [`${TG_EMOJI.SEARCH} <b>Tra cứu:</b> <code>${escHtml(keyword)}</code>`];
  if (sessionRow) {
    headerLines.push(
      `${TG_EMOJI.QR} QR <code>${escHtml(sessionRow.order_code)}</code>: <b>${escHtml(sessionRow.status.toUpperCase())}</b> (${formatVndPlain(sessionRow.received_amount)} / ${formatVndPlain(sessionRow.expected_amount)})`
    );
  }
  blocks.push(headerLines.join('\n'));

  for (const tx of txRows.results) {
    const isOut = tx.direction === 'out';
    const leadIcon = isOut ? TG_EMOJI.OUTFLOW : TG_EMOJI.INFLOW;
    const sign = isOut ? '-' : '+';
    const tag = tx.is_test === 1 ? ' <code>[TEST]</code>' : '';
    const memo = extractCleanTransferMemo(tx.content).slice(0, 56);
    const txLines = [
      `${leadIcon} <b>${sign}${formatVndPlain(tx.amount)}</b>  |  ${escHtml(tx.bank_code)}${tag}  <i>${formatVnTime(tx.occurred_at || tx.created_at)}</i>`,
    ];
    if (memo) {
      txLines.push(`<code>${escHtml(memo)}</code>`);
    }
    blocks.push(txLines.join('\n'));
  }

  return {
    text: blocks.join('\n\n'),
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
        text: `${code} (${formatVndPlain(qr.expected_amount)})`,
        callback_data: `chk:${code}`,
        style: 'primary',
        icon_custom_emoji_id: TG_BTN_ICON.PENDING,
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
      },
    ]);
    if (rows.length >= 4) break;
  }

  rows.push([
    { text: 'Biến động', callback_data: 'cmd:recent', icon_custom_emoji_id: TG_BTN_ICON.BOLT },
    { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
  ]);

  return {
    text: [
      `${TG_EMOJI.SEARCH} <b>Tra cứu giao dịch</b>`,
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
      text: `${TG_EMOJI.BANK} Chưa có tài khoản ngân hàng nào.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME }],
        ],
      },
    };
  }

  const lines = [`${TG_EMOJI.BANK} <b>Tài khoản (${bankRows.results.length})</b>`, ''];
  const switchButtons: TgInlineButton[] = [];

  for (const acc of bankRows.results) {
    const meta = getBankMetadata(acc.bank_code);
    const shortName = meta?.shortName ?? acc.bank_code;
    const isDefault =
      bot.default_bank_account_id === acc.id ||
      (!bot.default_bank_account_id && bankRows.results[0]?.id === acc.id);
    const defaultLabel = isDefault ? ' (Mặc định)' : '';
    lines.push(
      `${isDefault ? TG_EMOJI.CHECK : TG_EMOJI.ID_BADGE} <b>${escHtml(shortName)}</b> <code>${escHtml(acc.account_number)}</code> — ${escHtml(acc.account_name)}${defaultLabel}`
    );
    if (bankRows.results.length > 1) {
      switchButtons.push({
        text: `${shortName} *${acc.account_number.slice(-4)}`,
        callback_data: `setbank:${acc.id}`,
        ...(isDefault
          ? { style: 'success' as const, icon_custom_emoji_id: TG_BTN_ICON.CONFIRM }
          : {}),
      });
    }
  }

  const keyboard: TgInlineButton[][] = [];
  for (let i = 0; i < switchButtons.length; i += 2) {
    keyboard.push(switchButtons.slice(i, i + 2));
  }
  keyboard.push([
    {
      text: 'Tạo VietQR',
      callback_data: 'cmd:qrpad',
      style: 'primary',
      icon_custom_emoji_id: TG_BTN_ICON.QR,
    },
    { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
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
        `${TG_EMOJI.MONEY} <b>${formatVndPlain(amount)}</b> — ${escHtml(bankLabel)} <code>${escHtml(bankAccount.account_number)}</code>`,
        `${TG_EMOJI.NOTE} <code>${escHtml(cleanNote)}</code> — ${escHtml(bankAccount.account_name)}`,
      ].join('\n');

      const qrMarkup: TgReplyMarkup = {
        inline_keyboard: [
          [
            {
              text: 'Kiểm tra',
              callback_data: 'chkqr',
              style: 'primary',
              icon_custom_emoji_id: TG_BTN_ICON.REFRESH,
            },
            {
              text: 'Xóa QR',
              callback_data: 'delqr',
              style: 'danger',
              icon_custom_emoji_id: TG_BTN_ICON.TRASH,
            },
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

    const resolveDefaultBankAccount = async (): Promise<BankAccountRow | null> => {
      if (bot.default_bank_account_id) {
        const explicit = await c.env.DB.prepare(
          `SELECT * FROM bank_accounts WHERE id = ? AND workspace_id = ? AND enabled = 1`
        )
          .bind(bot.default_bank_account_id, bot.workspace_id)
          .first<BankAccountRow>();
        if (explicit) return explicit;
      }
      return c.env.DB.prepare(
        `SELECT * FROM bank_accounts WHERE workspace_id = ? AND enabled = 1 ORDER BY created_at ASC LIMIT 1`
      )
        .bind(bot.workspace_id)
        .first<BankAccountRow>();
    };

    const recordManualTransaction = async (
      targetChatId: string,
      direction: 'in' | 'out',
      amount: number,
      memo: string
    ) => {
      const bankAccount = await resolveDefaultBankAccount();
      if (!bankAccount) {
        await callTelegramApi(fetchFn, botToken, 'sendMessage', {
          chat_id: targetChatId,
          parse_mode: 'HTML',
          text: 'Cần có ít nhất 1 tài khoản trong Workspace trước khi ghi thu/chi.',
        });
        return;
      }

      const txRecordId = `tx_${randomHex(12)}`;
      const txRef = `TG${randomHex(4).toUpperCase()}`;
      const nowIso = new Date(nowMs).toISOString();
      const cleanMemo = memo.trim().slice(0, 160) || (direction === 'out' ? 'Chi tiền mặt' : 'Thu tiền mặt');
      const isOut = direction === 'out';

      await c.env.DB.prepare(
        `INSERT INTO transactions (
          id, workspace_id, bank_account_id, idempotency_key,
          bank_code, bank_bin, bank_tx_id, account_number, direction, amount, currency,
          content, occurred_at, sender_account, sender_name, sender_bank,
          receiver_account, receiver_name, receiver_bank,
          source, raw_hash, auth_status, is_test, created_at
        ) VALUES (?, ?, ?, ?, 'CASH', '000000', ?, ?, ?, ?, 'VND', ?, ?, ?, ?, ?, ?, ?, ?, 'telegram_manual', ?, 'verified', 0, ?)`
      )
        .bind(
          txRecordId,
          bot.workspace_id,
          bankAccount.id,
          `tg_manual_${txRecordId}`,
          txRef,
          bankAccount.account_number,
          direction,
          amount,
          cleanMemo,
          nowIso,
          isOut ? 'CASH' : null,
          isOut ? bankAccount.account_name : 'Tiền mặt / Ví ngoài',
          'CASH',
          isOut ? null : 'CASH',
          isOut ? cleanMemo.slice(0, 48) : bankAccount.account_name,
          'CASH',
          await sha256Hex(`manual:${txRecordId}`),
          nowIso
        )
        .run();

      const lines = [
        `${isOut ? TG_EMOJI.OUTFLOW : TG_EMOJI.INFLOW} <b>${isOut ? '-' : '+'}${formatVndPlain(amount)}</b>  |  TIỀN MẶT`,
        `${TG_EMOJI.NOTE} <code>${escHtml(cleanMemo)}</code>`,
      ];

      const budgetLimit = Number(bot.monthly_budget_vnd ?? 0);
      if (isOut && budgetLimit > 0) {
        const vn = getVnClockInfo(nowMs);
        const spentRow = await c.env.DB.prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total
           FROM transactions
           WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
        )
          .bind(bot.workspace_id, vn.monthStartUtcIso)
          .first<{ total: number }>();
        const spent = Number(spentRow?.total ?? 0);
        const pct = Math.round((spent / budgetLimit) * 100);
        if (pct >= 100) {
          lines.push(
            `${TG_EMOJI.WARNING} <i>Vượt hạn mức tháng: ${pct}% (${formatVndPlain(spent)} / ${formatVndPlain(budgetLimit)})</i>`
          );
        } else if (pct >= 80) {
          lines.push(`${TG_EMOJI.WARNING} <i>Đã dùng ${pct}% hạn mức chi tháng</i>`);
        }
      }

      await callTelegramApi(fetchFn, botToken, 'sendMessage', {
        chat_id: targetChatId,
        parse_mode: 'HTML',
        text: lines.join('\n'),
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: 'Hoàn tác',
                callback_data: `undo_tx:${txRecordId}`,
                style: 'danger',
                icon_custom_emoji_id: TG_BTN_ICON.REFRESH,
              },
              {
                text: 'Thống kê',
                callback_data: 'cmd:stats',
                icon_custom_emoji_id: TG_BTN_ICON.STATS,
              },
            ],
          ],
        },
      });
    };

    const sendSplitQrToChat = async (
      targetChatId: string,
      totalAmount: number,
      peopleCount: number,
      rawNote: string
    ) => {
      const safePeople = Math.max(2, Math.min(50, Math.floor(peopleCount)));
      const perPerson = Math.max(1_000, Math.ceil(totalAmount / safePeople / 1_000) * 1_000);
      const cleanNote =
        sanitizeTransferNote(rawNote, 24).toUpperCase() || `CHIA${safePeople}NG`;
      const bankAccount = await resolveDefaultBankAccount();
      if (!bankAccount) {
        await callTelegramApi(fetchFn, botToken, 'sendMessage', {
          chat_id: targetChatId,
          parse_mode: 'HTML',
          text: 'Chưa có tài khoản ngân hàng nào để tạo QR chia tiền.',
        });
        return;
      }

      const bankMeta = getBankMetadata(bankAccount.bank_code);
      const bankLabel = bankMeta?.shortName ?? bankAccount.bank_code;
      const qrPngUrl = `${baseUrl}/qr?bank=${encodeURIComponent(bankAccount.bank_code)}&acc=${encodeURIComponent(bankAccount.account_number)}&amount=${perPerson}&des=${encodeURIComponent(cleanNote)}&format=png`;
      const caption = [
        `${TG_EMOJI.USERS} <b>Chia hóa đơn: ${formatVndPlain(perPerson)} / người</b>`,
        `${TG_EMOJI.MONEY} Tổng ${formatVndPlain(totalAmount)} / ${safePeople} người — ${escHtml(bankLabel)} <code>${escHtml(bankAccount.account_number)}</code>`,
        `${TG_EMOJI.NOTE} Nội dung: <code>${escHtml(cleanNote)}</code>`,
      ].join('\n');

      const shortCbNote = cleanNote.replace(/[:\s]+/g, '_').slice(0, 14);
      const reply_markup: TgReplyMarkup = {
        inline_keyboard: [
          [2, 3, 4, 5].map((n) => ({
            text: `${n} người`,
            callback_data: `splitn:${totalAmount}:${n}:${shortCbNote}`,
            ...(n === safePeople
              ? { style: 'success' as const, icon_custom_emoji_id: TG_BTN_ICON.CONFIRM }
              : {}),
          })),
          [
            {
              text: 'Xóa QR',
              callback_data: 'delqr',
              style: 'danger',
              icon_custom_emoji_id: TG_BTN_ICON.TRASH,
            },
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
          reply_markup,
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
            perPerson,
            cleanNote,
            expiresIso,
            createdIso
          )
          .run()
          .catch(() => {});
      }
    };

    const createAndSendCheckoutLink = async (
      targetChatId: string,
      amount: number,
      rawOrderCode: string
    ) => {
      const bankAccount = await resolveDefaultBankAccount();
      if (!bankAccount) {
        await callTelegramApi(fetchFn, botToken, 'sendMessage', {
          chat_id: targetChatId,
          parse_mode: 'HTML',
          text: 'Chưa có tài khoản ngân hàng nào để tạo link thanh toán.',
        });
        return;
      }

      const orderCode =
        sanitizeTransferNote(rawOrderCode, 32).replace(/\s+/g, '').toUpperCase() ||
        `CM${nowMs.toString().slice(-6)}`;

      const session = createPaymentSession({
        orderCode,
        bankCode: bankAccount.bank_code,
        bankBin: bankAccount.bank_bin,
        accountNumber: bankAccount.account_number,
        accountName: bankAccount.account_name,
        expectedAmount: amount,
        ttlSeconds: 3600,
      });

      await c.env.DB.prepare(
        `INSERT INTO payment_sessions (
          id, workspace_id, bank_account_id, short_id, order_code,
          bank_code, bank_bin, account_number, account_name,
          expected_amount, received_amount, exact_match_only, status,
          overpaid, excess_amount, missing_amount,
          expires_at, is_test, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'pending', 0, 0, ?, ?, 0, ?, ?)`
      )
        .bind(
          session.id,
          bot.workspace_id,
          bankAccount.id,
          session.shortId,
          session.orderCode,
          session.bankCode,
          session.bankBin,
          session.accountNumber,
          session.accountName,
          session.expectedAmount,
          session.missingAmount,
          session.expiresAt,
          session.createdAt,
          session.updatedAt
        )
        .run();

      const checkoutUrl = `${baseUrl}/p/${session.shortId}`;
      const keyboard: TgInlineButton[][] = [];
      if (checkoutUrl.startsWith('https://')) {
        keyboard.push([
          {
            text: 'Trang thanh toán',
            url: checkoutUrl,
            style: 'primary',
            icon_custom_emoji_id: TG_BTN_ICON.EXTERNAL,
          },
        ]);
      }
      keyboard.push([
        {
          text: 'Kiểm tra',
          callback_data: `chksess:${session.id}`,
          style: 'success',
          icon_custom_emoji_id: TG_BTN_ICON.REFRESH,
        },
        {
          text: 'Hủy link',
          callback_data: `cancelsess:${session.id}`,
          style: 'danger',
          icon_custom_emoji_id: TG_BTN_ICON.TRASH,
        },
      ]);
      keyboard.push([
        { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
      ]);

      await callTelegramApi(fetchFn, botToken, 'sendMessage', {
        chat_id: targetChatId,
        parse_mode: 'HTML',
        text: [
          `${TG_EMOJI.LINK} <b>Link thu tiền: ${formatVndPlain(amount)}</b>`,
          `${TG_EMOJI.ID_BADGE} Mã đơn: <code>${escHtml(session.orderCode)}</code>  |  Hiệu lực: 60 phút`,
          `${TG_EMOJI.GLOBE} Liên kết: <a href="${escHtml(checkoutUrl)}">${escHtml(checkoutUrl)}</a>`,
        ].join('\n'),
        reply_markup: { inline_keyboard: keyboard },
      });
    };

    const exportCsvToChat = async (
      targetChatId: string,
      range: 'month' | '7d' | 'all'
    ) => {
      const vn = getVnClockInfo(nowMs);
      const sinceIso =
        range === 'month'
          ? vn.monthStartUtcIso
          : range === '7d'
            ? new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString()
            : null;

      const rows = sinceIso
        ? await c.env.DB.prepare(
            `SELECT * FROM transactions
             WHERE workspace_id = ? AND is_test = 0 AND created_at >= ?
             ORDER BY created_at DESC
             LIMIT 500`
          )
            .bind(bot.workspace_id, sinceIso)
            .all<TransactionRow>()
        : await c.env.DB.prepare(
            `SELECT * FROM transactions
             WHERE workspace_id = ? AND is_test = 0
             ORDER BY created_at DESC
             LIMIT 500`
          )
            .bind(bot.workspace_id)
            .all<TransactionRow>();

      const csv = buildTransactionsCsv(rows.results);
      let inSum = 0;
      let outSum = 0;
      for (const r of rows.results) {
        if (r.direction === 'out') outSum += r.amount;
        else inSum += r.amount;
      }
      const rangeLabel =
        range === 'month' ? `Tháng ${vn.monthLabel}` : range === '7d' ? '7 ngày qua' : 'Toàn bộ';
      const filename = `comey-saoke-${range}-${vn.dateKey}.csv`;

      await sendTelegramDocument(fetchFn, botToken, {
        chatId: targetChatId,
        filename,
        content: csv,
        mimeType: 'text/csv;charset=utf-8',
        caption: [
          `${TG_EMOJI.DOWNLOAD} <b>Sao kê ${rangeLabel}</b> (${rows.results.length} GD)`,
          `${TG_EMOJI.MONEY} Thu: +${formatVndPlain(inSum)}  |  Chi: -${formatVndPlain(outSum)}`,
        ].join('\n'),
      });
    };

    // Handle inline button taps (colored Super-Bot buttons)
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

      const editOrSendView = async (view: TgView, toast?: string) => {
        const isPhotoMsg = Array.isArray(cb.message?.photo) && cb.message.photo.length > 0;
        if (isPhotoMsg && typeof cbMessageId === 'number') {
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
        } else if (typeof cbMessageId === 'number') {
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
          ...(toast ? { text: toast } : {}),
        });
      };

      if (cbData === 'cmd:home') {
        await editOrSendView(await buildSuperHomeView(c.env.DB, bot, baseUrl, nowMs));
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:linkpad') {
        await editOrSendView(buildLinkPadView());
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:splitpad') {
        await editOrSendView(buildSplitPadView());
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:export') {
        await editOrSendView(buildExportPadView());
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:debts') {
        await editOrSendView(await buildDebtsView(c.env.DB, bot.workspace_id));
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:budget') {
        await editOrSendView(await buildBudgetView(c.env.DB, bot, nowMs));
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:sys') {
        await editOrSendView(await buildSystemView(c.env.DB, bot, baseUrl));
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:stats:month') {
        await editOrSendView(await buildMonthlyStatsView(c.env.DB, bot, nowMs), 'Báo cáo tháng');
        return c.json({ ok: true });
      }

      if (cbData === 'cmd:stats:top') {
        await editOrSendView(await buildTopCounterpartiesView(c.env.DB, bot.workspace_id, nowMs), 'Top 30 ngày');
        return c.json({ ok: true });
      }

      if (cbData.startsWith('setbudget:')) {
        const nextBudget = Math.max(0, Math.floor(Number(cbData.slice(10)) || 0));
        await c.env.DB.prepare(
          `UPDATE telegram_bots SET monthly_budget_vnd = ?, updated_at = ? WHERE id = ?`
        )
          .bind(nextBudget, new Date(nowMs).toISOString(), bot.id)
          .run();
        const updatedBot: TelegramBotRow = { ...bot, monthly_budget_vnd: nextBudget };
        await editOrSendView(
          await buildBudgetView(c.env.DB, updatedBot, nowMs),
          nextBudget > 0 ? `Đã đặt hạn mức ${formatVndPlain(nextBudget)}` : 'Đã tắt hạn mức tháng'
        );
        return c.json({ ok: true });
      }

      if (cbData === 'toggle_notify' || cbData === 'toggle_digest') {
        const nextNotify =
          cbData === 'toggle_notify' ? (bot.notify_incoming === 1 ? 0 : 1) : bot.notify_incoming;
        const nextDigest =
          cbData === 'toggle_digest'
            ? (bot.daily_digest_enabled ?? 1) === 1
              ? 0
              : 1
            : (bot.daily_digest_enabled ?? 1);
        await c.env.DB.prepare(
          `UPDATE telegram_bots
           SET notify_incoming = ?, daily_digest_enabled = ?, updated_at = ?
           WHERE id = ?`
        )
          .bind(nextNotify, nextDigest, new Date(nowMs).toISOString(), bot.id)
          .run();
        const updatedBot: TelegramBotRow = {
          ...bot,
          notify_incoming: nextNotify,
          daily_digest_enabled: nextDigest,
        };
        await editOrSendView(
          await buildSystemView(c.env.DB, updatedBot, baseUrl),
          cbData === 'toggle_notify'
            ? nextNotify === 1
              ? 'Đã bật báo biến động'
              : 'Đã tạm tắt báo biến động'
            : nextDigest === 1
              ? 'Đã bật tổng kết 22h'
              : 'Đã tắt tổng kết 22h'
        );
        return c.json({ ok: true });
      }

      if (cbData.startsWith('undo_tx:')) {
        const targetTxId = cbData.slice(8).trim();
        const del = await c.env.DB.prepare(
          `DELETE FROM transactions WHERE id = ? AND workspace_id = ? AND source = 'telegram_manual'`
        )
          .bind(targetTxId, bot.workspace_id)
          .run();
        const removed = (del.meta?.changes ?? 0) > 0;
        if (typeof cbMessageId === 'number') {
          await callTelegramApi(fetchFn, botToken, 'editMessageText', {
            chat_id: cbChatId,
            message_id: cbMessageId,
            parse_mode: 'HTML',
            text: removed ? '<i>Đã hoàn tác và xóa giao dịch ghi tay.</i>' : '<i>Giao dịch đã được xóa trước đó.</i>',
          });
        }
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
          text: removed ? 'Đã hoàn tác' : 'Không tìm thấy',
        });
        return c.json({ ok: true });
      }

      if (cbData.startsWith('quickchi:')) {
        const amt = parseTelegramAmountToken(cbData.slice(9));
        if (amt) {
          await recordManualTransaction(cbChatId, 'out', amt, 'Chi từ máy tính /calc');
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `Đã ghi chi -${formatVndPlain(amt)}`,
          });
          return c.json({ ok: true });
        }
      }

      if (cbData.startsWith('splitn:')) {
        const segs = cbData.slice(7).split(':');
        const tot = Number(segs[0] || 0);
        const cnt = Number(segs[1] || 2);
        const noteStr = segs.slice(2).join(' ') || 'CHIA BILL';
        if (Number.isSafeInteger(tot) && tot >= 1000 && Number.isFinite(cnt) && cnt >= 2) {
          if (typeof cbMessageId === 'number') {
            await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
              chat_id: cbChatId,
              message_id: cbMessageId,
            });
          }
          await sendSplitQrToChat(cbChatId, tot, cnt, noteStr);
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `Đã chia ${cnt} người`,
          });
          return c.json({ ok: true });
        }
      }

      if (cbData.startsWith('linkamt:')) {
        const amt = parseTelegramAmountToken(cbData.slice(8));
        if (amt) {
          if (typeof cbMessageId === 'number') {
            await callTelegramApi(fetchFn, botToken, 'deleteMessage', {
              chat_id: cbChatId,
              message_id: cbMessageId,
            });
          }
          await createAndSendCheckoutLink(cbChatId, amt, '');
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `Đã tạo link ${formatVndPlain(amt)}`,
          });
          return c.json({ ok: true });
        }
      }

      if (cbData.startsWith('chksess:') || cbData.startsWith('cancelsess:')) {
        const isCancel = cbData.startsWith('cancelsess:');
        const sessId = cbData.slice(isCancel ? 11 : 8).trim();
        const sess = await c.env.DB.prepare(
          `SELECT * FROM payment_sessions WHERE id = ? AND workspace_id = ?`
        )
          .bind(sessId, bot.workspace_id)
          .first<PaymentSessionRow>();
        if (!sess) {
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: 'Không tìm thấy phiên thanh toán',
          });
          return c.json({ ok: true });
        }
        if (isCancel && (sess.status === 'pending' || sess.status === 'underpaid')) {
          const nowIso = new Date(nowMs).toISOString();
          await c.env.DB.prepare(
            `UPDATE payment_sessions SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?`
          )
            .bind(nowIso, nowIso, sess.id)
            .run();
          if (typeof cbMessageId === 'number') {
            await callTelegramApi(fetchFn, botToken, 'editMessageText', {
              chat_id: cbChatId,
              message_id: cbMessageId,
              parse_mode: 'HTML',
              text: `<i>Đã hủy link thanh toán <code>${escHtml(sess.order_code)}</code> (${formatVndPlain(sess.expected_amount)}).</i>`,
            });
          }
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: 'Đã hủy link',
          });
          return c.json({ ok: true });
        }
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
          text:
            sess.status === 'paid'
              ? `✓ ĐÃ THANH TOÁN ${formatVndPlain(sess.received_amount)}!`
              : `Trạng thái: ${sess.status.toUpperCase()} (${formatVndPlain(sess.received_amount)}/${formatVndPlain(sess.expected_amount)})`,
        });
        return c.json({ ok: true });
      }

      if (cbData.startsWith('debtok:')) {
        const debtId = cbData.slice(7).trim();
        await c.env.DB.prepare(
          `UPDATE telegram_debts SET status = 'settled', settled_at = ? WHERE id = ? AND workspace_id = ?`
        )
          .bind(new Date(nowMs).toISOString(), debtId, bot.workspace_id)
          .run()
          .catch(() => {});
        await editOrSendView(await buildDebtsView(c.env.DB, bot.workspace_id), '✓ Đã chốt xong khoản nợ');
        return c.json({ ok: true });
      }

      if (cbData.startsWith('debtqr:')) {
        const debtId = cbData.slice(7).trim();
        const debt = await c.env.DB.prepare(
          `SELECT * FROM telegram_debts WHERE id = ? AND workspace_id = ?`
        )
          .bind(debtId, bot.workspace_id)
          .first<TelegramDebtRow>()
          .catch(() => null);
        if (debt) {
          const note = sanitizeTransferNote(`${debt.person_name} ${debt.note}`, 40).toUpperCase();
          await sendVietQrToChat(cbChatId, debt.amount, note);
          await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `Đã tạo QR thu ${debt.person_name}`,
          });
          return c.json({ ok: true });
        }
      }

      if (cbData === 'exp:month' || cbData === 'exp:7d' || cbData === 'exp:all') {
        const range = cbData === 'exp:7d' ? '7d' : cbData === 'exp:all' ? 'all' : 'month';
        await exportCsvToChat(cbChatId, range);
        await callTelegramApi(fetchFn, botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Đã gửi file CSV',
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
      const view = await buildSuperHomeView(c.env.DB, bot, baseUrl, nowMs);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'chi' || cmd === 'thu') {
      const parts = argsText.split(/\s+/).filter(Boolean);
      const amount = parts[0] ? parseTelegramAmountToken(parts[0]) : null;
      if (!amount) {
        await replyText(
          cmd === 'chi'
            ? 'Ghi khoản chi: <code>/chi SỐ_TIỀN [NỘI_DUNG]</code>\nVD: <code>/chi 35k bún bò</code>'
            : 'Ghi khoản thu: <code>/thu SỐ_TIỀN [NỘI_DUNG]</code>\nVD: <code>/thu 200k bán đồ</code>'
        );
        return c.json({ ok: true });
      }
      await recordManualTransaction(chatId, cmd === 'chi' ? 'out' : 'in', amount, parts.slice(1).join(' '));
      return c.json({ ok: true });
    }

    if (cmd === 'split') {
      const parts = argsText.split(/\s+/).filter(Boolean);
      const total = parts[0] ? parseTelegramAmountToken(parts[0]) : null;
      const people = parts[1] ? Number.parseInt(parts[1], 10) : NaN;
      if (!total || !Number.isFinite(people) || people < 2 || people > 50) {
        const view = buildSplitPadView();
        await replyText(view.text, view.reply_markup);
        return c.json({ ok: true });
      }
      await sendSplitQrToChat(chatId, total, people, parts.slice(2).join(' '));
      return c.json({ ok: true });
    }

    if (cmd === 'link' || cmd === 'pay') {
      const parts = argsText.split(/\s+/).filter(Boolean);
      const amount = parts[0] ? parseTelegramAmountToken(parts[0]) : null;
      if (!amount) {
        const view = buildLinkPadView();
        await replyText(view.text, view.reply_markup);
        return c.json({ ok: true });
      }
      await createAndSendCheckoutLink(chatId, amount, parts.slice(1).join(' '));
      return c.json({ ok: true });
    }

    if (cmd === 'no' || cmd === 'debt') {
      if (!argsText) {
        const view = await buildDebtsView(c.env.DB, bot.workspace_id);
        await replyText(view.text, view.reply_markup);
        return c.json({ ok: true });
      }
      const parts = argsText.split(/\s+/).filter(Boolean);
      const rawName = parts[0] ?? '';
      const amount = parts[1] ? parseTelegramAmountToken(parts[1]) : null;
      if (!rawName || !amount) {
        await replyText(
          'Phải thu: <code>/no Nam 150k tiền cơm</code>\nPhải trả: <code>/no -Minh 200k tiền sân</code>'
        );
        return c.json({ ok: true });
      }
      const isPayable = rawName.startsWith('-');
      const personName = rawName.replace(/^-+/, '').trim().slice(0, 48) || 'Khách';
      const note = parts.slice(2).join(' ').trim().slice(0, 100);
      const debtId = `dbt_${randomHex(8)}`;
      await c.env.DB.prepare(
        `INSERT INTO telegram_debts (id, workspace_id, kind, person_name, amount, note, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`
      )
        .bind(
          debtId,
          bot.workspace_id,
          isPayable ? 'payable' : 'receivable',
          personName,
          amount,
          note,
          new Date(nowMs).toISOString()
        )
        .run();

      const btnRow: TgInlineButton[] = [];
      if (!isPayable) {
        btnRow.push({
          text: 'Tạo QR thu',
          callback_data: `debtqr:${debtId}`,
          style: 'primary',
          icon_custom_emoji_id: TG_BTN_ICON.QR,
        });
      }
      btnRow.push({
        text: 'Đã xong',
        callback_data: `debtok:${debtId}`,
        style: 'success',
        icon_custom_emoji_id: TG_BTN_ICON.CONFIRM,
      });

      await replyText(
        [
          `${isPayable ? TG_EMOJI.OUTFLOW : TG_EMOJI.INFLOW} <b>${isPayable ? 'Phải trả' : 'Phải thu'}</b>  |  ${escHtml(personName)}: <b>${formatVndPlain(amount)}</b>`,
          ...(note ? [`${TG_EMOJI.NOTE} <code>${escHtml(note)}</code>`] : []),
        ].join('\n'),
        {
          inline_keyboard: [
            btnRow,
            [
              { text: 'Sổ nợ', callback_data: 'cmd:debts', icon_custom_emoji_id: TG_BTN_ICON.BOOK },
              { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
            ],
          ],
        }
      );
      return c.json({ ok: true });
    }

    if (cmd === 'budget') {
      const arg = argsText.trim().toLowerCase();
      if (arg) {
        const nextBudget =
          arg === 'off' || arg === 'tat' || arg === '0' ? 0 : parseTelegramAmountToken(arg);
        if (nextBudget !== null) {
          await c.env.DB.prepare(
            `UPDATE telegram_bots SET monthly_budget_vnd = ?, updated_at = ? WHERE id = ?`
          )
            .bind(nextBudget, new Date(nowMs).toISOString(), bot.id)
            .run();
          const updatedBot: TelegramBotRow = { ...bot, monthly_budget_vnd: nextBudget };
          const view = await buildBudgetView(c.env.DB, updatedBot, nowMs);
          await replyText(view.text, view.reply_markup);
          return c.json({ ok: true });
        }
      }
      const view = await buildBudgetView(c.env.DB, bot, nowMs);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'month') {
      const view = await buildMonthlyStatsView(c.env.DB, bot, nowMs);
      await replyText(view.text, view.reply_markup);
      return c.json({ ok: true });
    }

    if (cmd === 'export') {
      const arg = argsText.trim().toLowerCase();
      const range: 'month' | '7d' | 'all' =
        arg === '7d' || arg === 'week' ? '7d' : arg === 'all' ? 'all' : 'month';
      await exportCsvToChat(chatId, range);
      return c.json({ ok: true });
    }

    if (cmd === 'calc') {
      if (!argsText) {
        await replyText(
          'Máy tính tiền nhanh: <code>/calc 125k * 3 + 40k</code> hoặc <code>/calc 1.5tr / 4</code>'
        );
        return c.json({ ok: true });
      }
      const res = evaluateVndExpression(argsText);
      if (res === null) {
        await replyText(`Không tính được biểu thức <code>${escHtml(argsText)}</code>.`);
        return c.json({ ok: true });
      }
      const absVal = Math.abs(res);
      const kb: TgInlineButton[][] = [];
      if (absVal >= 1_000 && absVal <= MAX_QR_AMOUNT_VND) {
        kb.push([
          {
            text: `Tạo QR ${formatVndPlain(absVal)}`,
            callback_data: `qramt:${absVal}`,
            style: 'success',
            icon_custom_emoji_id: TG_BTN_ICON.QR,
          },
          {
            text: 'Ghi chi',
            callback_data: `quickchi:${absVal}`,
            style: 'danger',
            icon_custom_emoji_id: TG_BTN_ICON.OUTFLOW,
          },
        ]);
      }
      kb.push([
        { text: 'Menu', callback_data: 'cmd:home', icon_custom_emoji_id: TG_BTN_ICON.HOME },
      ]);
      await replyText(
        `${TG_EMOJI.CALC} <code>${escHtml(argsText)}</code>\n${TG_EMOJI.MONEY} = <b>${formatVndPlain(res)}</b>`,
        { inline_keyboard: kb }
      );
      return c.json({ ok: true });
    }

    if (cmd === 'sys') {
      const view = await buildSystemView(c.env.DB, bot, baseUrl);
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

    const helpView = await buildSuperHomeView(c.env.DB, bot, baseUrl, nowMs);
    await replyText(`Không có lệnh <code>/${escHtml(cmd)}</code>.\n\n${helpView.text}`, helpView.reply_markup);
    return c.json({ ok: true });
  });

  return { management, webhook };
}
