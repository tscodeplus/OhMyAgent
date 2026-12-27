/**
 * Deterministic interruption-intent classifier for the foreground dialogue
 * layer.
 *
 * It runs on a finalized user transcript during a barge-in / active turn and
 * decides whether the speaker is acknowledging, steering, aborting, or asking
 * for status. Whole-utterance matching keeps substantive corrections such as
 * "不是，是昨天的" from being mistaken for a backchannel.
 */

import { isBackchannel } from '../turn-detector.js';
import type { IntentResult } from './types.js';

export interface ClassifyDialogueIntentOptions {
  language?: string;
  activeTurn?: boolean;
  pendingQuestion?: boolean;
  pendingApproval?: boolean;
}

const ABORT_ZH_RE =
  /^(?:请|麻烦|帮我|给我|你|那就|那|快|赶紧|先)*(?:停(?:下|止|一下|一停|下来|手)?|别(?:弄|做|干|跑|继续|动)?(?:了)?|不要(?:弄|做|干|跑|继续|动)?(?:了)?|先别(?:弄|做|干)?(?:了)?|取消(?:掉)?|算了|不(?:弄|做|搞|用|要|干)了|够了|暂停|终止)(?:吧|啊|呀|了|啦|嘛|一下|谢谢|好吗|好不好|算了)*$/u;

const ABORT_EN_RE =
  /^(?:please\s+|just\s+|hey\s+|ok\s+|okay\s+|now\s+)*(?:stop(?:\s+(?:it|that|this|now|please|everything|all|the\s+task|working|doing\s+that))?|cancel(?:\s+(?:it|that|this|everything|all|the\s+task))?|abort(?:\s+(?:it|that|this|the\s+task))?|never\s*mind(?:\s+(?:it|that))?|nevermind(?:\s+(?:it|that))?|forget\s+(?:it|that)|quit|pause)(?:\s+(?:please|now|thanks|thank\s+you|ok|okay))*$/i;

const QUERY_ZH_LEAD = '(?:请问|麻烦|现在|目前|当前|那|那就|嗯|诶|哎|喂|你)*';
const QUERY_ZH_TAIL = '(?:了|呢|啊|呀|啦|嘛|吗|吧|谢谢|请问|没有|没)*';

