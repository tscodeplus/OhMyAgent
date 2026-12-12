import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Select from '../ui/Select';
import MultiSelect from '../ui/MultiSelect';
import Textarea from '../ui/Textarea';
import type { WorkerConfigInput, WorkerConfigView } from '../../types/bots';

/** The harness ids `workerSectionSchema` accepts. */
const HARNESSES = ['codex', 'claude', 'pi', 'dsh', 'exec'];

/**
 * What `exec` scripts run under by default for an OS: PowerShell is the native
 * shell of Windows, bash of everything else (pwsh is a rare install there).
 *
 * Only a starting value: the field stays editable, and an existing worker's
 * saved value is never replaced by it.
 */
function defaultExecShell(os: string): string {
  return os === 'windows' ? 'powershell' : 'bash';
}

interface WorkerConfigDialogProps {
  open: boolean;
  /** Null = create. */
  worker: WorkerConfigView | null;
  /** Resolves to whether the write landed; a failure keeps the dialog open. */
  onSave: (input: WorkerConfigInput) => Promise<boolean>;
  onClose: () => void;
}

interface FormState {
  id: string;
  host: string;
  port: string;
  user: string;
  keyPath: string;
  hostKeyChecking: string;
  os: string;
  runner: string;
  shell: string;
  execShell: string;
  harnesses: string[];
  workspaceRoots: string;
  stateDir: string;
  elevatedRoot: string;
}

function toForm(worker: WorkerConfigView | null): FormState {
  return {
    id: worker?.id ?? '',
    host: worker?.host ?? '',
    port: String(worker?.port ?? 8022),
    user: worker?.user ?? '',
    keyPath: worker?.keyPath ?? '',
    hostKeyChecking: worker?.hostKeyChecking ?? 'accept-new',
    os: worker?.os ?? 'windows',
    runner: worker?.runner ?? '',
    shell: worker?.shell ?? 'node',
    // A saved worker keeps its own choice; a new one starts from its OS.
    execShell: worker?.execShell ?? defaultExecShell(worker?.os ?? 'windows'),
    harnesses: worker?.harnesses ?? [],
    workspaceRoots: (worker?.workspaceRoots ?? []).join('\n'),
    stateDir: worker?.stateDir ?? '',
    elevatedRoot: worker?.elevatedRoot ?? '',
  };
}

