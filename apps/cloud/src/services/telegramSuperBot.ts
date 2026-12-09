import {
  extractCleanTransferMemo,
  extractCounterpartyFromContent,
  formatVnDateTimeString,
  stripTelegramCustomEmojis,
} from '@comey/core';
import type { TransactionRow } from '../db/types.js';

export function tgEmoji(id: string, fallback: string): string {
  return `<tg-emoji emoji-id="${id}">${fallback}</tg-emoji>`;
}

/** Verified in-text Telegram Custom Emojis (`RestrictedEmoji` & `NewsEmoji`). */
export const TG_EMOJI = {
  BRAND: tgEmoji('5471952986970267163', '💎'),
  INFLOW: tgEmoji('5397916757333654639', '➕'),
  OUTFLOW: tgEmoji('5229113891081956317', '➖'),
  MONEY: tgEmoji('5375296873982604963', '💰'),
  CASH: tgEmoji('5409048419211682843', '💵'),
  BANK: tgEmoji('5264895611517300926', '🏦'),
  QR: tgEmoji('5406809207947142040', '📲'),
  STATS: tgEmoji('5431577498364158238', '📊'),
  CHART_UP: tgEmoji('5373001317042101552', '📈'),
  CHART_DOWN: tgEmoji('5361748661640372834', '📉'),
  BOLT: tgEmoji('5431449001532594346', '⚡️'),
  LINK: tgEmoji('5375129357373165375', '🔗'),
  GLOBE: tgEmoji('5447410659077661506', '🌐'),
  NOTE: tgEmoji('5334882760735598374', '📝'),
  TARGET: tgEmoji('5350460637182993292', '🎯'),
  DOWNLOAD: tgEmoji('5433811242135331842', '📥'),
  SEARCH: tgEmoji('5188217332748527444', '🔍'),
  CALC: tgEmoji('5472404950673791399', '🧮'),
  SHIELD: tgEmoji('5251203410396458957', '🛡'),
  CHECK: tgEmoji('5427009714745517609', '✅'),
  WARNING: tgEmoji('5447644880824181073', '⚠️'),
  TIMER: tgEmoji('5451732530048802485', '⏳'),
  USER: tgEmoji('5373012449597335010', '👤'),
  USERS: tgEmoji('5372926953978341366', '👥'),
  ID_BADGE: tgEmoji('5422683699130933153', '🪪'),
  CALENDAR: tgEmoji('5413879192267805083', '🗓'),
  BELL_ON: tgEmoji('5242628160297641831', '🔔'),
  BELL_OFF: tgEmoji('5244807637157029775', '🔕'),
  SYNC: tgEmoji('5375338737028841420', '🔄'),
} as const;

/** Verified inline keyboard button custom emoji IDs (`TgAndroidIcons`, `tgmacicons`, `RestrictedEmoji`). */
export const TG_BTN_ICON = {
  CARD: '5967548335542767952',
  QR: '5931250188239770853',
  BOLT: '5843553939672274145',
  STATS: '5877485980901971030',
  LINK: '5877465816030515018',
  USERS: '5915556996215476302',
  BOOK: '5897850551156084824',
  TARGET: '5350460637182993292',
  DOWNLOAD: '5877307202888273539',
  SHIELD: '5926783847453692661',
  HOME: '5807868868886009920',
  REFRESH: '5260687119092817530',
  CONFIRM: '5920052658743283381',
  TRASH: '5258130763148172425',
  CLOSE: '5258226313285607065',
  EXTERNAL: '5884343982816759327',
  BELL_ON: '5909201569898827582',
  BELL_OFF: '5909123362839335003',
  CALENDAR: '5967412305338568701',
  BANK: '5264895611517300926',
  OUTFLOW: '5877540355187937244',
  PENDING: '5258419835922030550',
} as const;