const QUERY_ZH_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^${QUERY_ZH_LEAD}(?:怎么样了|怎么样|怎样了|怎样|咋样了|咋样|进展怎么样|进展如何|进展呢|进展|进度怎么样|进度如何|进度呢|进度|当前进度|现在进度|状态怎么样|状态如何|状态呢|状态|什么情况|啥情况|怎么回事|咋回事)${QUERY_ZH_TAIL}$`,
    'u',
  ),
  new RegExp(
    `^${QUERY_ZH_LEAD}(?:还要(?:多久|多长时间|多少时间|等多久|几分钟)(?:才能好|能好|才能完成|能完成|才能做完|能做完)?|多久(?:才能)?(?:好|完成|做完)|需要(?:多久|多长时间)(?:才能好|能好|才能完成|能完成)?|得(?:多久|多长时间)|大概(?:多久|多长时间)|大约(?:多久|多长时间)|还有多久)${QUERY_ZH_TAIL}$`,
    'u',
  ),
  new RegExp(
    `^${QUERY_ZH_LEAD}(?:好了(?:吗|没|没有)|好没好|好没|完了(?:吗|没|没有)|(?:做完|弄完|完成|搞定|结束|忙完)(?:了)?(?:吗|没|没有)|(?:行|可以)了吗)${QUERY_ZH_TAIL}$`,
    'u',
  ),
  new RegExp(
    `^${QUERY_ZH_LEAD}(?:到哪了|到哪儿了|到哪一步了|做到哪了|做到哪一步了|进行到哪了|现在到哪了|到什么地方了|到哪一步|到哪|到哪儿|做到哪|进行到哪)${QUERY_ZH_TAIL}$`,
    'u',
  ),
  new RegExp(
    `^${QUERY_ZH_LEAD}(?:你)?(?:正在|在)?(?:干|做|忙)(?:嘛|什么|啥)(?:呢)?${QUERY_ZH_TAIL}$`,
    'u',
  ),
];

const QUERY_EN_PATTERNS: readonly RegExp[] = [
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:whats|what\s+is|what)\s+(?:(?:the|your)\s+)?(?:status|progress)(?:\s+(?:update|now|please))*$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:any\s+)?(?:status|progress)(?:\s+(?:update|now|please))*$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:hows|how\s+is|how)\s+(?:it|things|this|the\s+task|the\s+job)\s+going(?:\s+(?:now|so\s+far|please))*$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:hows|how\s+is|how)\s+(?:it|things|this)\s+coming(?:\s+along)?(?:\s+(?:now|please))*$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:how\s+long(?:\s+(?:more|left|now|to\s+go|until\s+(?:done|finished|it\s+done|it\s+finished)|will\s+it\s+take|does\s+it\s+take|is\s+it\s+going\s+to\s+take|is\s+it\s+gonna\s+take))*|how\s+much\s+longer)$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:are\s+(?:you|we)|is\s+it)\s+(?:done|finished)(?:\s+(?:yet|now|already|please))*$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:done|finished)\s+yet(?:\s+please)?$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:what\s+are\s+you|what\s+you)\s+(?:doing|working\s+on|up\s+to)(?:\s+now)?$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:whats|what\s+is)\s+going\s+on(?:\s+now)?$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:where\s+are\s+(?:you|we)|where\s+is\s+it)(?:\s+(?:now|at))*$/,
  /^(?:(?:hey|so|um|uh|ok|okay|now)\s+)*(?:wheres\s+it\s+at|what\s+step\s+are\s+(?:you|we)\s+on|which\s+step)(?:\s+now)?$/,
];

const CONTINUE_ZH_RE =
  /^(?:嗯|恩|好的?|行|对|是|哦|噢|啊|那|那就|请|麻烦)*(?:继续|接着|往下|然后呢|说下去|继续说|继续讲|接着来|接着讲)(?:吧|啊|呀|了|啦|嘛|一下|继续|谢谢|好吗|好不好)*$/u;

const CONTINUE_EN_RE =
  /^(?:(?:ok|okay|yeah|yes|alright|right|sure|and|then)\s+)*(?:please\s+)?(?:continue|go\s+on|keep\s+going|carry\s+on|proceed|keep\s+it\s+up)(?:\s+(?:please|now|then|ok|okay))*$/i;

const AMBIGUOUS_ZH_SINGLE: ReadonlySet<string> = new Set([
  '那个',
  '这个',
  '什么',
  '啥',
  '哎',
  '诶',
  '呃',
  '额',
  '唔',
]);

const AMBIGUOUS_EN_SINGLE: ReadonlySet<string> = new Set([
  'what',
  'huh',
  'hm',
  'hmm',
  'um',
  'uh',
  'er',
  'erm',
  'well',
  'like',
  'maybe',
  'wait',
  'sorry',
  'meh',
  'who',
  'why',
]);

function normalizeIntentText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isAbortIntent(normalized: string, compact: string): boolean {
  return ABORT_ZH_RE.test(compact) || ABORT_EN_RE.test(normalized);
}

function isQueryStatusIntent(normalized: string, compact: string): boolean {
  if (QUERY_ZH_PATTERNS.some((pattern) => pattern.test(compact))) return true;
  return QUERY_EN_PATTERNS.some((pattern) => pattern.test(normalized));
}

function isContinueIntent(normalized: string, compact: string): boolean {
  return CONTINUE_ZH_RE.test(compact) || CONTINUE_EN_RE.test(normalized);
}

function isAmbiguousSingle(normalized: string, compact: string): boolean {
  if (!normalized) return true;
  const words = normalized.split(' ').filter(Boolean);
  if (words.length === 1 && AMBIGUOUS_EN_SINGLE.has(words[0]!)) return true;
  return AMBIGUOUS_ZH_SINGLE.has(compact) && compact.length <= 4;
}

/**
 * Classify an interruption utterance. Order is intentional:
 * abort -> queryStatus -> backchannel -> steer.
 */
export function classifyDialogueIntent(
  text: string,
  opts: ClassifyDialogueIntentOptions = {},
): IntentResult {
  const raw = typeof text === 'string' ? text : '';
  const normalized = normalizeIntentText(raw);
  const compact = normalized.replace(/\s+/g, '');

  if (!compact) {
    return { intent: 'steer', confidence: 'low', reason: 'empty utterance defaults to steer' };
  }

  if (isAbortIntent(normalized, compact)) {
    return { intent: 'abort', confidence: 'high', reason: 'whole-utterance stop command' };
  }

  if (isQueryStatusIntent(normalized, compact)) {
    if (opts.activeTurn === false) {
      return {
        intent: 'queryStatus',
        confidence: 'low',
        reason: 'status query with no active turn',
      };
    }
    return { intent: 'queryStatus', confidence: 'high', reason: 'whole-utterance status query' };
  }

  if (isBackchannel(raw, opts.language) || isContinueIntent(normalized, compact)) {
    if (opts.pendingQuestion || opts.pendingApproval) {
      return {
        intent: 'backchannel',
        confidence: 'low',
        reason: 'backchannel candidate while a question or approval is pending',
      };
    }
    return { intent: 'backchannel', confidence: 'high', reason: 'whole-utterance backchannel' };
  }

  if (isAmbiguousSingle(normalized, compact)) {
    return {
      intent: 'steer',
      confidence: 'low',
      reason: 'ambiguous single word defaults to steer',
    };
  }
  return { intent: 'steer', confidence: 'high', reason: 'substantive speech routed to steer' };
}
