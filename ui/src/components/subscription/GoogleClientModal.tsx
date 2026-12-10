import { useState, useCallback, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import Button from '../ui/Button';
import Input from '../ui/Input';

interface GoogleClientModalProps {
  providerName: string;
  /** A client pair is already saved; empty fields reuse it. */
  configured: boolean;
  onSubmit: (clientId: string, clientSecret: string) => Promise<void>;
  onClose: () => void;
}

/** Error objects thrown by `apiRequest` carry `message`, but are not `Error`s. */
function errorMessage(err: unknown): string | null {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return null;
}

/**
 * Collects the app-owned Google OAuth client pair before the login flow.
 * The secret is write-only: the API only reports whether a pair is stored.
 */
export default function GoogleClientModal({
  providerName,
  configured,
  onSubmit,
  onClose,
}: GoogleClientModalProps) {
  const { t } = useTranslation('common');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      const id = clientId.trim();
      const secret = clientSecret.trim();

      if (!id && !secret && !configured) {
        setError(t('settings.subscriptions.googleClient.required'));
        return;
      }
      if ((id.length === 0) !== (secret.length === 0)) {
        setError(t('settings.subscriptions.googleClient.bothRequired'));
        return;
      }

      setSubmitting(true);
      setError('');
      try {
        await onSubmit(id, secret);
      } catch (err: unknown) {
        setError(errorMessage(err) ?? t('settings.subscriptions.googleClient.saveFailed'));
        setSubmitting(false);
      }
    },
    [clientId, clientSecret, configured, onSubmit, t],
  );

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/50 backdrop-blur-sm">
      <div className="bg-white dark:bg-neutral-900 rounded-xl border border-neutral-200 dark:border-neutral-800 shadow-xl p-6 max-w-md w-full mx-4">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {providerName}
          </h3>
          <button
            onClick={onClose}
            disabled={submitting}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="text-sm text-neutral-600 dark:text-neutral-400 mb-1">
          {t('settings.subscriptions.googleClient.description')}
        </p>
        {configured && (
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mb-3">
            {t('settings.subscriptions.googleClient.configuredHint')}
          </p>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col gap-3 mt-3">
          <Input
            label={t('settings.subscriptions.googleClient.clientId')}
            value={clientId}
            onChange={(e) => {
              setClientId(e.target.value);
              setError('');
            }}
            placeholder="1234567890-xxxxxxxx.apps.googleusercontent.com"
            autoFocus
            autoComplete="off"
          />
          <Input
            label={t('settings.subscriptions.googleClient.clientSecret')}
            type="password"
            value={clientSecret}
            onChange={(e) => {
              setClientSecret(e.target.value);
              setError('');
            }}
            placeholder="GOCSPX-..."
            autoComplete="off"
          />

          {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}

          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={onClose}
              disabled={submitting}
            >
              {t('common.cancel')}
            </Button>
            <Button variant="primary" size="sm" type="submit" disabled={submitting}>
              {submitting
                ? t('settings.subscriptions.loggingIn')
                : t('settings.subscriptions.googleClient.continue')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