export function stripCustomEmojisFromPayload(
  payload: Record<string, unknown>,
  options?: { buttonsOnly?: boolean }
): Record<string, unknown> {
  const buttonsOnly = options?.buttonsOnly === true;
  const next: Record<string, unknown> = { ...payload };

  if (!buttonsOnly) {
    if (typeof next.text === 'string') {
      next.text = stripTelegramCustomEmojis(next.text);
    }
    if (typeof next.caption === 'string') {
      next.caption = stripTelegramCustomEmojis(next.caption);
    }
    if (next.media && typeof next.media === 'object' && !Array.isArray(next.media)) {
      const mediaObj = { ...(next.media as Record<string, unknown>) };
      if (typeof mediaObj.caption === 'string') {
        mediaObj.caption = stripTelegramCustomEmojis(mediaObj.caption);
      }
      next.media = mediaObj;
    }
  }

  if (
    next.reply_markup &&
    typeof next.reply_markup === 'object' &&
    !Array.isArray(next.reply_markup)
  ) {
    const markup = { ...(next.reply_markup as Record<string, unknown>) };
    if (Array.isArray(markup.inline_keyboard)) {
      markup.inline_keyboard = markup.inline_keyboard.map((row) =>
        Array.isArray(row)
          ? row.map((btn) => {
              if (!btn || typeof btn !== 'object') return btn;
              const { icon_custom_emoji_id: _omitted, ...rest } = btn as Record<string, unknown>;
              return rest;
            })
          : row
      );
    }
    next.reply_markup = markup;
  }

  return next;
}

const VN_OFFSET_MS = 7 * 3600 * 1000;
const MAX_CALC_RESULT = 1_000_000_000_000;

export interface VnClockInfo {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  dateKey: string; // YYYY-MM-DD
  monthLabel: string; // MM/YYYY
  timeLabel: string; // HH:mm
  daysInMonth: number;
  daysRemainingInMonth: number;
  dayStartUtcIso: string;
  monthStartUtcIso: string;
}

export function getVnClockInfo(nowMs: number): VnClockInfo {
  const shifted = new Date(nowMs + VN_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();

  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const mi = String(minute).padStart(2, '0');

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const daysRemainingInMonth = Math.max(1, daysInMonth - day + 1);

  const dayStartMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - VN_OFFSET_MS;
  const monthStartMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0) - VN_OFFSET_MS;

  return {
    year,
    month,
    day,
    hour,
    minute,
    dateKey: `${year}-${mm}-${dd}`,
    monthLabel: `${mm}/${year}`,
    timeLabel: `${hh}:${mi}`,
    daysInMonth,
    daysRemainingInMonth,
    dayStartUtcIso: new Date(dayStartMs).toISOString(),
    monthStartUtcIso: new Date(monthStartMs).toISOString(),
  };
}

export function renderProgressBar(ratio: number, width = 10): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(clamped * width);
  return '▓'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

function parseCalcNumberToken(raw: string): number | null {
  const s = raw.trim().toLowerCase().replace(/,/g, '');
  if (!s) return null;

  const trCompact = /^(\d+)tr(\d+)?$/.exec(s);
  if (trCompact) {
    const whole = Number(trCompact[1]);
    const fracStr = trCompact[2] ?? '';
    const frac = fracStr ? Number(`0.${fracStr}`) : 0;
    const val = (whole + frac) * 1_000_000;
    return Number.isFinite(val) ? val : null;
  }

  const unitMatch = /^(\d+(?:\.\d+)?)(k|m|tr|%)$/.exec(s);
  if (unitMatch) {
    const num = Number(unitMatch[1]);
    const unit = unitMatch[2];
    const mult =
      unit === 'k' ? 1_000 : unit === 'm' || unit === 'tr' ? 1_000_000 : 0.01;
    const val = num * mult;
    return Number.isFinite(val) ? val : null;
  }

  // Handle dot thousand separators like "80.000" or "1.250.000"
  if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) {
    const val = Number(s.replace(/\./g, ''));
    return Number.isFinite(val) ? val : null;
  }

  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const val = Number(s);
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

