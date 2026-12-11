/**
 * What the bot pages render while the layer is off (§17.1).
 *
 * `bots:` absent and `bots.enabled: false` are the same *screen* but not the same
 * message: the first means this build was never configured, the second means
 * someone switched it off — and the fix for both is a config edit the hint spells
 * out, because there is no UI that can create a bot (the plan keeps `config.yaml`
 * the source of truth for identity, bindings and policy).
 */

import { useTranslation } from 'react-i18next';
import { BotLayerIcon } from '../../lib/bot-icon';

export default function BotsEmptyState() {
  const { t } = useTranslation('common');
  return (
    <div className="flex h-full items-center justify-center px-8">
      <div className="max-w-md text-center">
        <div className="mb-4 inline-flex h-16 w-16 items-center justify-center rounded-2xl bg-neutral-100 dark:bg-neutral-800">
          <BotLayerIcon
            className="h-8 w-8 text-neutral-400 dark:text-neutral-500"
            strokeWidth={1.5}
          />
        </div>
        <h2 className="text-sm font-semibold text-neutral-800 dark:text-neutral-100">
          {t('bots.empty.title')}
        </h2>
        <p className="mt-2 text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
          {t('bots.empty.hint')}
        </p>
        <pre className="mt-3 overflow-x-auto rounded-md bg-neutral-100 px-3 py-2 text-left font-mono text-[11px] leading-relaxed text-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
          {'bots:\n  enabled: true\n  items:\n    - id: dev\n      agent: coder'}
        </pre>
      </div>
    </div>
  );
}
