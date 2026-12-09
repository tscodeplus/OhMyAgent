import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'ui/**',
      'desktop/**',
      'skills/**',
      'data/**',
      // Vendored pi-mono fork — replaced wholesale on upgrades, so local lint
      // findings here can never be fixed durably.
      'src/pi-mono/**',
      '**/*.d.ts',
    ],
  },
  {
    files: ['src/**/*.ts', 'extensions/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      // src/index.ts turns any unhandled rejection into process.exit(1), so an
      // unawaited promise is a gateway outage rather than a style issue.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      // Type-only imports are erased; keeping them as value imports makes a
      // module graph look live when it is not, and a circular import that only
      // exists in the type layer still costs a resolution at startup. Autofixable
      // (eslint --fix), so it can be enforced without manual churn.
      //
      // `disallowTypeAnnotations: false` keeps the inline `import('x').T` form
      // this codebase uses to annotate a dependency without creating a module
      // edge. That form is already erased at compile time, so forbidding it
      // would only produce 94 rewrites with no runtime effect.
      '@typescript-eslint/consistent-type-imports': ['error', { disallowTypeAnnotations: false }],
      '@typescript-eslint/no-explicit-any': 'warn',
      // Dead bindings are the cheapest kind of debt to find: an import that
      // nothing uses keeps a module graph alive, a local that is never read is
      // a leftover from a deleted branch. TS's own noUnusedLocals is off (it
      // would fail the build on every WIP), so the lint rule is the only gate.
      //
      // caughtErrors stays 'none' on purpose: 122 catch bindings are currently
      // unused, and rewriting them to `catch {` would be churn that finds no
      // dead code -- a swallowed error is a separate review question, not an
      // unused variable.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          args: 'after-used',
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  {
    // Layering: the kernel must not depend on a concrete channel extension.
    // Shared primitives belong in src/channel/ (ChatQueue and the rate limiter
    // used to live in channel-feishu / channel-telegram, so disabling one
    // channel broke three others at compile time).
    //
    // Feishu is the known exception: it is still wired into the core directly
    // (bootstrap, composers, WebUI routes), so the files that consume it are
    // listed instead of pretending the rule already holds for it. A NEW file
    // importing channel-feishu fails here -- which is exactly the review we
    // want when the coupling spreads.
    files: ['src/**/*.ts'],
    ignores: [
      'src/app/bootstrap.ts',
      'src/app/types.ts',
      'src/app/composers/feishu-services.ts',
      'src/app/composers/agent-services.ts',
      'src/app/composers/policy-services.ts',
      'src/app/composers/channel-services.ts',
      'src/app/feishu/ws-card-action-handler.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/extensions/channel-*/**'],
              message:
                '内核不得依赖具体通道扩展：通用能力放 src/channel/，通道自身逻辑留在 extensions/。',
            },
          ],
        },
      ],
    },
  },
);
