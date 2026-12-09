import { BANK_CATALOG } from '../banks/catalog.js';
import { extractDomain } from '../security/emailAuth.js';
import type {
  BankEmailParser,
  BankParseOptions,
  ParseResult,
  RawEmailInput,
} from '../types.js';
import {
  extractFieldAfterLabel,
  htmlToStructuredLines,
  parseVietnameseDateTime,
} from './htmlUtils.js';
import {
  buildDeterministicTxId,
  extractAccountToken,
  extractCounterpartyFromContent,
  isOutgoingAmountText,
  matchesAccountNumber,
  parseStrictIncomingVndAmount,
  parseStrictOutgoingVndAmount,
} from './common.js';

function stripTrailingEmailFooter(content: string): string {
  const c = String(content || '').trim();
  if (/^(?:Cảm ơn bạn|Thân mến|Phí giao dịch|Ngày giờ giao dịch|Mã giao dịch|Thông tin)/i.test(c)) {
    return '';
  }
  return c.replace(/\s*Cảm ơn bạn đã sử dụng dịch vụ[\s\S]*$/i, '').trim();
}

function isLikelyTransactionNotification(lines: string[], subject?: string): boolean {
  const combined = `${subject || ''}\n${lines.join('\n')}`;
  return /biến động số dư|thông báo giao dịch|số tiền|tài khoản nhận|tài khoản nguồn|tài khoản trích nợ|mã giao dịch|thanh toán/i.test(
    combined
  );
}

