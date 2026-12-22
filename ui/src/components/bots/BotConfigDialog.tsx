import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Select from '../ui/Select';
import MultiSelect from '../ui/MultiSelect';
import Textarea from '../ui/Textarea';
import Toggle from '../ui/Toggle';
import type { BotConfigInput, BotConfigView, BotPolicyConfig } from '../../types/bots';

/** The channels `botChannelSchema` accepts, in the order the form offers them. */
const CHANNELS = ['feishu', 'telegram', 'wechat', 'qq', 'webui'];

interface BotConfigDialogProps {
  open: boolean;
  /** Null = create. */
  bot: BotConfigView | null;
  agents: Array<{ id: string; name: string }>;
  workers: Array<{ id: string }>;
  /** Schema defaults for a new bot, served by `GET /api/bots/config`. */
  policyDefaults: BotPolicyConfig;
  /** Base channels plus configured account-scoped keys (`telegram:<id>`). */
  channelOptions?: string[];
  /** Resolves to whether the write landed; a failure keeps the dialog open. */
  onSave: (input: BotConfigInput) => Promise<boolean>;
  onClose: () => void;
}

interface FormState {
  id: string;
  name: string;
  agent: string;
  personaAppend: string;
  memoryScope: string;
  workers: string[];
  channels: Array<{ channel: string; chat: string }>;
  policy: BotPolicyConfig;
}

function toForm(
  bot: BotConfigView | null,
  defaults: BotPolicyConfig,
  firstAgent: string,
): FormState {
  return {
    id: bot?.id ?? '',
    name: bot?.name ?? '',
    agent: bot?.agent ?? firstAgent,
    personaAppend: bot?.personaAppend ?? '',
    memoryScope: bot?.memoryScope ?? '',
    workers: bot?.workers ?? [],
    channels: bot?.channels.map((channel) => ({ ...channel })) ?? [],
    policy: structuredClone(bot?.policy ?? defaults),
  };
}

/** A comma-separated text field for a string[] policy value. */
function listText(values: string[]): string {
  return values.join(', ');
}

