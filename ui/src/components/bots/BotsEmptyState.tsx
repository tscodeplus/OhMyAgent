/**
 * What the bot pages render while the layer is off or its setup is incomplete
 * (§17.1). Both cases lead to the same place — Settings → Bot 实验层 — which is
 * where the layer is switched on and its Worker, Bot and entry bindings created.
 */

import { useTranslation } from 'react-i18next';
import { BotLayerIcon } from '../../lib/bot-icon';
import { useSettings } from '../../contexts/SettingsContext';

export default function BotsEmptyState() {
  const { t } = useTranslation('common');
  const { openSettings } = useSettings();

  return (
    <div className="flex h-full items-center justify-center px-8">
      <div className="max-w-md text-center">
        <div className="mb-4 inline-flex h-16 w-16 items-center justify-center rounded-2xl bg-neutral-100 dark:bg-neutral-800">
          <BotLayerIcon
            className="h-8 w-8 text-neutral-400 dark:text-neutral-500"
            strokeWidth={1.5}
          />
        </div>
        <p className="text-sm font-medium text-neutral-800 dark:text-neutral-100">
          {t('bots.empty.prefix')}
          <button
            type="button"
            onClick={() => openSettings('bots')}
            className="rounded text-blue-600 transition-colors hover:text-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-blue-400 dark:hover:text-blue-300"
          >
            {t('bots.empty.settingsLink')}
          </button>
          {t('bots.empty.suffix')}
        </p>
      </div>
    </div>
  );
}
