/**
 * `pnpm lint` with per-rule warning budgets.
 *
 * `eslint --max-warnings N` caps the TOTAL number of warnings, so one rule can
 * grow while another shrinks and the gate stays green -- exactly the case a
 * debt ratchet exists to catch. This runs ESLint once (the same type-aware run
 * the old command did), then compares each rule's count against
 * lint-budget.json.
 *
 * A rule that starts warning without a budget fails too, so a newly enabled
 * rule is a deliberate decision recorded in the file rather than noise that
 * slips in under the total. Lower a number when you pay the debt down; raise
 * one only together with the reason.
 */
import { readFileSync } from 'node:fs';
import { ESLint } from 'eslint';

const budget = JSON.parse(readFileSync(new URL('./lint-budget.json', import.meta.url), 'utf8'));

const eslint = new ESLint();
const results = await eslint.lintFiles(['src', 'extensions', 'ui']);

const counts = new Map();
let errorCount = 0;
for (const result of results) {
  for (const message of result.messages) {
    if (message.severity === 2) {
      errorCount += 1;
    } else {
      const rule = message.ruleId ?? 'parse-error';
      counts.set(rule, (counts.get(rule) ?? 0) + 1);
    }
  }
}

const formatter = await eslint.loadFormatter('stylish');
process.stdout.write(await formatter.format(results));

let failed = errorCount > 0;
for (const [rule, max] of Object.entries(budget)) {
  const count = counts.get(rule) ?? 0;
  if (count > max) {
    console.error(`lint ratchet: ${rule}: ${count} warnings, budget ${max}`);
    failed = true;
  }
}
for (const [rule, count] of counts) {
  if (!(rule in budget)) {
    console.error(`lint ratchet: ${rule}: ${count} warnings with no budget`);
    failed = true;
  }
}

if (failed) {
  process.exitCode = 1;
} else {
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  console.log(`lint ratchet ok: ${total} warnings across ${counts.size} rules`);
}
