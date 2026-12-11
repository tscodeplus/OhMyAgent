import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Link2Off } from 'lucide-react';
import { BotLayerIcon } from '../../lib/bot-icon';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import { cn } from '../../lib/utils';

/**
 * The window that 绑定 Bot / 修改 Bot 绑定 opens for a space.
 *
 * Binding a space decides who answers for the *whole* space — every chat in it is
 * handed to that Bot through `webui:<projectId>` — so the context menu only opens
 * this dialog and the write happens here, on 确定. Nothing is written on a stray
 * tap: the card is the selection, the footer is the commit.
 *
 * One dialog serves both states. Unbound opens with nothing selected, 确定 is
 * already-spent until a card is picked; bound opens with the current Bot marked,
 * 确定 disabled while the selection is still the current one, and 取消绑定 does
 * exactly what it says. A failed write keeps the dialog open — the caller returns
 * whether the request landed, so the operator never gets a closed window with the
 * old binding still in place and no explanation.
 */
export interface BotBindOption {
  id: string;
  name: string;
  /** `bots.<id>.agent`: what the Bot actually is. */
  agentId?: string;
  /** Worker ids the Bot may dispatch to; shown as a count. */
  workers?: string[];
  /** True when this Bot already answers for the space. */
  bound?: boolean;
}

export interface BotBindDialogProps {
  open: boolean;
  /** The space's name, so the window says what it is about. */
  spaceName: string;
  bots: BotBindOption[];
  /** Names of the Bots currently answering here. */
  boundNames: string[];
  /** Resolves to whether the write landed. */
  onBind: (botId: string) => Promise<boolean>;
  onUnbind: () => Promise<boolean>;
  onClose: () => void;
}

export default function BotBindDialog({
  open,
  spaceName,
  bots,
  boundNames,
  onBind,
  onUnbind,
  onClose,
}: BotBindDialogProps) {
  const { t } = useTranslation('common');
  const bound = boundNames.length > 0;
  const current = bots.find((b) => b.bound)?.id ?? null;
  const [selected, setSelected] = useState<string | null>(null);
  const [pending, setPending] = useState<'bind' | 'unbind' | null>(null);

  // Every open starts from the truth: the space's own Bot preselected, nothing
  // when it has none. A selection left over from the last open would let 确定
  // commit a choice the operator never made in this one.
  useEffect(() => {
    if (!open) return;
    setSelected(current);
    setPending(null);
  }, [open, current]);

  const commit = async () => {
    if (!selected || pending) return;
    setPending('bind');
    const ok = await onBind(selected);
    setPending(null);
    if (ok) onClose();
  };

  const release = async () => {
    if (pending) return;
    setPending('unbind');
    const ok = await onUnbind();
    setPending(null);
    if (ok) onClose();
  };

  const canCommit = selected !== null && selected !== current && pending === null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t(bound ? 'bots.bind.titleBound' : 'bots.bind.title')}
      size="sm"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onClose} disabled={pending !== null}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            onClick={() => void commit()}
            disabled={!canCommit}
            loading={pending === 'bind'}
          >
            {t('common.confirm')}
          </Button>
        </div>
      }
    >
      <p className="text-[12px] leading-relaxed text-neutral-500 dark:text-neutral-400">
        {t('bots.bind.forSpace', { name: spaceName })}
      </p>

      {bound && (
        <div className="mt-3 flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 dark:bg-emerald-950/40">
          <Check
            className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
            strokeWidth={2}
          />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-emerald-800 dark:text-emerald-300">
            {t('bots.bind.boundCaption', {
              names: boundNames.join(t('bots.bind.boundSeparator')),
            })}
          </span>
          <button
            type="button"
            onClick={() => void release()}
            disabled={pending !== null}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-emerald-800/80 transition-colors hover:bg-emerald-100 disabled:opacity-50 dark:text-emerald-300/80 dark:hover:bg-emerald-900/60"
          >
            <Link2Off className="h-3 w-3" strokeWidth={1.75} />
            {t('bots.bind.unbindAction')}
          </button>
        </div>
      )}

      <div className="mt-3 max-h-[46vh] space-y-1.5 overflow-y-auto">
        {bots.length === 0 && (
          <p className="rounded-lg border border-dashed border-neutral-300 px-3 py-6 text-center text-[12px] text-neutral-500 dark:border-neutral-700 dark:text-neutral-400">
            {t('bots.bind.none')}
          </p>
        )}
        {bots.map((bot) => {
          const isCurrent = bot.bound === true;
          const isChoice = selected === bot.id;
          return (
            <button
              key={bot.id}
              type="button"
              aria-pressed={isChoice}
              onClick={() => setSelected(bot.id)}
              disabled={pending !== null}
              className={cn(
                'flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
                isCurrent
                  ? 'border-emerald-300 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/30'
                  : 'border-neutral-200 hover:border-neutral-300 hover:bg-neutral-50 dark:border-neutral-800 dark:hover:border-neutral-700 dark:hover:bg-neutral-800/60',
                isChoice && !isCurrent && 'border-neutral-400 dark:border-neutral-600',
                pending !== null && 'opacity-60',
              )}
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900">
                <BotLayerIcon className="h-4 w-4" strokeWidth={1.75} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-[13px] font-medium text-neutral-900 dark:text-neutral-100">
                    {bot.name}
                  </span>
                  {isCurrent && (
                    <span className="shrink-0 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300">
                      {t('bots.bind.current')}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-neutral-500 dark:text-neutral-400">
                  {[
                    bot.agentId,
                    bot.workers?.length
                      ? t('bots.bind.workers', { count: bot.workers.length })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
              {isCurrent ? (
                <Check
                  className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                  strokeWidth={2}
                />
              ) : (
                <span
                  className={cn(
                    'h-4 w-4 shrink-0 rounded-full border',
                    isChoice
                      ? 'border-neutral-900 dark:border-neutral-100'
                      : 'border-neutral-300 dark:border-neutral-600',
                  )}
                />
              )}
            </button>
          );
        })}
      </div>
    </Modal>
  );
}
