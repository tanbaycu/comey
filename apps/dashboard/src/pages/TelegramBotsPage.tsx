import { CheckCircle, PaperPlaneTilt } from '@phosphor-icons/react';
import {
  Bell,
  ExternalLink,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Badge } from '../components/Badge';
import { BankLogo, getBankMeta } from '../components/BankEmblem';
import { BrandIcon } from '../components/BrandIcon';
import { ConfirmModal } from '../components/ConfirmModal';
import { SheetDrawer } from '../components/SheetDrawer';
import { api, ApiError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { BankAccount, TelegramBotItem } from '../lib/types';

const BOT_COMMANDS: Array<{ cmd: string; example: string; desc: string }> = [
  {
    cmd: '/start',
    example: '/start',
    desc: 'Mở Trung tâm điều khiển Comey Hub: Thu/Chi hôm nay, tiến độ hạn mức tháng, sổ nợ và toàn bộ nút chức năng.',
  },
  {
    cmd: '/bank',
    example: '/bank hoặc /bank cake',
    desc: 'Mở bộ thẻ QR ngân hàng cá nhân (Vietcombank, Cake, Sacombank, MoMo, ZaloPay) và đổi ảnh QR tại chỗ.',
  },
  {
    cmd: '/qr',
    example: '/qr 80k DON102',
    desc: 'Sinh ảnh VietQR theo số tiền (kèm chọn nhanh 1 chạm và tự động xóa ảnh khi tiền về).',
  },
  {
    cmd: '/chi & /thu',
    example: '/chi 35k bún bò',
    desc: 'Ghi tay khoản chi tiền mặt hoặc ví ngoài trực tiếp vào sổ giao dịch (kèm nút Hoàn tác 1 chạm).',
  },
  {
    cmd: '/split',
    example: '/split 450k 3 lẩu',
    desc: 'Chia bill nhóm tự động làm tròn nghìn đồng và sinh ngay mã VietQR cho từng người quét.',
  },
  {
    cmd: '/no',
    example: '/no Nam 150k cơm',
    desc: 'Sổ nợ cá nhân phải thu (/no Tên ...) và phải trả (/no -Tên ...) kèm nút tạo QR đòi nợ & chốt xong.',
  },
  {
    cmd: '/budget',
    example: '/budget 5tr',
    desc: 'Đặt hạn mức chi tiêu tháng, xem thanh tiến độ, định mức mỗi ngày và tự cảnh báo khi chạm 80% / 100%.',
  },
  {
    cmd: '/link',
    example: '/link 150k DON102',
    desc: 'Tạo trang thanh toán Hosted Checkout (/p/...) có đếm ngược và tự xác nhận khi khách chuyển khoản.',
  },
  {
    cmd: '/stats & /month',
    example: '/stats',
    desc: 'Phân tích 3 tab: Hôm nay & 7 ngày, Báo cáo Tháng này và Top 5 đối tác thu/chi 30 ngày qua.',
  },
  {
    cmd: '/export',
    example: '/export month',
    desc: 'Xuất và gửi trực tiếp file sao kê Excel (.CSV chuẩn UTF-8) ngay vào khung chat Telegram.',
  },
  {
    cmd: '/calc & /sys',
    example: '/calc 125k * 3 + 40k',
    desc: 'Máy tính tiền tệ hỗ trợ đơn vị k/tr/m (kèm nút tạo QR ngay) và bảng bật/tắt báo tiền, tổng kết 22h.',
  },
  {
    cmd: '/id',
    example: '/id',
    desc: 'Xem nhanh Chat ID và mở liên kết trực tiếp tới trang quản trị Web Comey.',
  },
];

export function TelegramBotsPage({
  bots,
  accounts,
  onReload,
  onNotify,
  openCreateSignal = 0,
}: {
  bots: TelegramBotItem[];
  accounts: BankAccount[];
  onReload: () => Promise<void>;
  onNotify: (kind: 'success' | 'error', text: string) => void;
  openCreateSignal?: number;
}) {
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [botToken, setBotToken] = useState('');
  const [allowedChatIds, setAllowedChatIds] = useState('');
  const [defaultBankAccountId, setDefaultBankAccountId] = useState('');
  const [notifyIncoming, setNotifyIncoming] = useState(true);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState('');

  const [editTarget, setEditTarget] = useState<TelegramBotItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editChats, setEditChats] = useState('');
  const [editBankId, setEditBankId] = useState('');
  const [editNotify, setEditNotify] = useState(true);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState('');

  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TelegramBotItem | null>(null);

  useEffect(() => {
    if (openCreateSignal > 0) {
      setFormError('');
      setCreateOpen(true);
    }
  }, [openCreateSignal]);

  const accountById = new Map(accounts.map((a) => [a.id, a]));

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setFormError('');
    setCreating(true);
    try {
      const res = await api.telegramBots.create({
        name: name.trim() || undefined,
        botToken: botToken.trim(),
        allowedChatIds: allowedChatIds.trim() || null,
        defaultBankAccountId: defaultBankAccountId || null,
        notifyIncoming,
      });
      setName('');
      setBotToken('');
      setAllowedChatIds('');
      setDefaultBankAccountId('');
      setNotifyIncoming(true);
      setCreateOpen(false);
      await onReload();
      onNotify(
        'success',
        res.webhookSynced
          ? `Đã kết nối Bot ${res.bot.botUsername ? `@${res.bot.botUsername}` : res.bot.name} và tự động đăng ký Webhook!`
          : res.webhookNote || 'Đã lưu Bot Telegram'
      );
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Không thể kết nối Bot Telegram';
      setFormError(msg);
      onNotify('error', msg);
    } finally {
      setCreating(false);
    }
  }

  function openEditModal(bot: TelegramBotItem) {
    setEditError('');
    setEditTarget(bot);
    setEditName(bot.name);
    setEditChats(bot.allowedChatIds.join(', '));
    setEditBankId(bot.defaultBankAccountId || '');
    setEditNotify(bot.notifyIncoming);
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editTarget) return;
    setEditError('');
    setSavingEdit(true);
    try {
      await api.telegramBots.update(editTarget.id, {
        name: editName.trim() || editTarget.name,
        allowedChatIds: editChats.trim() || null,
        defaultBankAccountId: editBankId || null,
        notifyIncoming: editNotify,
      });
      setEditTarget(null);
      await onReload();
      onNotify('success', 'Đã cập nhật cấu hình Bot Telegram');
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Không thể cập nhật cấu hình';
      setEditError(msg);
      onNotify('error', msg);
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleSyncWebhook(bot: TelegramBotItem) {
    setBusyId(bot.id);
    try {
      await api.telegramBots.syncWebhook(bot.id);
      await onReload();
      onNotify('success', 'Đã đồng bộ Webhook & xoay Secret Token mới với Telegram');
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Lỗi đồng bộ Webhook');
    } finally {
      setBusyId(null);
    }
  }

  async function handleSendTest(bot: TelegramBotItem) {
    setBusyId(bot.id);
    try {
      const res = await api.telegramBots.test(bot.id);
      onNotify('success', `Đã gửi tin nhắn kiểm thử tới Chat ID ${res.chatId}`);
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Không thể gửi tin nhắn test');
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleEnabled(bot: TelegramBotItem) {
    setBusyId(bot.id);
    try {
      await api.telegramBots.update(bot.id, { enabled: !bot.enabled });
      await onReload();
      onNotify('success', bot.enabled ? 'Đã tạm dừng Bot Telegram' : 'Đã kích hoạt lại Bot Telegram');
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Lỗi cập nhật trạng thái');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteConfirmed() {
    if (!deleteTarget) return;
    try {
      await api.telegramBots.remove(deleteTarget.id);
      await onReload();
      onNotify('success', 'Đã gỡ Bot Telegram và hủy đăng ký Webhook');
    } catch (err) {
      onNotify('error', err instanceof ApiError ? err.message : 'Không thể gỡ Bot Telegram');
    }
  }

  return (
    <div className="space-y-6 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090B]">
            Bot Telegram 24/7 (Cloudflare Serverless)
          </h2>
          <p className="text-[13px] text-[#71717A] mt-0.5">
            Chạy trực tiếp trên Cloudflare Workers không cần thuê VPS — vừa tự báo tiền về, vừa gõ
            lệnh kiểm tra đơn và tạo ảnh VietQR ngay trong Telegram.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setFormError('');
            setCreateOpen(true);
          }}
          className="cm-btn cm-btn-primary"
        >
          <Plus className="w-4 h-4" /> Kết nối Bot Telegram
        </button>
      </div>

      {bots.length === 0 ? (
        <div className="cm-panel overflow-hidden grid lg:grid-cols-12">
          <div className="lg:col-span-6 p-6 sm:p-7 flex flex-col justify-between gap-6">
            <div className="space-y-4">
              <div className="flex items-center gap-2.5">
                <BrandIcon id="telegram" size={22} tile label="Telegram" />
                <Badge tone="green">0đ VPS</Badge>
                <Badge tone="slate">Secret Header Guard</Badge>
              </div>

              <div className="space-y-1.5">
                <h3 className="text-[17px] font-semibold tracking-[-0.02em] text-[#09090B]">
                  Setup Bot check tiền trong 30 giây
                </h3>
                <p className="text-[13.5px] text-[#52525B] leading-relaxed">
                  Bot Token được mã hóa AES-GCM bằng khóa hệ thống và tự động cấu hình Webhook bảo
                  mật với Telegram ngay khi bạn kết nối.
                </p>
              </div>

              <ul className="space-y-2.5 text-[13px] text-[#52525B]">
                <li className="flex items-start gap-2">
                  <CheckCircle size={16} weight="duotone" className="text-[#047857] shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-[#09090B]">Bước 1:</strong> Mở{' '}
                    <code className="font-mono-num text-[12px] text-[#09090B]">@BotFather</code>{' '}
                    trên Telegram, gõ <code className="font-mono-num text-[12px]">/newbot</code> để
                    lấy Bot Token.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle size={16} weight="duotone" className="text-[#047857] shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-[#09090B]">Bước 2:</strong> Dán Bot Token vào Comey —
                    hệ thống tự đăng ký Webhook 24/7 lên Cloudflare Edge.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle size={16} weight="duotone" className="text-[#047857] shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-[#09090B]">Bước 3:</strong> Mở Bot gõ{' '}
                    <code className="font-mono-num text-[12px]">/start</code> để nhận Chat ID rồi
                    dán lại để mở khóa lệnh và tự động báo tiền về.
                  </span>
                </li>
              </ul>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setFormError('');
                  setCreateOpen(true);
                }}
                className="cm-btn cm-btn-primary"
              >
                <Plus className="w-4 h-4" /> Kết nối Bot đầu tiên
              </button>
              <a
                href="https://t.me/BotFather"
                target="_blank"
                rel="noreferrer"
                className="cm-btn cm-btn-secondary"
              >
                Mở @BotFather <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>

          <div className="lg:col-span-6 bg-[#F5F6F7] p-6 sm:p-7 border-t lg:border-t-0 lg:border-l border-black/[0.07] flex flex-col justify-center">
            <div className="cm-terminal p-4 space-y-3">
              <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
                <div className="flex items-center gap-2">
                  <BrandIcon id="telegram" size={16} tile onDark label="Telegram" />
                  <div>
                    <div className="text-[12.5px] font-semibold text-white">Comey Check Tiền Bot</div>
                    <div className="text-[10.5px] text-[#34D399]">Cloudflare Edge Webhook Active</div>
                  </div>
                </div>
                <span className="font-mono-num text-[10.5px] text-zinc-400">24/7 Serverless</span>
              </div>

              <div className="space-y-2.5 text-[12px]">
                <div className="flex justify-end">
                  <div className="rounded-[10px] bg-white/10 border border-white/10 px-3 py-1.5 font-mono-num text-zinc-100">
                    /qr 80k DON102
                  </div>
                </div>

                <div className="rounded-[10px] bg-[#18181B] border border-white/10 p-3 space-y-1.5 text-zinc-200">
                  <div className="text-[#34D399] font-semibold">VietQR thanh toán: 80.000 đ</div>
                  <div className="font-mono-num text-[11.5px] text-zinc-300">
                    STK: 0835117727 | Nội dung: DON102
                  </div>
                  <div className="text-[11px] text-zinc-400">
                    [Ảnh mã VietQR PNG gửi trực tiếp vào khung chat]
                  </div>
                </div>

                <div className="rounded-[10px] bg-emerald-950/60 border border-emerald-500/30 p-3 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[#34D399]">
                      Tự động báo tiền về
                    </span>
                    <span className="font-mono-num text-[10.5px] text-zinc-400">1.4s</span>
                  </div>
                  <div className="font-mono-num text-[13px] font-semibold text-white">
                    +80.000 đ | DON102
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {bots.map((bot) => {
            const linkedBank = bot.defaultBankAccountId
              ? accountById.get(bot.defaultBankAccountId)
              : null;
            const isBusy = busyId === bot.id;

            return (
              <div
                key={bot.id}
                className="cm-panel cm-card-interactive overflow-hidden flex flex-col justify-between min-w-0"
              >
                <div className="p-5 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <BrandIcon id="telegram" size={22} tile label="Telegram" />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-[15px] font-semibold text-[#09090B] truncate">
                            {bot.name}
                          </h3>
                          <Badge tone={bot.enabled ? 'green' : 'slate'}>
                            {bot.enabled ? 'Đang chạy' : 'Tạm dừng'}
                          </Badge>
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-[#71717A]">
                          {bot.botUsername ? (
                            <a
                              href={`https://t.me/${bot.botUsername}`}
                              target="_blank"
                              rel="noreferrer"
                              className="font-mono-num text-[#047857] hover:underline inline-flex items-center gap-1"
                            >
                              @{bot.botUsername} <ExternalLink className="w-3 h-3" />
                            </a>
                          ) : (
                            <span>Telegram Webhook Bot</span>
                          )}
                          <span>|</span>
                          <span>
                            Tương tác cuối: {bot.lastWebhookAt ? formatDateTime(bot.lastWebhookAt) : 'Chưa có'}
                          </span>
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setDeleteTarget(bot)}
                      className="min-h-[34px] min-w-[34px] inline-flex items-center justify-center rounded-[7px] text-[#71717A] hover:text-[#DC2626] hover:bg-rose-50 cursor-pointer shrink-0 transition-colors duration-150"
                      aria-label={`Xóa bot ${bot.name}`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {/* Whitelisted Chat IDs */}
                  <div className="rounded-[9px] bg-[#F5F6F7] border border-black/[0.06] p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-semibold text-[#52525B] flex items-center gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5 text-[#047857]" />
                        Chat ID được phép ({bot.allowedChatIds.length})
                      </span>
                      <button
                        type="button"
                        onClick={() => openEditModal(bot)}
                        className="text-[11.5px] font-medium text-[#047857] hover:underline cursor-pointer"
                      >
                        Cập nhật
                      </button>
                    </div>

                    {bot.allowedChatIds.length === 0 ? (
                      <div className="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-[7px] px-2.5 py-2 leading-snug">
                        Chưa có Chat ID. Hãy mở{' '}
                        <strong>{bot.botUsername ? `@${bot.botUsername}` : 'Bot trên Telegram'}</strong>{' '}
                        bấm <code className="font-mono-num">/start</code> để lấy Chat ID rồi nhấn{' '}
                        <strong>Cập nhật</strong>.
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {bot.allowedChatIds.map((cid) => (
                          <code
                            key={cid}
                            className="font-mono-num text-[11.5px] font-medium bg-white border border-black/[0.08] rounded-[6px] px-2 py-0.5 text-[#09090B]"
                          >
                            {cid}
                          </code>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Auto-alert & default QR account */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                    <div className="flex items-center gap-2 text-[#52525B]">
                      <Bell
                        className={`w-3.5 h-3.5 ${bot.notifyIncoming ? 'text-[#047857]' : 'text-[#A1A1AA]'}`}
                      />
                      <span>
                        Tự báo biến động số dư:{' '}
                        <strong className="text-[#09090B]">
                          {bot.notifyIncoming ? 'Bật' : 'Tắt'}
                        </strong>
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 text-[#52525B]">
                      <span>Tạo /qr mặc định:</span>
                      {linkedBank ? (
                        <span className="inline-flex items-center gap-1.5 font-mono-num text-[11.5px] font-medium text-[#09090B]">
                          <BankLogo code={linkedBank.bankCode} size="xs" />
                          {linkedBank.accountNumber.slice(-4)}
                        </span>
                      ) : (
                        <strong className="text-[#09090B]">Tài khoản đầu tiên</strong>
                      )}
                    </div>
                  </div>
                </div>

                <div className="px-5 py-3 bg-[#FAFAFA] border-t border-black/[0.06] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => openEditModal(bot)}
                      className="cm-btn cm-btn-secondary h-8 min-h-[32px] px-2.5 text-[12px]"
                    >
                      <Pencil className="w-3.5 h-3.5" /> Cấu hình
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleSendTest(bot)}
                      className="cm-btn cm-btn-secondary h-8 min-h-[32px] px-2.5 text-[12px]"
                    >
                      <Send className="w-3.5 h-3.5" /> Gửi tin thử
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleSyncWebhook(bot)}
                      className="cm-btn cm-btn-secondary h-8 min-h-[32px] px-2.5 text-[12px]"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} /> Đồng
                      bộ Webhook
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleToggleEnabled(bot)}
                    className="cm-btn cm-btn-ghost h-8 min-h-[32px] px-2.5 text-[12px]"
                  >
                    {bot.enabled ? (
                      <>
                        <Pause className="w-3.5 h-3.5" /> Tạm dừng
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" /> Bật lại
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Command Reference Grid */}
      <div className="cm-panel p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-[#047857]" />
            <h3 className="text-[14px] font-semibold text-[#09090B]">
              Bộ lệnh tương tác trực tiếp trong Telegram
            </h3>
          </div>
          <span className="text-[12px] text-[#71717A]">
            Hỗ trợ cả chat riêng và nhóm Telegram (chỉ phản hồi cho Chat ID đã cấp quyền)
          </span>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {BOT_COMMANDS.map((item) => (
            <div
              key={item.cmd}
              className="rounded-[10px] border border-black/[0.07] bg-[#F5F6F7]/70 p-3.5 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <code className="font-mono-num text-[12.5px] font-semibold text-[#047857] bg-[#ECFDF5] border border-[#A7F3D0] px-2 py-0.5 rounded-[5px]">
                  {item.cmd}
                </code>
                <span className="font-mono-num text-[11px] text-[#71717A] truncate">
                  {item.example}
                </span>
              </div>
              <p className="text-[12px] text-[#52525B] leading-relaxed">{item.desc}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Create Bot Modal */}
      <SheetDrawer
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        size="md"
        title="Kết nối Bot Telegram mới"
        subtitle="Comey sẽ xác thực token qua Telegram và tự động gắn Webhook bảo mật lên Cloudflare Edge."
        footer={
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="cm-btn cm-btn-secondary"
            >
              Hủy bỏ
            </button>
            <button
              type="submit"
              form="tg-create-form"
              disabled={creating}
              className="cm-btn cm-btn-primary"
            >
              <PaperPlaneTilt size={15} weight="duotone" />
              {creating ? 'Đang kết nối...' : 'Kết nối & Đồng bộ Webhook'}
            </button>
          </div>
        }
      >
        <form id="tg-create-form" onSubmit={handleCreate} className="space-y-4">
          <div>
            <label
              htmlFor="tg-bot-token"
              className="block text-[12.5px] font-medium text-[#09090B] mb-1.5"
            >
              Telegram Bot Token (từ @BotFather)
            </label>
            <input
              id="tg-bot-token"
              type="password"
              required
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder="123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
              className="cm-input font-mono-num"
            />
            <p className="text-[11.5px] text-[#71717A] mt-1">
              Token được mã hóa AES-GCM ngay khi lưu và không bao giờ hiển thị lại ra ngoài.
            </p>
          </div>

          <div className="grid sm:grid-cols-2 gap-3.5">
            <div>
              <label
                htmlFor="tg-bot-name"
                className="block text-[12.5px] font-medium text-[#09090B] mb-1.5"
              >
                Tên hiển thị (tùy chọn)
              </label>
              <input
                id="tg-bot-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Bot Check Tiền Shop"
                className="cm-input"
              />
            </div>

            <div>
              <label
                htmlFor="tg-default-bank"
                className="block text-[12.5px] font-medium text-[#09090B] mb-1.5"
              >
                Tài khoản mặc định cho lệnh /qr
              </label>
              <select
                id="tg-default-bank"
                value={defaultBankAccountId}
                onChange={(e) => setDefaultBankAccountId(e.target.value)}
                className="cm-input"
              >
                <option value="">Tự động (Tài khoản đầu tiên)</option>
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {getBankMeta(acc.bankCode).name} - {acc.accountNumber}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor="tg-chat-ids"
              className="block text-[12.5px] font-medium text-[#09090B] mb-1.5"
            >
              Chat ID được phép (có thể để trống trước)
            </label>
            <input
              id="tg-chat-ids"
              type="text"
              value={allowedChatIds}
              onChange={(e) => setAllowedChatIds(e.target.value)}
              placeholder="VD: 987654321, -1001234567890"
              className="cm-input font-mono-num"
            />
            <p className="text-[11.5px] text-[#71717A] mt-1">
              Nếu chưa biết Chat ID, hãy cứ bấm Kết nối trước rồi mở Bot trên Telegram gõ{' '}
              <code className="font-mono-num">/start</code> — Bot sẽ trả về chính xác Chat ID cho
              bạn.
            </p>
          </div>

          <label
            htmlFor="tg-notify-incoming"
            className="flex items-start gap-2.5 rounded-[8px] border border-black/[0.08] bg-[#FAFAFA] p-3.5 text-[12.5px] text-[#52525B] cursor-pointer"
          >
            <input
              id="tg-notify-incoming"
              type="checkbox"
              checked={notifyIncoming}
              onChange={(e) => setNotifyIncoming(e.target.checked)}
              className="h-4 w-4 shrink-0 mt-0.5 rounded accent-[#047857]"
            />
            <span>
              <span className="font-semibold text-[#09090B] block mb-0.5">
                Tự động báo biến động Tiền vào &amp; Tiền ra + Tự xóa ảnh QR
              </span>
              Mỗi khi có email tiền vào hoặc tiền ra, Bot tự báo ngắn gọn tới các Chat ID được phép
              và tự động xóa ảnh VietQR trong chat khi khớp tiền về.
            </span>
          </label>

          {formError && (
            <div className="rounded-[8px] bg-rose-50 border border-rose-200 px-3 py-2 text-[12.5px] font-medium text-[#DC2626]">
              {formError}
            </div>
          )}
        </form>
      </SheetDrawer>

      {/* Edit Bot & Chat IDs Modal */}
      <SheetDrawer
        open={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        size="md"
        title={`Cấu hình Bot ${editTarget?.name ?? ''}`}
        subtitle="Cập nhật danh sách Chat ID được phép tra cứu, tài khoản /qr mặc định và chế độ báo tiền."
        footer={
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditTarget(null)}
              className="cm-btn cm-btn-secondary"
            >
              Hủy bỏ
            </button>
            <button
              type="submit"
              form="tg-edit-form"
              disabled={savingEdit}
              className="cm-btn cm-btn-primary"
            >
              {savingEdit ? 'Đang lưu...' : 'Lưu thay đổi'}
            </button>
          </div>
        }
      >
        <form id="tg-edit-form" onSubmit={handleSaveEdit} className="space-y-4">
          <div>
            <label
              htmlFor="tg-edit-name"
              className="block text-[12.5px] font-medium text-[#09090B] mb-1.5"
            >
              Tên Bot
            </label>
            <input
              id="tg-edit-name"
              type="text"
              required
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              className="cm-input"
            />
          </div>

          <div>
            <label
              htmlFor="tg-edit-chats"
              className="block text-[12.5px] font-medium text-[#09090B] mb-1.5"
            >
              Danh sách Chat ID được phép (phân tách bằng dấu phẩy)
            </label>
            <input
              id="tg-edit-chats"
              type="text"
              value={editChats}
              onChange={(e) => setEditChats(e.target.value)}
              placeholder="987654321, -1001234567890"
              className="cm-input font-mono-num"
            />
          </div>

          <div>
            <label
              htmlFor="tg-edit-bank"
              className="block text-[12.5px] font-medium text-[#09090B] mb-1.5"
            >
              Tài khoản ngân hàng mặc định
            </label>
            <select
              id="tg-edit-bank"
              value={editBankId}
              onChange={(e) => setEditBankId(e.target.value)}
              className="cm-input"
            >
              <option value="">Tự động (Tài khoản đầu tiên / mọi tài khoản)</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {getBankMeta(acc.bankCode).name} - {acc.accountNumber}
                </option>
              ))}
            </select>
          </div>

          <label
            htmlFor="tg-edit-notify"
            className="flex items-start gap-2.5 rounded-[8px] border border-black/[0.08] bg-[#FAFAFA] p-3.5 text-[12.5px] text-[#52525B] cursor-pointer"
          >
            <input
              id="tg-edit-notify"
              type="checkbox"
              checked={editNotify}
              onChange={(e) => setEditNotify(e.target.checked)}
              className="h-4 w-4 shrink-0 mt-0.5 rounded accent-[#047857]"
            />
            <span>
              <span className="font-semibold text-[#09090B] block mb-0.5">
                Tự động báo biến động Tiền vào &amp; Tiền ra + Tự xóa ảnh QR
              </span>
              Tự động báo cả tiền vào lẫn tiền ra tới các Chat ID trên và tự xóa ảnh VietQR sau khi
              nhận đủ tiền.
            </span>
          </label>

          {editError && (
            <div className="rounded-[8px] bg-rose-50 border border-rose-200 px-3 py-2 text-[12.5px] font-medium text-[#DC2626]">
              {editError}
            </div>
          )}
        </form>
      </SheetDrawer>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="Gỡ kết nối Bot Telegram?"
        description={`Comey sẽ hủy đăng ký Webhook của "${deleteTarget?.name ?? ''}" trên Telegram và xóa cấu hình khỏi Workspace.`}
        confirmLabel="Gỡ Bot"
        destructive
        onConfirm={handleDeleteConfirmed}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
