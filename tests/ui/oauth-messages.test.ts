/**
 * OAuth providers live in pi-mono, so the WebUI can only localize their copy by
 * matching the English strings it receives. These tests pin the matches the
 * subscription dialogs rely on and the fallback that keeps an unknown provider
 * message visible instead of blanking it.
 */

import { describe, expect, it } from 'vitest';
import {
  translateApiError,
  translateAuthError,
  translateAuthOption,
  translateAuthPrompt,
  translateAuthSelect,
} from '../../ui/src/components/subscription/oauthMessages';

const t = (key: string, options?: Record<string, string>): string => {
  if (!options) return key;
  const params = Object.entries(options)
    .map(([name, value]) => `${name}=${value}`)
    .join(',');
  return `${key}(${params})`;
};

describe('translateAuthPrompt', () => {
  it('translates the browser/manual-code prompts shared by several providers', () => {
    expect(
      translateAuthPrompt(
        'Complete login in your browser, or paste the authorization code / redirect URL here:',
        t,
      ),
    ).toBe('settings.subscriptions.oauthPrompt.completeLogin');
  });

  it('carries the provider name through the template prompt', () => {
    expect(translateAuthPrompt('Sign in to Radius:', t)).toBe(
      'settings.subscriptions.oauthPrompt.signInTo(provider=Radius)',
    );
  });

  it('leaves an unknown provider message untouched', () => {
    expect(translateAuthPrompt('Something new from upstream', t)).toBe(
      'Something new from upstream',
    );
  });
});

describe('translateAuthSelect', () => {
  it('translates select messages and option labels', () => {
    expect(translateAuthSelect('Select Anthropic login method:', t)).toBe(
      'settings.subscriptions.oauthSelect.anthropicMethod',
    );
    expect(translateAuthOption('Copy code login (headless)', t)).toBe(
      'settings.subscriptions.oauthSelectOption.copyCode',
    );
  });

  it('keeps an unknown option label', () => {
    expect(translateAuthOption('New upstream option', t)).toBe('New upstream option');
  });
});

describe('translateAuthError', () => {
  it('translates fixed messages', () => {
    expect(translateAuthError('Login cancelled', t)).toBe(
      'settings.subscriptions.oauthError.loginCancelled',
    );
    expect(translateAuthError('OAuth state mismatch', t)).toBe(
      'settings.subscriptions.oauthError.stateMismatch',
    );
  });

  it('translates provider-prefixed and parameterized failures', () => {
    expect(translateAuthError('Device authorization expired.', t)).toBe(
      'settings.subscriptions.oauthError.deviceAuthorizationExpiredGeneric',
    );
    expect(
      translateAuthError('Radius device authorization expired. Please restart login.', t),
    ).toBe('settings.subscriptions.oauthError.deviceAuthorizationExpired(provider=Radius)');
    expect(translateAuthError('xAI device authorization was denied', t)).toBe(
      'settings.subscriptions.oauthError.deviceAuthorizationDeniedGeneric',
    );
    expect(translateAuthError('HTTP request failed. status=502; url=https://x; body=oops', t)).toBe(
      'settings.subscriptions.oauthError.httpFailed(status=502)',
    );
    expect(
      translateAuthError(
        'The pasted callback URL must start with http://localhost:1455/auth/callback',
        t,
      ),
    ).toBe(
      'settings.subscriptions.oauthError.callbackUrlPrefix(uri=http://localhost:1455/auth/callback)',
    );
  });

  it('leaves an unknown error text untouched', () => {
    expect(translateAuthError('Provider said no (HTTP 418)', t)).toBe(
      'Provider said no (HTTP 418)',
    );
  });
});

describe('translateApiError', () => {
  it('prefers the code a route tagged', () => {
    const err = {
      status: 400,
      message: 'Both the OAuth client ID and client secret are required',
      body: { code: 'oauth_client_incomplete' },
    };
    expect(translateApiError(err, t, 'common.submitError')).toBe(
      'settings.subscriptions.apiError.oauthClientIncomplete',
    );
  });

  it('falls back to the message, translating known login-flow text', () => {
    expect(
      translateApiError(
        { status: 500, message: 'Missing authorization code' },
        t,
        'common.submitError',
      ),
    ).toBe('settings.subscriptions.oauthError.missingAuthCode');
  });

  it('uses the caller fallback when an error has no message', () => {
    expect(translateApiError({ status: 500 }, t, 'common.submitError')).toBe('common.submitError');
  });
});
