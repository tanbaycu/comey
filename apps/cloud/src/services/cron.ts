import { decryptSecret, expireSessionIfPastDeadline } from '@comey/core';
import {
  rowToPaymentSession,
  type PaymentSessionRow,
  type TelegramBotRow,
} from '../db/types.js';
import type { Env } from '../env.js';
import { isSandboxWebhookUrl } from '../security/urlGuard.js';
import {
  getVnClockInfo,
  renderProgressBar,
  stripCustomEmojisFromPayload,
  TG_BTN_ICON,
  TG_EMOJI,
} from './telegramSuperBot.js';
import {
  createAndScheduleDelivery,
  processPendingWebhookRetries,
} from './webhookDelivery.js';

export interface MaintenanceSummary {
  retriedWebhooks: number;
  expiredSessions: number;
  purgedQuarantine: number;
  purgedAuthSessions: number;
  sentDailyDigests?: number;
}

export async function runScheduledMaintenance(
  env: Env,
  options?: { nowMs?: number; fetchImpl?: typeof fetch; forceCleanup?: boolean }
): Promise<MaintenanceSummary> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // 1. Retry pending/retrying webhook deliveries
  const retriedWebhooks = await processPendingWebhookRetries(env, {
    nowMs,
    limit: 25,
    fetchImpl: options?.fetchImpl,
  });

  // 2. Expire overdue pending/underpaid payment sessions
  const overdueSessions = await env.DB.prepare(
    `SELECT * FROM payment_sessions
     WHERE status IN ('pending', 'underpaid') AND expires_at <= ?
     ORDER BY expires_at ASC
     LIMIT 50`
  )
    .bind(nowIso)
    .all<PaymentSessionRow>();

  let expiredSessions = 0;
  for (const row of overdueSessions.results) {
    const coreSession = rowToPaymentSession(row);
    const check = expireSessionIfPastDeadline(coreSession, nowMs);
    if (!check.expired) continue;

    const updateRes = await env.DB.prepare(
      `UPDATE payment_sessions
       SET status = 'expired', updated_at = ?
       WHERE id = ? AND status IN ('pending', 'underpaid')`
    )
      .bind(nowIso, row.id)
      .run();

    if ((updateRes.meta?.changes ?? 0) > 0) {
      expiredSessions++;
      const isTestSession = row.is_test === 1;
      if (
        row.webhook_url &&
        row.webhook_secret_enc &&
        (!isTestSession || isSandboxWebhookUrl(row.webhook_url))
      ) {
        await createAndScheduleDelivery(
          env,
          undefined,
          {
            workspaceId: row.workspace_id,
            eventType: 'session.expired',
            targetUrl: row.webhook_url,
            webhookSecretEnc: row.webhook_secret_enc,
            isTest: isTestSession,
            sessionId: row.id,
            data: { session: check.session },
          },
          {
            sync: true,
            fetchImpl: options?.fetchImpl,
            nowMs,
          }
        );
      }
    }
  }

  // PERF-H4: Run heavy table cleanup hourly (minute 0 UTC) or when explicitly forced
  const shouldRunCleanup =
    options?.forceCleanup === true || new Date(nowMs).getUTCMinutes() === 0;

  let purgedQuarantine = 0;
  let purgedAuthSessions = 0;

  if (shouldRunCleanup) {
    // 3. Enforce 72h Privacy-First Quarantine TTL
    const qDel = await env.DB.prepare(`DELETE FROM quarantine_emails WHERE expires_at <= ?`)
      .bind(nowIso)
      .run();
    purgedQuarantine = qDel.meta?.changes ?? 0;

    // 4. Clean expired auth sessions, rate limit buckets & 90d audit logs
    const sDel = await env.DB.prepare(`DELETE FROM auth_sessions WHERE expires_at <= ?`)
      .bind(nowIso)
      .run();
    purgedAuthSessions = sDel.meta?.changes ?? 0;

    await env.DB.prepare(`DELETE FROM rate_limits WHERE reset_at <= ?`)
      .bind(nowIso)
      .run()
      .catch(() => {});

    const auditCutoffIso = new Date(nowMs - 90 * 24 * 3600 * 1000).toISOString();
    await env.DB.prepare(`DELETE FROM audit_logs WHERE created_at <= ?`)
      .bind(auditCutoffIso)
      .run()
      .catch(() => {});

    const apiLogCutoffIso = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
    await env.DB.prepare(`DELETE FROM api_request_logs WHERE created_at <= ?`)
      .bind(apiLogCutoffIso)
      .run()
      .catch(() => {});

    await env.DB.prepare(`DELETE FROM telegram_qr_messages WHERE expires_at <= ?`)
      .bind(nowIso)
      .run()
      .catch(() => {});
  }

  // 5. Automated 22:00 GMT+7 Daily Cashflow Digest for enabled Telegram Bots
  let sentDailyDigests = 0;
  const vnClock = getVnClockInfo(nowMs);
  if (vnClock.hour === 22) {
    const dueBots = await env.DB.prepare(
      `SELECT * FROM telegram_bots
       WHERE enabled = 1
         AND daily_digest_enabled = 1
         AND allowed_chat_ids IS NOT NULL
         AND (last_digest_date IS NULL OR last_digest_date != ?)
       LIMIT 20`
    )
      .bind(vnClock.dateKey)
      .all<TelegramBotRow>()
      .catch(() => ({ results: [] as TelegramBotRow[] }));

    const tgFetch = options?.fetchImpl ?? globalThis.fetch;
    const fmtVnd = (n: number) => `${Math.round(n).toLocaleString('vi-VN')} đ`;

    for (const bot of dueBots.results) {
      const claim = await env.DB.prepare(
        `UPDATE telegram_bots
         SET last_digest_date = ?
         WHERE id = ? AND (last_digest_date IS NULL OR last_digest_date != ?)`
      )
        .bind(vnClock.dateKey, bot.id, vnClock.dateKey)
        .run()
        .catch(() => null);
      if ((claim?.meta?.changes ?? 0) === 0) continue;

      const [dayIn, dayOut, monthOut] = await Promise.all([
        env.DB.prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
           FROM transactions
           WHERE workspace_id = ? AND direction = 'in' AND is_test = 0 AND created_at >= ?`
        )
          .bind(bot.workspace_id, vnClock.dayStartUtcIso)
          .first<{ total: number; cnt: number }>(),
        env.DB.prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
           FROM transactions
           WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
        )
          .bind(bot.workspace_id, vnClock.dayStartUtcIso)
          .first<{ total: number; cnt: number }>(),
        env.DB.prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total
           FROM transactions
           WHERE workspace_id = ? AND direction = 'out' AND is_test = 0 AND created_at >= ?`
        )
          .bind(bot.workspace_id, vnClock.monthStartUtcIso)
          .first<{ total: number }>(),
      ]);

      const inAmt = Number(dayIn?.total ?? 0);
      const inCnt = Number(dayIn?.cnt ?? 0);
      const outAmt = Number(dayOut?.total ?? 0);
      const outCnt = Number(dayOut?.cnt ?? 0);
      if (inCnt + outCnt === 0) continue;

      const net = inAmt - outAmt;
      const lines = [
        `${TG_EMOJI.CALENDAR} <b>Tổng kết ngày ${vnClock.dateKey}</b>`,
        '',
        `${TG_EMOJI.INFLOW} Thu: <b>+${fmtVnd(inAmt)}</b> (${inCnt} GD)`,
        `${TG_EMOJI.OUTFLOW} Chi: <b>-${fmtVnd(outAmt)}</b> (${outCnt} GD)`,
        `${TG_EMOJI.MONEY} Ròng: <b>${net >= 0 ? '+' : ''}${fmtVnd(net)}</b>`,
      ];

      const budget = Number(bot.monthly_budget_vnd ?? 0);
      if (budget > 0) {
        const mOut = Number(monthOut?.total ?? 0);
        const pct = Math.round((mOut / budget) * 100);
        lines.push(`${TG_EMOJI.TARGET} Hạn mức T${vnClock.month}: <code>${renderProgressBar(mOut / budget)}</code> <b>${pct}%</b>`);
      }

      try {
        const botToken = await decryptSecret(bot.bot_token_enc, env.MASTER_ENCRYPTION_KEY);
        const chatIds = (bot.allowed_chat_ids || '')
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter((s) => /^-?\d{4,24}$/.test(s));
        for (const chatId of chatIds) {
          const payload: Record<string, unknown> = {
            chat_id: chatId,
            parse_mode: 'HTML',
            text: lines.join('\n'),
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: 'Báo cáo tháng',
                    callback_data: 'cmd:stats:month',
                    style: 'primary',
                    icon_custom_emoji_id: TG_BTN_ICON.STATS,
                  },
                  {
                    text: 'Menu',
                    callback_data: 'cmd:home',
                    icon_custom_emoji_id: TG_BTN_ICON.HOME,
                  },
                ],
              ],
            },
          };
          const resp = await tgFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'Comey-Telegram-Bot/1.0',
            },
            body: JSON.stringify(payload),
          });
          if (resp.status === 400) {
            await tgFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'Comey-Telegram-Bot/1.0',
              },
              body: JSON.stringify(stripCustomEmojisFromPayload(payload)),
            });
          }
          sentDailyDigests++;
        }
      } catch {
        // Best-effort digest delivery
      }
    }
  }

  return {
    retriedWebhooks,
    expiredSessions,
    purgedQuarantine,
    purgedAuthSessions,
    sentDailyDigests,
  };
}
