import { ArrowsLeftRight } from '@phosphor-icons/react';
import { ArrowDownLeft, ArrowDownRight, ArrowUpRight, Play, Radio, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Badge, statusTone } from '../components/Badge';
import { BankEmblem, getBankMeta } from '../components/BankEmblem';
import { CopyButton } from '../components/CopyButton';
import { EmptyState } from '../components/EmptyState';
import { SegmentedControl } from '../components/SegmentedControl';
import { SheetDrawer } from '../components/SheetDrawer';
import { api, ApiError } from '../lib/api';
import { cleanTransferMemo, formatDateTime, formatVnd } from '../lib/format';
import type { BankAccount, SimulationResponse, TransactionItem } from '../lib/types';

function formatSourceLabel(source: string): string {
  if (source === 'apps_script') return 'Google Apps Script';
  if (source === 'email_worker') return 'Cloudflare Email Routing';
  if (source === 'telegram_manual') return 'Ghi thu/chi từ Telegram';
  if (source === 'simulator' || source === 'simulator_sandbox') return 'Mô phỏng Comey';
  return source;
}

export function TransactionsSimulatorPage({
  accounts,
  transactions,
  onReload,
  onPollTransactions,
  onNotify,
  openSimSignal = 0,
}: {
  accounts: BankAccount[];
  transactions: TransactionItem[];
  onReload: () => Promise<void>;
  onPollTransactions?: () => Promise<void>;
  onNotify: (kind: 'success' | 'error', text: string) => void;
  openSimSignal?: number;
}) {
  const [simDrawerOpen, setSimDrawerOpen] = useState(false);
  const [selectedTx, setSelectedTx] = useState<TransactionItem | null>(null);

  const [bankAccountId, setBankAccountId] = useState(accounts[0]?.id || '');
  const [simDirection, setSimDirection] = useState<'in' | 'out'>('in');
  const [amount, setAmount] = useState(80000);
  const [content, setContent] = useState('SHOP100200');
  const [senderName, setSenderName] = useState('NGUYEN VAN TEST');
  const [counterpartyAccount, setCounterpartyAccount] = useState('1045864832');
  const [counterpartyBank, setCounterpartyBank] = useState('VCB');
  const [simulating, setSimulating] = useState(false);
  const [simResult, setSimResult] = useState<SimulationResponse['simulation'] | null>(null);

  const [searchCode, setSearchCode] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'live' | 'test'>('all');
  const [directionFilter, setDirectionFilter] = useState<'all' | 'in' | 'out'>('all');
  const [autoRefresh, setAutoRefresh] = useState(false);

  useEffect(() => {
    if (openSimSignal > 0) {
      setSimDrawerOpen(true);
    }
  }, [openSimSignal]);

  const selectedAccId = bankAccountId || accounts[0]?.id || '';
  const pollFn = onPollTransactions ?? onReload;

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      void pollFn();
    }, 10_000);
    return () => window.clearInterval(id);
  }, [autoRefresh, pollFn]);

  async function handleSimulate(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedAccId) {
      onNotify('error', 'Cần thêm ít nhất một tài khoản ngân hàng trước');
      return;
    }
    setSimulating(true);
    try {
      const res = await api.simulator.transfer({
        bankAccountId: selectedAccId,
        amount,
        direction: simDirection,
        content,
        counterpartyAccount: counterpartyAccount.trim() || undefined,
        senderName,
        senderBank: counterpartyBank,
      });
      setSimResult(res.simulation);
      await onReload();
      onNotify('success', 'Đã thực thi mô phỏng chuyển khoản qua toàn bộ pipeline');
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Lỗi chạy mô phỏng');
    } finally {
      setSimulating(false);
    }
  }

  const filteredTx = transactions.filter((tx) => {
    if (sourceFilter === 'live' && tx.isTest) return false;
    if (sourceFilter === 'test' && !tx.isTest) return false;
    if (directionFilter === 'in' && tx.direction !== 'in') return false;
    if (directionFilter === 'out' && tx.direction !== 'out') return false;
    if (searchCode.trim()) {
      const q = searchCode.trim().toLowerCase();
      return (
        tx.content.toLowerCase().includes(q) ||
        (tx.matchedOrderCode || '').toLowerCase().includes(q) ||
        tx.bankTxId.toLowerCase().includes(q) ||
        tx.bankCode.toLowerCase().includes(q) ||
        (tx.senderName || '').toLowerCase().includes(q) ||
        (tx.senderAccount || '').toLowerCase().includes(q) ||
        (tx.senderBank || '').toLowerCase().includes(q) ||
        (tx.receiverName || '').toLowerCase().includes(q) ||
        (tx.receiverAccount || '').toLowerCase().includes(q) ||
        (tx.receiverBank || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-6 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090B]">
            Sổ giao dịch
          </h2>
          <p className="text-[13px] text-[#71717A] mt-0.5">
            Theo dõi biến động tiền vào và tiền ra đã xác thực DKIM, đồng thời kiểm thử qua trình mô
            phỏng.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setSimDrawerOpen(true)}
          className="cm-btn cm-btn-primary"
        >
          <Play className="w-3.5 h-3.5 fill-current" /> Mô phỏng giao dịch
        </button>
      </div>

      {/* Unified Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0 flex-1">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search
              className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              id="sim-search"
              type="text"
              aria-label="Tìm mã đơn hoặc mã giao dịch"
              value={searchCode}
              onChange={(e) => setSearchCode(e.target.value)}
              placeholder="Tìm nội dung, STK, người chuyển/nhận, mã GD..."
              className="cm-input pl-8 text-[13px] font-mono-num"
            />
          </div>

          <SegmentedControl
            size="sm"
            value={sourceFilter}
            onChange={setSourceFilter}
            ariaLabel="Lọc nguồn giao dịch"
            options={[
              { value: 'all', label: 'Tất cả', count: transactions.length },
              {
                value: 'live',
                label: 'Tiền thật',
                count: transactions.filter((t) => !t.isTest).length,
              },
              {
                value: 'test',
                label: 'Mô phỏng',
                count: transactions.filter((t) => t.isTest).length,
              },
            ]}
          />

          <SegmentedControl
            size="sm"
            value={directionFilter}
            onChange={setDirectionFilter}
            ariaLabel="Lọc chiều dòng tiền"
            options={[
              { value: 'all', label: 'Vào & Ra' },
              {
                value: 'in',
                label: 'Tiền vào',
                count: transactions.filter((t) => t.direction === 'in').length,
              },
              {
                value: 'out',
                label: 'Tiền ra',
                count: transactions.filter((t) => t.direction === 'out').length,
              },
            ]}
          />
        </div>

        <button
          type="button"
          onClick={() => setAutoRefresh((v) => !v)}
          className={`cm-btn h-8 px-3 text-[12.5px] ${
            autoRefresh
              ? 'bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0]'
              : 'cm-btn-secondary'
          }`}
        >
          <Radio className={`w-3.5 h-3.5 ${autoRefresh ? 'cm-live-dot' : ''}`} />
          {autoRefresh ? 'Tự động cập nhật: Bật' : 'Tự động cập nhật: Tắt'}
        </button>
      </div>

      {/* Transactions Ledger */}
      <div className="cm-panel overflow-hidden min-w-0">
        {filteredTx.length === 0 ? (
          <EmptyState
            icon={ArrowsLeftRight}
            title="Chưa có giao dịch phù hợp"
            description="Sử dụng trình mô phỏng để kiểm tra parser, đối soát mã đơn và kênh nhận thông báo."
            action={
              <button
                type="button"
                onClick={() => setSimDrawerOpen(true)}
                className="cm-btn cm-btn-primary"
              >
                <Play className="w-3.5 h-3.5 fill-current" /> Mô phỏng giao dịch đầu tiên
              </button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-[#FAFAFA] text-[#71717A] text-[12px] font-medium border-b border-black/[0.06]">
                <tr>
                  <th className="px-4 py-2.5">Số tiền</th>
                  <th className="px-4 py-2.5">Người chuyển (Từ)</th>
                  <th className="px-4 py-2.5">Người nhận (Đến)</th>
                  <th className="px-4 py-2.5">Nội dung &amp; Mã GD</th>
                  <th className="px-4 py-2.5">Xác thực</th>
                  <th className="px-4 py-2.5 text-right">Thời gian</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.06]">
                {filteredTx.map((tx) => {
                  const isOut = tx.direction === 'out';
                  const cleanMemo = cleanTransferMemo(tx.content) || tx.content;
                  const fromName = tx.senderName || (isOut ? 'Tài khoản nguồn' : 'Chưa rõ người chuyển');
                  const fromAcc = tx.senderAccount || (isOut ? tx.accountNumber : null);
                  const fromBank = tx.senderBank || (isOut ? tx.bankCode : null);

                  const toName = tx.receiverName || (isOut ? 'Chưa rõ người nhận' : 'Tài khoản nhận');
                  const toAcc = tx.receiverAccount || (!isOut ? tx.accountNumber : null);
                  const toBank = tx.receiverBank || (!isOut ? tx.bankCode : null);

                  return (
                    <tr
                      key={tx.id}
                      onClick={() => setSelectedTx(tx)}
                      className="hover:bg-[#FAFAFA] transition-colors duration-100 cursor-pointer"
                    >
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span
                            className={`inline-flex h-6 w-6 items-center justify-center rounded-[6px] border shrink-0 ${
                              isOut
                                ? 'bg-rose-50 border-rose-200 text-[#DC2626]'
                                : 'bg-[#ECFDF5] border-[#A7F3D0] text-[#047857]'
                            }`}
                          >
                            {isOut ? (
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            ) : (
                              <ArrowDownLeft className="w-3.5 h-3.5" />
                            )}
                          </span>
                          <div>
                            <div
                              className={`font-mono-num font-semibold text-[13px] ${
                                isOut ? 'text-[#DC2626]' : 'text-[#047857]'
                              }`}
                            >
                              {isOut ? '-' : '+'}
                              {formatVnd(tx.amount)}
                            </div>
                            <div className="text-[11px] text-[#71717A]">
                              {isOut ? 'Chuyển đi' : 'Nhận vào'}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 max-w-[220px]">
                        <div className="flex items-center gap-2 min-w-0">
                          {fromBank ? <BankEmblem code={fromBank} size="sm" /> : null}
                          <div className="min-w-0">
                            <div className="text-[12.5px] font-medium text-[#09090B] truncate">
                              {fromName}
                            </div>
                            <div className="font-mono-num text-[11.5px] text-[#71717A] truncate">
                              {fromAcc ? `STK ${fromAcc}` : 'Chưa đính kèm STK'}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 max-w-[220px]">
                        <div className="flex items-center gap-2 min-w-0">
                          {toBank ? <BankEmblem code={toBank} size="sm" /> : null}
                          <div className="min-w-0">
                            <div className="text-[12.5px] font-medium text-[#09090B] truncate">
                              {toName}
                            </div>
                            <div className="font-mono-num text-[11.5px] text-[#71717A] truncate">
                              {toAcc ? `STK ${toAcc}` : 'Chưa đính kèm STK'}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 max-w-[240px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-mono-num text-[12.5px] font-medium text-[#09090B] truncate">
                            {cleanMemo || '(trống)'}
                          </span>
                          {tx.matchedOrderCode && (
                            <Badge tone="green">{tx.matchedOrderCode}</Badge>
                          )}
                        </div>
                        <div className="font-mono-num text-[11.5px] text-[#71717A] truncate mt-0.5">
                          Mã GD: {tx.bankTxId}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <Badge tone={statusTone(tx.authStatus)}>{tx.authStatus}</Badge>
                          {tx.isTest && <Badge tone="blue">Sandbox</Badge>}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right text-[12px] text-[#71717A] whitespace-nowrap font-mono-num">
                        {formatDateTime(tx.occurredAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Transaction Detail Voucher Modal */}
      <SheetDrawer
        open={Boolean(selectedTx)}
        onClose={() => setSelectedTx(null)}
        size="md"
        title="Chi tiết giao dịch"
        subtitle={
          selectedTx
            ? `${selectedTx.direction === 'out' ? 'Chuyển tiền ra' : 'Nhận tiền vào'} (${selectedTx.bankCode} - ${selectedTx.bankTxId})`
            : ''
        }
      >
        {selectedTx &&
          (() => {
            const isOut = selectedTx.direction === 'out';
            const cleanMemo = cleanTransferMemo(selectedTx.content);
            const hasRawTrace = Boolean(
              selectedTx.content && cleanMemo && selectedTx.content.trim() !== cleanMemo.trim()
            );

            const fromBankCode = selectedTx.senderBank || (isOut ? selectedTx.bankCode : '');
            const fromBankMeta = fromBankCode ? getBankMeta(fromBankCode) : null;
            const fromAcc = selectedTx.senderAccount || (isOut ? selectedTx.accountNumber : null);
            const fromName = selectedTx.senderName || 'Chưa đính kèm tên người chuyển';

            const toBankCode = selectedTx.receiverBank || (!isOut ? selectedTx.bankCode : '');
            const toBankMeta = toBankCode ? getBankMeta(toBankCode) : null;
            const toAcc = selectedTx.receiverAccount || (!isOut ? selectedTx.accountNumber : null);
            const toName = selectedTx.receiverName || 'Chưa đính kèm tên người nhận';

            return (
              <div className="space-y-4">
                {/* Hero Amount & Direction Banner */}
                <div
                  className={`rounded-[10px] p-4 flex items-center justify-between gap-3 border ${
                    isOut
                      ? 'bg-rose-50/70 border-rose-200'
                      : 'bg-[#ECFDF5]/60 border-[#A7F3D0]'
                  }`}
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`text-[12px] font-semibold ${
                          isOut ? 'text-[#DC2626]' : 'text-[#047857]'
                        }`}
                      >
                        {isOut ? 'Chuyển tiền ra (Ghi nợ)' : 'Nhận tiền vào (Ghi có)'}
                      </span>
                      <Badge tone={statusTone(selectedTx.authStatus)}>{selectedTx.authStatus}</Badge>
                      {selectedTx.isTest && <Badge tone="blue">Sandbox</Badge>}
                    </div>
                    <div
                      className={`font-mono-num text-[26px] font-semibold tracking-[-0.02em] ${
                        isOut ? 'text-[#DC2626]' : 'text-[#047857]'
                      }`}
                    >
                      {isOut ? '-' : '+'}
                      {formatVnd(selectedTx.amount)}
                    </div>
                    <div className="text-[12px] text-[#52525B] font-mono-num">
                      {formatDateTime(selectedTx.occurredAt)}
                    </div>
                  </div>
                  <div className="shrink-0">
                    <BankEmblem code={selectedTx.bankCode} size="md" />
                  </div>
                </div>

                {/* Detailed Sender -> Receiver Flow Cards */}
                <div className="rounded-[10px] border border-black/[0.08] bg-white overflow-hidden divide-y divide-black/[0.06]">
                  {/* Sender Party */}
                  <div className="p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-semibold uppercase tracking-[0.04em] text-[#71717A]">
                        Bên chuyển (Người gửi)
                      </span>
                      {fromBankCode ? <BankEmblem code={fromBankCode} size="sm" /> : null}
                    </div>
                    <div className="space-y-1">
                      <div className="text-[14px] font-semibold text-[#09090B]">{fromName}</div>
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-[12px] text-[#71717A]">STK:</span>
                          <span className="font-mono-num text-[13px] font-semibold text-[#09090B]">
                            {fromAcc || 'Ngân hàng không gửi kèm STK'}
                          </span>
                          {fromAcc && (
                            <CopyButton
                              value={fromAcc}
                              size="xs"
                              variant="ghost"
                              onCopied={(ok) =>
                                onNotify(
                                  ok ? 'success' : 'error',
                                  ok ? 'Đã sao chép STK người chuyển' : 'Lỗi sao chép'
                                )
                              }
                            />
                          )}
                        </div>
                        {fromBankMeta && (
                          <span className="text-[12px] text-[#52525B]">{fromBankMeta.name}</span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Directional Divider */}
                  <div className="px-4 py-1.5 bg-[#FAFAFA] flex items-center gap-2 text-[11.5px] text-[#71717A]">
                    <ArrowDownRight className="w-3.5 h-3.5 text-[#09090B]" />
                    <span>Chuyển khoản liên ngân hàng / nội bộ tới</span>
                  </div>

                  {/* Receiver Party */}
                  <div className="p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-semibold uppercase tracking-[0.04em] text-[#71717A]">
                        Bên nhận (Người thụ hưởng)
                      </span>
                      {toBankCode ? <BankEmblem code={toBankCode} size="sm" /> : null}
                    </div>
                    <div className="space-y-1">
                      <div className="text-[14px] font-semibold text-[#09090B]">{toName}</div>
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-[12px] text-[#71717A]">STK:</span>
                          <span className="font-mono-num text-[13px] font-semibold text-[#09090B]">
                            {toAcc || 'Ngân hàng không gửi kèm STK'}
                          </span>
                          {toAcc && (
                            <CopyButton
                              value={toAcc}
                              size="xs"
                              variant="ghost"
                              onCopied={(ok) =>
                                onNotify(
                                  ok ? 'success' : 'error',
                                  ok ? 'Đã sao chép STK người nhận' : 'Lỗi sao chép'
                                )
                              }
                            />
                          )}
                        </div>
                        {toBankMeta && (
                          <span className="text-[12px] text-[#52525B]">{toBankMeta.name}</span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Reconciliation & Raw Trace Metadata */}
                <div className="rounded-[10px] border border-black/[0.08] divide-y divide-black/[0.06] text-[13px] overflow-hidden">
                  {[
                    {
                      label: 'Nội dung chuyển khoản',
                      val: cleanMemo || selectedTx.content || '(trống)',
                      copy: Boolean(cleanMemo || selectedTx.content),
                    },
                    { label: 'Mã giao dịch ngân hàng', val: selectedTx.bankTxId, copy: true },
                    { label: 'Mã đơn / Phiên QR khớp', val: selectedTx.matchedOrderCode || '—' },
                    {
                      label: 'Chữ ký xác thực DKIM',
                      val: selectedTx.authDkimDomain
                        ? `${selectedTx.authStatus} (${selectedTx.authDkimDomain})`
                        : selectedTx.authStatus,
                    },
                    { label: 'Nguồn tiếp nhận', val: formatSourceLabel(selectedTx.source) },
                  ].map((row) => (
                    <div
                      key={row.label}
                      className="px-4 py-2.5 flex items-center justify-between gap-3 bg-white"
                    >
                      <span className="text-[#71717A] text-[12.5px] shrink-0">{row.label}</span>
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono-num font-medium text-[#09090B] truncate">
                          {row.val}
                        </span>
                        {row.copy && (
                          <CopyButton
                            value={row.val}
                            size="xs"
                            variant="ghost"
                            onCopied={(ok) =>
                              onNotify(ok ? 'success' : 'error', ok ? 'Đã sao chép' : 'Lỗi sao chép')
                            }
                          />
                        )}
                      </div>
                    </div>
                  ))}

                  {hasRawTrace && (
                    <div className="px-4 py-3 bg-[#FAFAFA] space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] font-medium text-[#71717A]">
                          Chuỗi tham chiếu NAPAS / IBFT gốc
                        </span>
                        <CopyButton
                          value={selectedTx.content}
                          size="xs"
                          variant="ghost"
                          onCopied={(ok) =>
                            onNotify(ok ? 'success' : 'error', ok ? 'Đã sao chép chuỗi gốc' : 'Lỗi')
                          }
                        />
                      </div>
                      <div className="font-mono-num text-[11.5px] text-[#52525B] break-all leading-relaxed bg-white border border-black/[0.06] rounded-[6px] px-2.5 py-2">
                        {selectedTx.content}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
      </SheetDrawer>

      {/* Simulator Drawer */}
      <SheetDrawer
        open={simDrawerOpen}
        onClose={() => setSimDrawerOpen(false)}
        title="Mô phỏng giao dịch"
        subtitle="Giả lập email ngân hàng đi qua Parser, đối soát đơn và gửi thông báo thực tế."
        footer={
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSimDrawerOpen(false)}
              className="cm-btn cm-btn-secondary"
            >
              Đóng
            </button>
            <button
              type="submit"
              form="sim-run-form"
              disabled={simulating || accounts.length === 0}
              className="cm-btn cm-btn-primary"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              {simulating ? 'Đang thực thi...' : 'Chạy mô phỏng'}
            </button>
          </div>
        }
      >
        <form id="sim-run-form" onSubmit={handleSimulate} className="space-y-4">
          <div>
            <span className="block text-[12.5px] font-medium mb-1.5">Loại biến động</span>
            <SegmentedControl
              value={simDirection}
              onChange={setSimDirection}
              ariaLabel="Chọn chiều giao dịch mô phỏng"
              fullWidth
              options={[
                { value: 'in', label: 'Tiền vào (+)' },
                { value: 'out', label: 'Tiền ra (-)' },
              ]}
            />
          </div>

          <div>
            <label htmlFor="sim-bank-account" className="block text-[12.5px] font-medium mb-1.5">
              {simDirection === 'out' ? 'Tài khoản nguồn' : 'Tài khoản nhận'}
            </label>
            <select
              id="sim-bank-account"
              value={selectedAccId}
              onChange={(e) => setBankAccountId(e.target.value)}
              className="cm-input"
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.bankCode} ({a.accountNumber})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="sim-amount" className="block text-[12.5px] font-medium mb-1.5">
              Số tiền (VNĐ)
            </label>
            <input
              id="sim-amount"
              type="number"
              min={1000}
              required
              value={amount}
              onChange={(e) => setAmount(Number(e.target.value))}
              className="cm-input font-mono-num"
            />
            <div className="flex flex-wrap gap-1.5 mt-2">
              {[50000, 80000, 100000, 250000].map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setAmount(v)}
                  className={`rounded-[6px] border px-2.5 py-1 text-[12px] font-mono-num font-medium cursor-pointer transition-colors duration-150 ${
                    amount === v
                      ? 'bg-[#09090B] text-white border-[#09090B]'
                      : 'bg-white text-[#52525B] border-black/[0.1] hover:bg-[#F4F4F5]'
                  }`}
                >
                  {v.toLocaleString('vi-VN')}đ
                </button>
              ))}
            </div>
          </div>

          <div>
            <label htmlFor="sim-content" className="block text-[12.5px] font-medium mb-1.5">
              Nội dung chuyển khoản
            </label>
            <input
              id="sim-content"
              type="text"
              required
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="SHOP100200"
              className="cm-input font-mono-num"
            />
          </div>

          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="sim-sender-name" className="block text-[12.5px] font-medium mb-1.5">
                {simDirection === 'out' ? 'Tên người nhận' : 'Tên người gửi'}
              </label>
              <input
                id="sim-sender-name"
                type="text"
                value={senderName}
                onChange={(e) => setSenderName(e.target.value)}
                className="cm-input"
              />
            </div>

            <div>
              <label htmlFor="sim-counterparty-acc" className="block text-[12.5px] font-medium mb-1.5">
                {simDirection === 'out' ? 'STK người nhận' : 'STK người chuyển'}
              </label>
              <input
                id="sim-counterparty-acc"
                type="text"
                value={counterpartyAccount}
                onChange={(e) => setCounterpartyAccount(e.target.value)}
                placeholder="1045864832"
                className="cm-input font-mono-num"
              />
            </div>
          </div>

          <div>
            <label htmlFor="sim-counterparty-bank" className="block text-[12.5px] font-medium mb-1.5">
              {simDirection === 'out' ? 'Ngân hàng nhận' : 'Ngân hàng chuyển'}
            </label>
            <select
              id="sim-counterparty-bank"
              value={counterpartyBank}
              onChange={(e) => setCounterpartyBank(e.target.value)}
              className="cm-input"
            >
              <option value="VCB">Vietcombank (VCB)</option>
              <option value="MB">MB Bank (MB)</option>
              <option value="TECHCOMBANK">Techcombank (TCB)</option>
              <option value="CAKE">Cake by VPBank (CAKE)</option>
              <option value="ACB">Ngân hàng ACB</option>
              <option value="BIDV">BIDV</option>
              <option value="VIETINBANK">VietinBank</option>
              <option value="TIMO">Timo by BVBank</option>
            </select>
          </div>

          {simResult && (
            <div className="rounded-[8px] bg-[#09090B] text-zinc-100 p-4 text-[12px] font-mono-num space-y-1.5 overflow-x-auto">
              <div className="text-[#34D399] font-semibold">
                Trạng thái: {simResult.status}
              </div>
              <div className="text-zinc-300">
                Mã đơn khớp: {simResult.matchedOrderCode || 'Không có'} ({simResult.sessionAction || 'Layer 1'})
              </div>
              {simResult.deliveries && simResult.deliveries.length > 0 ? (
                simResult.deliveries.map((d) => (
                  <div key={d.deliveryId} className="text-zinc-300 break-all border-t border-white/10 pt-1.5">
                    {d.eventType} -&gt; {d.targetUrl}: {d.status} (HTTP {d.httpStatus ?? 'err'})
                  </div>
                ))
              ) : (
                <div className="text-zinc-400 border-t border-white/10 pt-1.5">
                  Không có kênh định tuyến nào khớp mẫu nội dung này.
                </div>
              )}
            </div>
          )}
        </form>
      </SheetDrawer>
    </div>
  );
}
