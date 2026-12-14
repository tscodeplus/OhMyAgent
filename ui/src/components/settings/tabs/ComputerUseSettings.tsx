import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfigDirty, type SettingsTabHandle } from '../useConfigDirty';
import { apiRequest } from '../../../utils/api';
import { useToast } from '../../ui/Toast';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import Toggle from '../../ui/Toggle';
import Spinner from '../../ui/Spinner';
import { COMPUTER_REQUIRED_RULES } from '../requiredFields';

interface ComputerUseSettingsProps {
  tabId?: string;
  registerHandle?: (tabId: string, handle: SettingsTabHandle | null) => void;
  onDirtyChange?: (tabId: string, dirty: boolean) => void;
}

export default function ComputerUseSettings({
  tabId = 'computer',
  registerHandle,
  onDirtyChange,
}: ComputerUseSettingsProps) {
  const { t } = useTranslation('common');
  const { showToast } = useToast();
  const { config, loading, dirtyCount, getField, setField, requiredError } = useConfigDirty(
    tabId,
    registerHandle,
    onDirtyChange,
    undefined,
    COMPUTER_REQUIRED_RULES,
  );

  // The helper token lives in `.env` (`CUA_HELPER_TOKEN`), not `config.yaml`:
  // the config keeps only the `${CUA_HELPER_TOKEN}` reference. The input is
  // deliberately local state — binding it to the config field would make the
  // form save a copy of the secret into `config.yaml`.
  const [helperToken, setHelperToken] = useState('');
  const [helperTokenConfigured, setHelperTokenConfigured] = useState(false);
  const [savingHelperToken, setSavingHelperToken] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ vars?: Record<string, { configured?: boolean }> }>('/api/config/env')
      .then((res) => {
        if (!cancelled) setHelperTokenConfigured(!!res.vars?.CUA_HELPER_TOKEN?.configured);
      })
      .catch(() => {
        // Status is advisory; the Save button still works without it.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const saveHelperToken = async () => {
    const token = helperToken.trim();
    if (!token || savingHelperToken) return;
    setSavingHelperToken(true);
    try {
      await apiRequest('/api/config/env', {
        method: 'PUT',
        body: JSON.stringify({ CUA_HELPER_TOKEN: token }),
      });
      setHelperToken('');
      setHelperTokenConfigured(true);
      // Have the pending config save write the reference (the server already
      // updated config.yaml, so this is idempotent).
      setField('computerUse.windowsHelper.token', '${CUA_HELPER_TOKEN}');
      showToast(t('settings.saved'), 'success');
    } catch {
      showToast(t('settings.saveError'), 'error');
    } finally {
      setSavingHelperToken(false);
    }
  };

  // Warn before leaving the page if there are unsaved changes
  useEffect(() => {
    if (dirtyCount === 0) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirtyCount]);

  if (loading)
    return (
      <div className="flex justify-center py-8">
        <Spinner />
      </div>
    );
  if (!config)
    return <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('common.error')}</p>;

  const cu = (config.computerUse as Record<string, unknown>) || {};
  const cuSsh = (cu.ssh as Record<string, unknown>) || {};
  const cuNode = (cu.node as Record<string, unknown>) || {};
  const cuHelper = (cu.windowsHelper as Record<string, unknown>) || {};

  // Required markers only apply to the fields of the selected provider
  // (mirrors COMPUTER_REQUIRED_RULES gating; 'auto'/'local' need nothing).
  const sshSelected =
    (getField('computerUse.enabled', !!cu.enabled) as boolean) &&
    (getField('computerUse.provider', String(cu.provider || 'auto')) as string) === 'ssh';
  const nodeSelected =
    (getField('computerUse.enabled', !!cu.enabled) as boolean) &&
    (getField('computerUse.provider', String(cu.provider || 'auto')) as string) === 'node';
  const helperSelected =
    (getField('computerUse.enabled', !!cu.enabled) as boolean) &&
    (getField('computerUse.provider', String(cu.provider || 'auto')) as string) ===
      'windows-helper';

  return (
    <div className="space-y-6">
      <section>
        <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 mb-3">
          {t('settings.computer.title')}
        </h3>
        <div className="space-y-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
              {t('settings.computer.enabled')}
            </label>
            <Toggle
              checked={getField('computerUse.enabled', !!cu.enabled) as boolean}
              onChange={(v) => setField('computerUse.enabled', v)}
            />
          </div>
          <Select
            label="Provider"
            value={getField('computerUse.provider', String(cu.provider || 'auto')) as string}
            onChange={(e) => setField('computerUse.provider', e.target.value)}
            options={['auto', 'local', 'node', 'ssh', 'windows-helper'].map((v) => ({
              value: v,
              label: v,
            }))}
          />
        </div>
      </section>

      <section>
        <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 mb-3">
          {t('settings.computer.ssh')}
        </h3>
        <div className="space-y-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4">
          <Input
            label="Host"
            required={sshSelected}
            error={requiredError('computerUse.ssh.host')}
            value={getField('computerUse.ssh.host', String(cuSsh.host || '')) as string}
            onChange={(e) => setField('computerUse.ssh.host', e.target.value)}
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              label="User"
              required={sshSelected}
              error={requiredError('computerUse.ssh.user')}
              value={getField('computerUse.ssh.user', String(cuSsh.user || '')) as string}
              onChange={(e) => setField('computerUse.ssh.user', e.target.value)}
            />
            <Input
              label="Port"
              type="number"
              value={getField('computerUse.ssh.port', String(cuSsh.port || 22)) as string}
              onChange={(e) => setField('computerUse.ssh.port', e.target.value)}
            />
          </div>
          <Input
            label="Key Path"
            required={sshSelected}
            error={requiredError('computerUse.ssh.keyPath')}
            value={getField('computerUse.ssh.keyPath', String(cuSsh.keyPath || '')) as string}
            onChange={(e) => setField('computerUse.ssh.keyPath', e.target.value)}
          />
          <Input
            label="Jump Host"
            value={getField('computerUse.ssh.jumpHost', String(cuSsh.jumpHost || '')) as string}
            onChange={(e) => setField('computerUse.ssh.jumpHost', e.target.value)}
          />
        </div>
      </section>

      <section>
        <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 mb-3">
          {t('settings.computer.windowsHelper')}
        </h3>
        <div className="space-y-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4">
          <Input
            label="URL"
            required={helperSelected}
            error={requiredError('computerUse.windowsHelper.url')}
            value={getField('computerUse.windowsHelper.url', String(cuHelper.url || '')) as string}
            onChange={(e) => setField('computerUse.windowsHelper.url', e.target.value)}
          />
          <Input
            label={t('settings.computer.token')}
            type="password"
            required={helperSelected}
            error={requiredError('computerUse.windowsHelper.token')}
            value={helperToken}
            onChange={(e) => setHelperToken(e.target.value)}
            placeholder={
              helperTokenConfigured
                ? t('settings.computer.tokenConfigured')
                : t('settings.computer.tokenPlaceholder')
            }
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => {
                void saveHelperToken();
              }}
              disabled={!helperToken.trim() || savingHelperToken}
              className="px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {t('settings.computer.saveToEnv')}
            </button>
            {helperTokenConfigured && (
              <span className="inline-flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400">
                <span aria-hidden>●</span>
                CUA_HELPER_TOKEN
              </span>
            )}
            <span className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.computer.tokenEnvHint')}
            </span>
          </div>
        </div>
      </section>

      <section>
        <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 mb-3">
          {t('settings.computer.node')}
        </h3>
        <div className="space-y-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4">
          <Input
            label="URL"
            required={nodeSelected}
            error={requiredError('computerUse.node.url')}
            value={getField('computerUse.node.url', String(cuNode.url || '')) as string}
            onChange={(e) => setField('computerUse.node.url', e.target.value)}
          />
        </div>
      </section>
    </div>
  );
}
