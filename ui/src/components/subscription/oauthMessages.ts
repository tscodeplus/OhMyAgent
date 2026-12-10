/**
 * The OAuth providers live in pi-mono, which is upstream code we never edit,
 * so their prompts, option labels and error messages arrive as English
 * strings. The UI translates them by matching here, and anything unmatched
 * falls back to the provider's original text instead of being hidden.
 */

type Translate = (key: string, options?: Record<string, string>) => string;

const PROMPT_KEYS: Record<string, string> = {
  'Complete login in your browser, or paste the authorization code / redirect URL here:':
    'settings.subscriptions.oauthPrompt.completeLogin',
  'Complete sign-in in your browser, or paste the authorization code / redirect URL here:':
    'settings.subscriptions.oauthPrompt.completeSignIn',
  'Complete login in your browser, or paste the final redirect URL here:':
    'settings.subscriptions.oauthPrompt.finalRedirect',
  'Paste the code Anthropic shows after you sign in:':
    'settings.subscriptions.oauthPrompt.anthropicCode',
  'Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here:':
    'settings.subscriptions.oauthPrompt.googleContinue',
  'GitHub Enterprise URL/domain (blank for github.com)':
    'settings.subscriptions.oauthPrompt.githubEnterprise',
  'Paste the authorization code or full redirect URL:':
    'settings.subscriptions.oauthPrompt.pasteAuthCode',
  'Paste the authorization code (or full redirect URL):':
    'settings.subscriptions.oauthPrompt.pasteAuthCode',
};

const SELECT_KEYS: Record<string, string> = {
  'Select OpenAI Codex login method:': 'settings.subscriptions.oauthSelect.codexMethod',
  'Select Anthropic login method:': 'settings.subscriptions.oauthSelect.anthropicMethod',
};

const OPTION_KEYS: Record<string, string> = {
  'Browser login (default)': 'settings.subscriptions.oauthSelectOption.browser',
  'Device code login (headless)': 'settings.subscriptions.oauthSelectOption.deviceCode',
  'Copy code login (headless)': 'settings.subscriptions.oauthSelectOption.copyCode',
  'Sign in with browser (recommended)':
    'settings.subscriptions.oauthSelectOption.browserRecommended',
  'Sign in with device code (when signing in from another device)':
    'settings.subscriptions.oauthSelectOption.deviceCodeOtherDevice',
};

const ERROR_KEYS: Record<string, string> = {
  'Login cancelled': 'settings.subscriptions.oauthError.loginCancelled',
  'Device flow timed out': 'settings.subscriptions.oauthError.deviceFlowTimeout',
  'Device flow timed out after one or more slow_down responses. This is often caused by clock drift in WSL or VM environments. Please sync or restart the VM clock and try again.':
    'settings.subscriptions.oauthError.deviceFlowSlowDownTimeout',
  'Device authorization expired.':
    'settings.subscriptions.oauthError.deviceAuthorizationExpiredGeneric',
  'Device authorization was denied.':
    'settings.subscriptions.oauthError.deviceAuthorizationDeniedGeneric',
  'xAI device code expired': 'settings.subscriptions.oauthError.deviceCodeExpired',
  'xAI device authorization was denied':
    'settings.subscriptions.oauthError.deviceAuthorizationDeniedGeneric',
  'OAuth state mismatch': 'settings.subscriptions.oauthError.stateMismatch',
  'State mismatch': 'settings.subscriptions.oauthError.stateMismatch',
  'Missing authorization code': 'settings.subscriptions.oauthError.missingAuthCode',
  'Missing OAuth state': 'settings.subscriptions.oauthError.missingOAuthState',
  'Paste the full callback URL from the browser':
    'settings.subscriptions.oauthError.pasteFullCallbackUrl',
  'Sign-in was canceled': 'settings.subscriptions.oauthError.signInCancelled',
  'Google did not grant access to the Google AI Ultra plan. Try signing in again.':
    'settings.subscriptions.oauthError.googlePlanDenied',
  'Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.':
    'settings.subscriptions.oauthError.googleSignInAgain',
  'Invalid GitHub Enterprise URL/domain':
    'settings.subscriptions.oauthError.invalidGithubEnterprise',
  'Invalid device token response': 'settings.subscriptions.oauthError.invalidDeviceTokenResponse',
  'fetch failed': 'settings.subscriptions.oauthError.networkError',
  'Failed to fetch': 'settings.subscriptions.oauthError.networkError',
};

interface ErrorPattern {
  pattern: RegExp;
  key: string;
  params?: (match: RegExpMatchArray) => Record<string, string>;
}