function parseCakeLines(
  lines: string[],
  email: RawEmailInput,
  expectedAccountNo?: string,
  options?: BankParseOptions
): ParseResult {
  let cachedJoinedText: string | null = null;
  const getJoinedText = (): string => {
    if (cachedJoinedText === null) {
      cachedJoinedText = lines.join('\n');
    }
    return cachedJoinedText;
  };

  let amountRaw = extractFieldAfterLabel(lines, 'Số tiền');
  if (!amountRaw) {
    const fallbackAmt = getJoinedText().match(
      /Số tiền[\s\t:]*([+-]?\s*\d[\d.,]*\s*(?:đ|₫|VND)?)/i
    );
    if (fallbackAmt?.[1]) amountRaw = fallbackAmt[1];
  }

  if (!amountRaw) {
    const likelyTx = isLikelyTransactionNotification(lines, email.subject);
    return {
      ok: false,
      ignored: !likelyTx,
      quarantine: likelyTx,
      reason: likelyTx
        ? 'Cake transaction email missing Số tiền field'
        : 'Non-transaction email from cake.vn',
      debugLines: lines.slice(0, 12),
    };
  }

  const trimmedAmt = amountRaw.trim();
  const isOutgoing = trimmedAmt.charAt(0) === '-' || isOutgoingAmountText(trimmedAmt);
  if (isOutgoing && !options?.includeOutgoing) {
    return {
      ok: false,
      ignored: true,
      outgoing: true,
      quarantine: false,
      reason: `Outgoing transfer ignored (${amountRaw})`,
    };
  }
  if (!isOutgoing && trimmedAmt.charAt(0) !== '+') {
    return {
      ok: false,
      quarantine: true,
      reason: `Amount does not start with '+' (${amountRaw})`,
      debugLines: lines.slice(0, 12),
    };
  }

  const transferAmount = isOutgoing
    ? parseStrictOutgoingVndAmount(trimmedAmt)
    : parseStrictIncomingVndAmount(trimmedAmt);
  if (transferAmount === null) {
    return {
      ok: false,
      quarantine: true,
      reason: `Invalid transfer amount (${amountRaw})`,
      debugLines: lines.slice(0, 12),
    };
  }

  const accountLabelPattern = isOutgoing
    ? 'Tài khoản nguồn|Tài khoản trích nợ|Tài khoản ghi nợ|Tài khoản chuyển|Từ tài khoản|Số tài khoản|Tài khoản|Tài khoản nhận'
    : 'Tài khoản nhận|Tài khoản thụ hưởng|Số tài khoản nhận';

  let accountFieldRaw = extractFieldAfterLabel(lines, accountLabelPattern);
  if (!accountFieldRaw) {
    const fallbackAcc = getJoinedText().match(
      new RegExp(`(?:${accountLabelPattern})[\\s\\t:]*([^\\n]+)`, 'i')
    );
    if (fallbackAcc?.[1]) accountFieldRaw = fallbackAcc[1].trim();
  }

  const accountToken = extractAccountToken(accountFieldRaw);
  const cleanAccountDigits = accountToken.replace(/\D/g, '');
  if (!accountToken || !cleanAccountDigits) {
    return {
      ok: false,
      quarantine: true,
      reason: isOutgoing ? 'Missing source account number' : 'Missing receiver account number',
      debugLines: lines.slice(0, 12),
    };
  }

  const cleanExpected = String(expectedAccountNo || '').replace(/\D/g, '');
  if (cleanExpected && !matchesAccountNumber(accountToken, cleanExpected)) {
    return {
      ok: false,
      ignored: true,
      quarantine: false,
      reason: `Account mismatch (got ${accountToken}, expected ${cleanExpected})`,
    };
  }

  const txDateRaw = extractFieldAfterLabel(lines, 'Ngày giờ giao dịch|Thời gian giao dịch');
  const occurredAt = parseVietnameseDateTime(txDateRaw, email.date);

  const counterpartyName = isOutgoing
    ? extractFieldAfterLabel(
        lines,
        'Tên người nhận|Người nhận|Tên người thụ hưởng|Người thụ hưởng|Đơn vị chấp nhận thẻ|Nhà cung cấp|Tên người chuyển'
      )
    : extractFieldAfterLabel(lines, 'Tên người chuyển');
  const counterpartyBank = isOutgoing
    ? extractFieldAfterLabel(lines, 'Ngân hàng nhận|Ngân hàng thụ hưởng|Ngân hàng chuyển')
    : extractFieldAfterLabel(lines, 'Ngân hàng chuyển');

  let contentRaw = extractFieldAfterLabel(lines, 'Nội dung giao dịch|Mô tả giao dịch|Diễn giải');
  if (!contentRaw) {
    const fallbackContent = getJoinedText().match(
      /(?:Nội dung giao dịch|Mô tả giao dịch|Diễn giải)[\s\t:]+([^\n]+)/i
    );
    if (fallbackContent?.[1]) contentRaw = fallbackContent[1];
  }
  const content = stripTrailingEmailFooter(contentRaw);
  const contentParties = extractCounterpartyFromContent(content);

  let txIdRaw = extractFieldAfterLabel(lines, 'Mã giao dịch');
  if (!txIdRaw) {
    const fallbackTx = getJoinedText().match(/Mã giao dịch[\s\t:]*([A-Za-z0-9_-]{4,})/i);
    if (fallbackTx?.[1]) txIdRaw = fallbackTx[1];
  }
  let txId = String(txIdRaw || '').replace(/[^\w-]/g, '');
  if (!txId || txId.length < 4) {
    if (isOutgoing) {
      txId = buildDeterministicTxId(
        BANK_CATALOG.CAKE.code,
        transferAmount,
        occurredAt,
        content || email.messageId || ''
      );
    } else {
      return {
        ok: false,
        quarantine: true,
        reason: `Missing or invalid Mã giao dịch (${txIdRaw})`,
        debugLines: lines.slice(0, 12),
      };
    }
  }

  const ourAccountNumber = cleanExpected || cleanAccountDigits;
  const rawSenderAccField = !isOutgoing
    ? extractFieldAfterLabel(
        lines,
        'Tài khoản chuyển|Số tài khoản chuyển|Tài khoản người chuyển|STK người chuyển|Tài khoản nguồn|Từ tài khoản'
      )
    : '';
  const extractedSenderAcc = rawSenderAccField ? extractAccountToken(rawSenderAccField) : '';

  const rawReceiverAccField = isOutgoing
    ? extractFieldAfterLabel(
        lines,
        'Tài khoản nhận|Tài khoản thụ hưởng|Số tài khoản nhận|STK người nhận|Tài khoản ghi có|Đến tài khoản'
      )
    : '';
  const extractedReceiverAcc = rawReceiverAccField ? extractAccountToken(rawReceiverAccField) : '';

  const explicitReceiverName = !isOutgoing
    ? extractFieldAfterLabel(lines, 'Tên người nhận|Người nhận|Chủ tài khoản nhận')
    : '';

  const senderAccount = isOutgoing
    ? ourAccountNumber
    : extractedSenderAcc || contentParties.senderAccount || undefined;
  const receiverAccount = isOutgoing
    ? (extractedReceiverAcc && extractedReceiverAcc !== ourAccountNumber
        ? extractedReceiverAcc
        : undefined) ||
      contentParties.receiverAccount ||
      undefined
    : ourAccountNumber;
  const resolvedSenderName = isOutgoing
    ? counterpartyName || contentParties.receiverName || undefined
    : counterpartyName || contentParties.senderName || undefined;
  const resolvedSenderBank = isOutgoing
    ? counterpartyBank || contentParties.receiverBank || undefined
    : counterpartyBank || undefined;
  const resolvedReceiverName = isOutgoing
    ? counterpartyName || contentParties.receiverName || undefined
    : explicitReceiverName || contentParties.receiverName || undefined;
  const resolvedReceiverBank = isOutgoing
    ? counterpartyBank || contentParties.receiverBank || undefined
    : BANK_CATALOG.CAKE.code;

  return {
    ok: true,
    transaction: {
      bankCode: BANK_CATALOG.CAKE.code,
      bankBin: BANK_CATALOG.CAKE.bin,
      txId,
      accountNumber: ourAccountNumber,
      direction: isOutgoing ? 'out' : 'in',
      amount: transferAmount,
      currency: 'VND',
      content,
      occurredAt,
      senderAccount,
      senderName: resolvedSenderName,
      senderBank: resolvedSenderBank,
      receiverAccount,
      receiverName: resolvedReceiverName,
      receiverBank: resolvedReceiverBank,
      emailMessageId: email.messageId,
    },
  };
}