export default function WorkerConfigDialog({
  open,
  worker,
  onSave,
  onClose,
}: WorkerConfigDialogProps) {
  const { t } = useTranslation('common');
  const isNew = worker === null;
  const [form, setForm] = useState<FormState>(() => toForm(worker));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(toForm(worker));
    setError('');
    setSaving(false);
  }, [open, worker]);

  const patch = (part: Partial<FormState>) => setForm((prev) => ({ ...prev, ...part }));

  const submit = async () => {
    if (!form.id.trim()) return setError(t('settings.bots.form.idRequired'));
    if (!form.host.trim()) return setError(t('settings.bots.form.hostRequired'));
    if (!form.user.trim()) return setError(t('settings.bots.form.userRequired'));
    if (!form.keyPath.trim()) return setError(t('settings.bots.form.keyRequired'));
    if (!form.runner.trim()) return setError(t('settings.bots.form.runnerRequired'));
    const port = Number(form.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return setError(t('settings.bots.form.portInvalid'));
    }
    setError('');
    setSaving(true);
    const ok = await onSave({
      id: form.id.trim(),
      host: form.host.trim(),
      port,
      user: form.user.trim(),
      keyPath: form.keyPath.trim(),
      hostKeyChecking: form.hostKeyChecking,
      os: form.os,
      runner: form.runner.trim(),
      shell: form.shell.trim() || 'node',
      execShell: form.execShell,
      harnesses: form.harnesses,
      workspaceRoots: form.workspaceRoots
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      stateDir: form.stateDir.trim() || undefined,
      elevatedRoot: form.elevatedRoot.trim() || undefined,
    });
    setSaving(false);
    if (ok) onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={t(
        isNew ? 'settings.bots.form.createWorkerTitle' : 'settings.bots.form.editWorkerTitle',
      )}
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
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Input
              label={t('settings.bots.form.id')}
              required
              value={form.id}
              disabled={!isNew}
              placeholder="win-main"
              onChange={(event) => patch({ id: event.target.value })}
            />
            <Input
              label={t('settings.bots.form.host')}
              required
              value={form.host}
              placeholder="192.168.1.203"
              onChange={(event) => patch({ host: event.target.value })}
            />
            <Input
              label={t('settings.bots.form.port')}
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onChange={(event) => patch({ port: event.target.value })}
            />
            <Input
              label={t('settings.bots.form.user')}
              required
              value={form.user}
              placeholder="ThinkPad"
              onChange={(event) => patch({ user: event.target.value })}
            />
            <Input
              label={t('settings.bots.form.keyPath')}
              required
              value={form.keyPath}
              placeholder="~/.ssh/id_ed25519"
              onChange={(event) => patch({ keyPath: event.target.value })}
            />
            <Select
              label={t('settings.bots.form.hostKeyChecking')}
              value={form.hostKeyChecking}
              options={[
                { value: 'accept-new', label: 'accept-new' },
                { value: 'strict', label: 'strict' },
              ]}
              onChange={(event) => patch({ hostKeyChecking: event.target.value })}
            />
            <Select
              label={t('settings.bots.form.os')}
              value={form.os}
              options={[
                { value: 'windows', label: 'windows' },
                { value: 'linux', label: 'linux' },
                { value: 'darwin', label: 'darwin' },
              ]}
              // Picking an OS refills exec_shell with that platform's native
              // shell; the field below stays editable for the odd box that has
              // the other one installed.
              onChange={(event) => {
                const os = event.target.value;
                patch({ os, execShell: defaultExecShell(os) });
              }}
            />
            <Input
              label={t('settings.bots.form.runner')}
              required
              value={form.runner}
              placeholder="E:/Tools/oma-runner/runner.js"
              onChange={(event) => patch({ runner: event.target.value })}
            />
            <Input
              label={t('settings.bots.form.shell')}
              value={form.shell}
              placeholder="node"
              onChange={(event) => patch({ shell: event.target.value })}
            />
            <Select
              label={t('settings.bots.form.execShell')}
              value={form.execShell}
              options={[
                { value: 'powershell', label: 'powershell' },
                { value: 'bash', label: 'bash' },
              ]}
              onChange={(event) => patch({ execShell: event.target.value })}
            />
          </div>
          <p className="text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500">
            {t('settings.bots.form.execShellHint')}
          </p>
        </section>

        <section className="space-y-3 border-t border-neutral-100 pt-4 dark:border-neutral-800">
          <MultiSelect
            label={t('settings.bots.form.harnesses')}
            allLabel={t('settings.bots.form.noHarnesses')}
            options={HARNESSES.map((harness) => ({ value: harness, label: harness }))}
            values={form.harnesses}
            onChange={(values) => patch({ harnesses: values })}
            formatSummary={(labels) => labels.join(', ')}
            searchPlaceholder={t('settings.bots.form.searchHarnesses')}
            clearLabel={t('settings.bots.form.clear')}
            emptyLabel={t('settings.bots.form.noHarnessOptions')}
          />
          <Textarea
            label={t('settings.bots.form.workspaceRoots')}
            value={form.workspaceRoots}
            placeholder={'E:/Code\nD:/work'}
            onChange={(event) => patch({ workspaceRoots: event.target.value })}
          />
          <p className="text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500">
            {t('settings.bots.form.workspaceRootsHint')}
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Input
              label={t('settings.bots.form.stateDir')}
              value={form.stateDir}
              placeholder="E:/Tools/oma-runner/state"
              onChange={(event) => patch({ stateDir: event.target.value })}
            />
            <Input
              label={t('settings.bots.form.elevatedRoot')}
              value={form.elevatedRoot}
              placeholder="E:/Tools/oma-elevated"
              onChange={(event) => patch({ elevatedRoot: event.target.value })}
            />
          </div>
        </section>
      </div>
    </Modal>
  );
}