const ERROR_PATTERNS: ErrorPattern[] = [
  {
    pattern: /^(.+) device authorization expired\. Please restart login\.$/,
    key: 'settings.subscriptions.oauthError.deviceAuthorizationExpired',
    params: (m) => ({ provider: m[1] ?? '' }),
  },
  {
    pattern: /^(.+) device authorization was denied\.$/,
    key: 'settings.subscriptions.oauthError.deviceAuthorizationDenied',
    params: (m) => ({ provider: m[1] ?? '' }),
  },
  {
    pattern: /^(.+) login was denied\.$/,
    key: 'settings.subscriptions.oauthError.loginDenied',
    params: (m) => ({ provider: m[1] ?? '' }),
  },
  {
    pattern: /^(.+) device token request failed with status (\d+).*$/,
    key: 'settings.subscriptions.oauthError.deviceTokenRequestFailed',
    params: (m) => ({ provider: m[1] ?? '', status: m[2] ?? '' }),
  },
  {
    pattern: /^Device flow failed: (.+)$/,
    key: 'settings.subscriptions.oauthError.deviceFlowFailed',
    params: (m) => ({ detail: m[1] ?? '' }),
  },
  {
    pattern: /^HTTP request failed\. status=(\d+).*$/,
    key: 'settings.subscriptions.oauthError.httpFailed',
    params: (m) => ({ status: m[1] ?? '' }),
  },
  {
    pattern: /^Google sign-in failed: (.+)$/,
    key: 'settings.subscriptions.oauthError.googleSignInFailed',
    params: (m) => ({ detail: m[1] ?? '' }),
  },
  {
    pattern: /^The pasted callback URL must start with (.+)$/,
    key: 'settings.subscriptions.oauthError.callbackUrlPrefix',
    params: (m) => ({ uri: m[1] ?? '' }),
  },
  {
    pattern: /^Authorization failed: (.+)$/,
    key: 'settings.subscriptions.oauthError.authorizationFailed',
    params: (m) => ({ detail: m[1] ?? '' }),
  },
  {
    pattern: /^Unknown .+ (?:login|sign-in) method: (.+)$/,
    key: 'settings.subscriptions.oauthError.unknownLoginMethod',
    params: (m) => ({ method: m[1] ?? '' }),
  },
  {
    pattern: /^(\d{3}) [^:]+: .*$/,
    key: 'settings.subscriptions.oauthError.httpFailed',
    params: (m) => ({ status: m[1] ?? '' }),
  },
];

/** Prompt text shown by PromptModal (text/secret prompts). */
export function translateAuthPrompt(message: string, t: Translate): string {
  const key = PROMPT_KEYS[message];
  if (key) return t(key);
  const signIn = message.match(/^Sign in to (.+):$/);
  if (signIn) {
    return t('settings.subscriptions.oauthPrompt.signInTo', { provider: signIn[1] ?? '' });
  }
  const enter = message.match(/^Enter (.+)$/);
  if (enter) {
    return t('settings.subscriptions.oauthPrompt.enterValue', { name: enter[1] ?? '' });
  }
  return message;
}

/** Message shown by SelectModal. */
export function translateAuthSelect(message: string, t: Translate): string {
  const key = SELECT_KEYS[message];
  if (key) return t(key);
  const signIn = message.match(/^Sign in to (.+):$/);
  if (signIn) {
    return t('settings.subscriptions.oauthSelect.signInTo', { provider: signIn[1] ?? '' });
  }
  return message;
}

/** Option label shown by SelectModal. */
export function translateAuthOption(label: string, t: Translate): string {
  const key = OPTION_KEYS[label];
  return key ? t(key) : label;
}

/** Error text from a login flow or an API response body. */
export function translateAuthError(message: string, t: Translate): string {
  const key = ERROR_KEYS[message];
  if (key) return t(key);

  for (const rule of ERROR_PATTERNS) {
    const match = message.match(rule.pattern);
    if (match) return t(rule.key, rule.params?.(match));
  }
  return message;
}

const API_ERROR_KEYS: Record<string, string> = {
  invalid_request_id: 'settings.subscriptions.apiError.invalidRequestId',
  invalid_response: 'settings.subscriptions.apiError.invalidResponse',
  no_pending_request: 'settings.subscriptions.apiError.noPendingRequest',
  invalid_provider_id: 'settings.subscriptions.apiError.invalidProviderId',
  unknown_provider: 'settings.subscriptions.apiError.unknownProvider',
  oauth_client_incomplete: 'settings.subscriptions.apiError.oauthClientIncomplete',
  oauth_client_save_failed: 'settings.subscriptions.apiError.oauthClientSaveFailed',
  oauth_client_required: 'settings.subscriptions.apiError.oauthClientRequired',
  oauth_client_not_needed: 'settings.subscriptions.apiError.oauthClientNotNeeded',
  no_credentials: 'settings.subscriptions.apiError.noCredentials',
};

/** `apiRequest` throws plain `{status, message, body}` objects, not `Error`s. */
export function errorMessage(err: unknown): string | null {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return null;
}

function apiErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object' || !('body' in err)) return null;
  const body = (err as { body?: unknown }).body;
  if (!body || typeof body !== 'object' || !('code' in body)) return null;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/**
 * Human text for a failed API call: a code the route tagged is translated,
 * anything else falls back to the server message (translated when it matches
 * a known login-flow string) and finally to `fallbackKey`.
 */
export function translateApiError(err: unknown, t: Translate, fallbackKey: string): string {
  const code = apiErrorCode(err);
  if (code) {
    const key = API_ERROR_KEYS[code];
    if (key) return t(key);
  }
  const message = errorMessage(err);
  if (message) return translateAuthError(message, t);
  return t(fallbackKey);
}