export const cakeEmailParser: BankEmailParser = {
  bank: BANK_CATALOG.CAKE,

  canHandle(email: RawEmailInput): boolean {
    const domain = extractDomain(email.from);
    return domain === 'cake.vn' || Boolean(domain && domain.endsWith('.cake.vn'));
  },

  parse(
    email: RawEmailInput,
    expectedAccountNo?: string,
    options?: BankParseOptions
  ): ParseResult {
    const htmlLines = email.htmlBody ? htmlToStructuredLines(email.htmlBody) : [];
    if (htmlLines.length > 0) {
      const res = parseCakeLines(htmlLines, email, expectedAccountNo, options);
      if (res.ok || res.outgoing || !email.textBody) {
        return res;
      }
      // Lazy fallback: only parse textBody when htmlLines fails to yield a transaction
      const plainLines = htmlToStructuredLines(email.textBody);
      if (plainLines.length > 0) {
        const fallbackRes = parseCakeLines(plainLines, email, expectedAccountNo, options);
        if (fallbackRes.ok || fallbackRes.outgoing) {
          return fallbackRes;
        }
      }
      return res;
    }

    const plainLines = email.textBody ? htmlToStructuredLines(email.textBody) : [];
    if (plainLines.length === 0) {
      return {
        ok: false,
        quarantine: true,
        reason: 'Empty email body',
      };
    }
    return parseCakeLines(plainLines, email, expectedAccountNo, options);
  },
};