function parseList(text: string): string[] {
  return text
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

export default function BotConfigDialog({
  open,
  bot,
  agents,
  workers,
  policyDefaults,
  channelOptions,
  onSave,
  onClose,
}: BotConfigDialogProps) {
  const { t } = useTranslation('common');
  const isNew = bot === null;
  const firstAgent = agents[0]?.id ?? '';
  const [form, setForm] = useState<FormState>(() => toForm(bot, policyDefaults, firstAgent));
  const [denyTools, setDenyTools] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    const next = toForm(bot, policyDefaults, firstAgent);
    setForm(next);
    setDenyTools(listText(next.policy.deny_tools));
    setError('');
    setSaving(false);
    // `firstAgent` is derived from a list that changes with the config; the
    // dialog only re-seeds on open or when the edited bot changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, bot, policyDefaults]);

  const patch = (part: Partial<FormState>) => setForm((prev) => ({ ...prev, ...part }));
  const patchPolicy = (part: Partial<BotPolicyConfig>) =>
    setForm((prev) => ({ ...prev, policy: { ...prev.policy, ...part } }));

  const agentOptions = useMemo(
    () =>
      agents.length > 0
        ? agents.map((agent) => ({ value: agent.id, label: `${agent.name} (${agent.id})` }))
        : [{ value: '', label: t('settings.bots.form.noAgents') }],
    [agents, t],
  );
  const workerOptions = useMemo(
    () => workers.map((worker) => ({ value: worker.id, label: worker.id })),
    [workers],
  );
  const channelChoices = useMemo(() => {
    const keys = new Set<string>(channelOptions?.length ? channelOptions : CHANNELS);
    for (const base of CHANNELS) keys.add(base);
    return [...keys];
  }, [channelOptions]);

  const submit = async () => {
    if (!form.id.trim()) return setError(t('settings.bots.form.idRequired'));
    if (!form.name.trim()) return setError(t('settings.bots.form.nameRequired'));
    if (!form.agent) return setError(t('settings.bots.form.agentRequired'));
    setError('');
    setSaving(true);
    const ok = await onSave({
      id: form.id.trim(),
      name: form.name.trim(),
      agent: form.agent,
      personaAppend: form.personaAppend,
      memoryScope: form.memoryScope.trim() || `bot:${form.id.trim()}`,
      workers: form.workers,
      channels: form.channels.filter((channel) => channel.chat.trim()),
      policy: {
        ...form.policy,
        deny_tools: parseList(denyTools),
      },
    });
    setSaving(false);
    if (ok) onClose();
  };

  const sectionTitle = (key: string) => (
    <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400 dark:text-neutral-500">
      {t(key)}
    </p>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={t(isNew ? 'settings.bots.form.createTitle' : 'settings.bots.form.editTitle')}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" onClick={() => void submit()} loading={saving}>
            {t('common.save')}
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        {error && (
          <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
            {error}
          </p>
        )}

        <section className="space-y-3">
          {sectionTitle('settings.bots.form.identity')}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input
              label={t('settings.bots.form.id')}
              required
              value={form.id}
              disabled={!isNew}
              placeholder="dev"
              onChange={(event) => {
                const id = event.target.value;
                patch({
                  id,
                  // A new bot's memory scope is derived until the operator
                  // types their own: one less field to get wrong.
                  memoryScope:
                    !bot && (form.memoryScope === '' || form.memoryScope === `bot:${form.id}`)
                      ? id
                        ? `bot:${id}`
                        : ''
                      : form.memoryScope,
                });
              }}
            />
            <Input
              label={t('settings.bots.form.name')}
              required
              value={form.name}
              placeholder={t('settings.bots.form.namePlaceholder')}
              onChange={(event) => patch({ name: event.target.value })}
            />
            <Select
              label={t('settings.bots.form.agent')}
              required
              value={form.agent}
              onChange={(event) => patch({ agent: event.target.value })}
              options={agentOptions}
            />
            <Input
              label={t('settings.bots.form.memoryScope')}
              value={form.memoryScope}
              placeholder="bot:dev"
              onChange={(event) => patch({ memoryScope: event.target.value })}
            />
          </div>
          <p className="-mt-1 text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500">
            {t('settings.bots.form.memoryScopeHint')}
          </p>
          <Textarea
            label={t('settings.bots.form.personaAppend')}
            value={form.personaAppend}
            placeholder={t('settings.bots.form.personaAppendPlaceholder')}
            onChange={(event) => patch({ personaAppend: event.target.value })}
          />
        </section>

        <section className="space-y-3 border-t border-neutral-100 pt-4 dark:border-neutral-800">
          {sectionTitle('settings.bots.form.routing')}
          <MultiSelect
            label={t('settings.bots.form.workers')}
            allLabel={t('settings.bots.form.noWorkers')}
            options={workerOptions}
            values={form.workers}
            onChange={(values) => patch({ workers: values })}
            formatSummary={(labels) => labels.join(', ')}
            searchPlaceholder={t('settings.bots.form.searchWorkers')}
            clearLabel={t('settings.bots.form.clear')}
            emptyLabel={t('settings.bots.form.noWorkerOptions')}
          />

          <div className="space-y-2">
            <p className="text-[12px] font-medium text-neutral-700 dark:text-neutral-300">
              {t('settings.bots.form.channels')}
            </p>
            {form.channels.length === 0 && (
              <p className="text-[11px] text-neutral-400 dark:text-neutral-500">
                {t('settings.bots.form.noChannels')}
              </p>
            )}
            {form.channels.map((channel, index) => (
              <div key={index} className="flex items-center gap-2">
                <div className="w-32 shrink-0">
                  <Select
                    compact
                    value={channel.channel}
                    options={(channel.channel && !channelChoices.includes(channel.channel)
                      ? [...channelChoices, channel.channel]
                      : channelChoices
                    ).map((value) => ({ value, label: value }))}
                    onChange={(event) => {
                      const channels = [...form.channels];
                      channels[index] = { ...channel, channel: event.target.value };
                      patch({ channels });
                    }}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <Input
                    compact
                    value={channel.chat}
                    placeholder={channel.channel === 'webui' ? '*' : 'oc_xxx'}
                    onChange={(event) => {
                      const channels = [...form.channels];
                      channels[index] = { ...channel, chat: event.target.value };
                      patch({ channels });
                    }}
                  />
                </div>
                <button
                  type="button"
                  aria-label={t('settings.bots.form.removeChannel')}
                  onClick={() => patch({ channels: form.channels.filter((_, i) => i !== index) })}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-red-600 dark:hover:bg-neutral-800"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                patch({ channels: [...form.channels, { channel: 'feishu', chat: '' }] })
              }
            >
              <Plus size={12} />
              {t('settings.bots.form.addChannel')}
            </Button>
          </div>
        </section>

        <section className="space-y-3 border-t border-neutral-100 pt-4 dark:border-neutral-800">
          {sectionTitle('settings.bots.form.policy')}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Input
              label={t('settings.bots.form.maxConcurrency')}
              type="number"
              min={1}
              value={form.policy.max_concurrency}
              onChange={(event) =>
                patchPolicy({ max_concurrency: Number(event.target.value) || 1 })
              }
            />
            <Input
              label={t('settings.bots.form.maxJobsPerHour')}
              type="number"
              min={1}
              value={form.policy.max_jobs_per_hour}
              onChange={(event) =>
                patchPolicy({ max_jobs_per_hour: Number(event.target.value) || 1 })
              }
            />
            <Input
              label={t('settings.bots.form.maxWallClock')}
              type="number"
              min={1}
              value={form.policy.max_wall_clock_ms}
              onChange={(event) =>
                patchPolicy({ max_wall_clock_ms: Number(event.target.value) || 1 })
              }
            />
            <Input
              label={t('settings.bots.form.firstOutputTimeout')}
              type="number"
              min={0}
              value={form.policy.first_output_timeout_ms}
              onChange={(event) =>
                patchPolicy({ first_output_timeout_ms: Number(event.target.value) || 0 })
              }
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input
              label={t('settings.bots.form.denyTools')}
              value={denyTools}
              placeholder="shell, file_write"
              onChange={(event) => setDenyTools(event.target.value)}
            />
          </div>
          <div className="flex items-center justify-between rounded-lg border border-neutral-200 px-3 py-2 dark:border-neutral-800">
            <span className="text-[12px] text-neutral-700 dark:text-neutral-300">
              {t('settings.bots.form.allowElevated')}
            </span>
            <Toggle
              checked={form.policy.allow_elevated}
              ariaLabel={t('settings.bots.form.allowElevated')}
              onChange={(checked) => patchPolicy({ allow_elevated: checked })}
            />
          </div>
        </section>
      </div>
    </Modal>
  );
}