/**
 * Pure, CSP-safe shunting-yard arithmetic evaluator supporting Vietnamese VND shorthand
 * (e.g. "125k * 3 + 40k", "1.5tr / 4", "200k * 10%", "(80k + 45k) * 2").
 */
export function evaluateVndExpression(rawExpr: string): number | null {
  const normalized = String(rawExpr || '')
    .trim()
    .replace(/[×xX](?=\s*[\d(])/g, '*')
    .replace(/[÷:]/g, '/')
    .replace(/,/g, '')
    .slice(0, 120);
  if (!normalized) return null;

  type Token = { type: 'num'; value: number } | { type: 'op'; op: string };
  const tokens: Token[] = [];
  const tokenRe =
    /\s*(?:(\d+(?:(?:\.\d{3})+(?!\d)|(?:\.\d+)?)?(?:tr\d*|k|m|%)?)|([+\-*/()]))/gi;

  let cursor = 0;
  while (cursor < normalized.length) {
    tokenRe.lastIndex = cursor;
    const m = tokenRe.exec(normalized);
    if (!m || m.index !== cursor) return null;
    cursor = tokenRe.lastIndex;

    if (m[1]) {
      const val = parseCalcNumberToken(m[1]);
      if (val === null) return null;
      tokens.push({ type: 'num', value: val });
    } else if (m[2]) {
      const op = m[2];
      // Support unary minus at expression start or after '(' or another operator
      if (
        op === '-' &&
        (tokens.length === 0 ||
          (tokens[tokens.length - 1]?.type === 'op' &&
            (tokens[tokens.length - 1] as { type: 'op'; op: string }).op !== ')'))
      ) {
        tokens.push({ type: 'num', value: 0 });
      }
      tokens.push({ type: 'op', op });
    }
  }

  if (tokens.length === 0) return null;

  const prec: Record<string, number> = { '+': 1, '-': 1, '*': 2, '/': 2 };
  const output: Token[] = [];
  const ops: string[] = [];

  for (const tok of tokens) {
    if (tok.type === 'num') {
      output.push(tok);
    } else if (tok.op === '(') {
      ops.push('(');
    } else if (tok.op === ')') {
      while (ops.length > 0 && ops[ops.length - 1] !== '(') {
        output.push({ type: 'op', op: ops.pop()! });
      }
      if (ops.pop() !== '(') return null;
    } else {
      const p = prec[tok.op] ?? 0;
      while (
        ops.length > 0 &&
        ops[ops.length - 1] !== '(' &&
        (prec[ops[ops.length - 1]!] ?? 0) >= p
      ) {
        output.push({ type: 'op', op: ops.pop()! });
      }
      ops.push(tok.op);
    }
  }

  while (ops.length > 0) {
    const top = ops.pop()!;
    if (top === '(' || top === ')') return null;
    output.push({ type: 'op', op: top });
  }

  const stack: number[] = [];
  for (const tok of output) {
    if (tok.type === 'num') {
      stack.push(tok.value);
    } else {
      if (stack.length < 2) return null;
      const b = stack.pop()!;
      const a = stack.pop()!;
      let res: number;
      if (tok.op === '+') res = a + b;
      else if (tok.op === '-') res = a - b;
      else if (tok.op === '*') res = a * b;
      else if (tok.op === '/') {
        if (b === 0) return null;
        res = a / b;
      } else {
        return null;
      }
      if (!Number.isFinite(res) || Math.abs(res) > MAX_CALC_RESULT) return null;
      stack.push(res);
    }
  }

  if (stack.length !== 1) return null;
  const finalVal = Math.round(stack[0]!);
  return Number.isSafeInteger(finalVal) ? finalVal : null;
}

function escapeCsvCell(raw: string | number | null | undefined, isNumeric = false): string {
  const s = raw === null || raw === undefined ? '' : String(raw);
  const safe =
    !isNumeric && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildTransactionsCsv(rows: TransactionRow[]): string {
  const header = [
    'Thời gian (GMT+7)',
    'Loại',
    'Số tiền (VND)',
    'Ngân hàng',
    'STK Chuyển',
    'Người Chuyển',
    'NH Chuyển',
    'STK Nhận',
    'Người Nhận',
    'Nội dung',
    'Mã GD',
    'Mã Đơn',
    'Nguồn',
  ];

  const lines: string[] = [header.map((c) => escapeCsvCell(c)).join(',')];

  for (const row of rows) {
    const isOut = row.direction === 'out';
    const parsed = extractCounterpartyFromContent(row.content);
    const signedAmt = isOut ? -row.amount : row.amount;

    const senderAcc = isOut
      ? row.sender_account || row.account_number || ''
      : row.sender_account || parsed.senderAccount || '';
    const senderName = row.sender_name || parsed.senderName || '';
    const senderBank = isOut ? row.bank_code : row.sender_bank || '';

    const receiverAcc = isOut
      ? row.receiver_account || parsed.receiverAccount || ''
      : row.receiver_account || row.account_number || parsed.receiverAccount || '';
    const receiverName = row.receiver_name || parsed.receiverName || '';

    const memo = extractCleanTransferMemo(row.content) || row.content;

    lines.push(
      [
        escapeCsvCell(formatVnDateTimeString(row.occurred_at || row.created_at)),
        escapeCsvCell(isOut ? 'Tiền ra' : 'Tiền vào'),
        escapeCsvCell(signedAmt, true),
        escapeCsvCell(row.bank_code),
        escapeCsvCell(senderAcc),
        escapeCsvCell(senderName),
        escapeCsvCell(senderBank),
        escapeCsvCell(receiverAcc),
        escapeCsvCell(receiverName),
        escapeCsvCell(memo),
        escapeCsvCell(row.bank_tx_id),
        escapeCsvCell(row.matched_order_code || ''),
        escapeCsvCell(row.source),
      ].join(',')
    );
  }

  return '\uFEFF' + lines.join('\r\n');
}

export async function sendTelegramDocument(
  fetchFn: typeof fetch,
  botToken: string,
  params: {
    chatId: string;
    filename: string;
    content: string;
    mimeType: string;
    caption?: string;
    replyMarkup?: Record<string, unknown>;
  }
): Promise<{ ok: boolean; status: number; description?: string }> {
  const postOnce = async (caption?: string, replyMarkup?: Record<string, unknown>) => {
    const form = new FormData();
    form.append('chat_id', params.chatId);
    if (caption) {
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
    }
    if (replyMarkup) {
      form.append('reply_markup', JSON.stringify(replyMarkup));
    }
    const blob = new Blob([params.content], { type: params.mimeType });
    form.append('document', blob, params.filename);

    const resp = await fetchFn(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: 'POST',
      headers: {
        'User-Agent': 'Comey-Telegram-Bot/1.0',
      },
      body: form,
    });
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
    } | null;
    return {
      ok: resp.ok && data?.ok === true,
      status: resp.status,
      description: data?.description,
    };
  };

  try {
    const first = await postOnce(params.caption, params.replyMarkup);
    if (!first.ok && first.status === 400 && params.caption?.includes('<tg-emoji')) {
      const strippedMarkup = params.replyMarkup
        ? (stripCustomEmojisFromPayload({ reply_markup: params.replyMarkup }).reply_markup as
            | Record<string, unknown>
            | undefined)
        : undefined;
      return await postOnce(stripTelegramCustomEmojis(params.caption), strippedMarkup);
    }
    return first;
  } catch (err) {
    return {
      ok: false,
      status: 0,
      description: err instanceof Error ? err.message : 'Telegram document upload error',
    };
  }
}
