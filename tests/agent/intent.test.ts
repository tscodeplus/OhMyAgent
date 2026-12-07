import { describe, it, expect } from 'vitest';
import {
  detectIntentDomain,
  isToolVisibleForIntent,
  type IntentDomain,
} from '../../src/agent/intent.js';
import { CORE_TOOL_NAMES } from '../../src/tools/tool-search/classifier.js';

describe('detectIntentDomain', () => {
  it('returns undefined for empty or very long messages', () => {
    expect(detectIntentDomain('')).toBeUndefined();
    expect(detectIntentDomain('   ')).toBeUndefined();
    expect(detectIntentDomain('x'.repeat(501))).toBeUndefined();
  });

  it('detects code domain (zh + en)', () => {
    expect(detectIntentDomain('帮我跑一下测试')?.domain).toBe('code');
    expect(detectIntentDomain('修复一下这个 bug 报错')?.domain).toBe('code');
    expect(detectIntentDomain('please refactor this code and run the test')?.domain).toBe('code');
  });

  it('detects web domain', () => {
    expect(detectIntentDomain('搜索一下今天的新闻')?.domain).toBe('web');
    expect(detectIntentDomain('search for the latest rust release')?.domain).toBe('web');
  });

  it('detects multimedia domain', () => {
    expect(detectIntentDomain('帮我生成一张图片')?.domain).toBe('multimedia');
    expect(detectIntentDomain('draw an image of a cat')?.domain).toBe('multimedia');
  });

  it('detects memory domain', () => {
    expect(detectIntentDomain('记住我喜欢喝美式咖啡')?.domain).toBe('memory');
    expect(detectIntentDomain('remember that I prefer dark mode')?.domain).toBe('memory');
  });

  it('detects project-management domain', () => {
    expect(detectIntentDomain('提醒我明天下午三点开会')?.domain).toBe('project-management');
    expect(detectIntentDomain('add a todo for the release')?.domain).toBe('project-management');
  });

  it('detects bare-chat for short social filler', () => {
    expect(detectIntentDomain('你好')?.domain).toBe('bare-chat');
    expect(detectIntentDomain('谢谢！')?.domain).toBe('bare-chat');
    expect(detectIntentDomain('hello!')?.domain).toBe('bare-chat');
    expect(detectIntentDomain('👍')?.domain).toBe('bare-chat');
  });

  it('returns undefined for ordinary task messages with no confident domain', () => {
    // No keyword hit, no chitchat pattern → keep full profile surface
    expect(detectIntentDomain('帮我把这份文档总结一下要点')).toBeUndefined();
  });

  it('does not classify long social-ish messages as bare-chat', () => {
    expect(detectIntentDomain('你好'.repeat(40))).toBeUndefined(); // > 60 chars
  });
});

describe('isToolVisibleForIntent', () => {
  it('always keeps forced-core tools (bridges + IM interaction)', () => {
    for (const domain of ['bare-chat', 'code', 'web'] as IntentDomain[]) {
      expect(isToolVisibleForIntent('tool_search', domain)).toBe(true);
      expect(isToolVisibleForIntent('tool_call', domain)).toBe(true);
      expect(isToolVisibleForIntent('ask_user_question', domain)).toBe(true);
      expect(isToolVisibleForIntent('send_message', domain)).toBe(true);
    }
  });

  it('never narrows a core primitive out of the declaration block', () => {
    // Regression for a measured cache defect: the declaration block is part of
    // the request head, so a domain-matched turn that dropped `shell` re-billed
    // the conversation — and the turn after it, when the surface came back.
    // Narrowing exists to shrink the on-demand CATALOG (deferred tools are
    // already hidden from the prompt), not the always-needed primitives.
    for (const domain of [
      'bare-chat',
      'code',
      'web',
      'multimedia',
      'memory',
      'project-management',
    ] as IntentDomain[]) {
      for (const name of CORE_TOOL_NAMES) {
        expect(isToolVisibleForIntent(name, domain)).toBe(true);
      }
    }
  });

  it('bare-chat narrows the on-demand catalog, keeps the core primitives', () => {
    expect(isToolVisibleForIntent('memory_recall', 'bare-chat')).toBe(true);
    expect(isToolVisibleForIntent('session_summarize', 'bare-chat')).toBe(true);
    expect(isToolVisibleForIntent('web_search', 'bare-chat')).toBe(false);
    expect(isToolVisibleForIntent('file_search', 'bare-chat')).toBe(false);
    expect(isToolVisibleForIntent('image_generation', 'bare-chat')).toBe(false);
  });

  it('code domain keeps file/shell family, drops web/media', () => {
    expect(isToolVisibleForIntent('file_read', 'code')).toBe(true);
    expect(isToolVisibleForIntent('file_edit', 'code')).toBe(true);
    expect(isToolVisibleForIntent('grep', 'code')).toBe(true);
    expect(isToolVisibleForIntent('shell', 'code')).toBe(true);
    expect(isToolVisibleForIntent('web_search', 'code')).toBe(false);
    expect(isToolVisibleForIntent('image_generation', 'code')).toBe(false);
  });

  it('web domain keeps web family, drops other domains\u2019 tools', () => {
    expect(isToolVisibleForIntent('web_search', 'web')).toBe(true);
    expect(isToolVisibleForIntent('web_fetch', 'web')).toBe(true);
    expect(isToolVisibleForIntent('download_file', 'web')).toBe(true);
    expect(isToolVisibleForIntent('image_generation', 'web')).toBe(false);
    expect(isToolVisibleForIntent('task_create', 'web')).toBe(false);
  });

  it('MCP tools are exempt from narrowing in every domain (live excel-mcp regression)', () => {
    // The turn that exposed this: "搜索 worksheet 然后 mcp__excel_mcp__worksheet …"
    // matched the `web` intent and dropped every mcp__* tool from the surface,
    // which made tool_search return an MCP-less catalog (server may never match).
    for (const domain of [
      'bare-chat',
      'code',
      'web',
      'multimedia',
      'memory',
      'project-management',
    ] as IntentDomain[]) {
      expect(isToolVisibleForIntent('mcp__excel_mcp__worksheet', domain)).toBe(true);
      expect(isToolVisibleForIntent('mcp__filesystem__read_text_file', domain)).toBe(true);
    }
  });

  it('multimedia domain keeps media generation and channel senders', () => {
    expect(isToolVisibleForIntent('image_generation', 'multimedia')).toBe(true);
    expect(isToolVisibleForIntent('image-generation', 'multimedia')).toBe(true);
    expect(isToolVisibleForIntent('video_generation', 'multimedia')).toBe(true);
    expect(isToolVisibleForIntent('feishu_send_media', 'multimedia')).toBe(true);
    expect(isToolVisibleForIntent('web_search', 'multimedia')).toBe(false);
    expect(isToolVisibleForIntent('task_create', 'multimedia')).toBe(false);
  });

  it('memory domain keeps the memory family', () => {
    expect(isToolVisibleForIntent('memory_recall', 'memory')).toBe(true);
    expect(isToolVisibleForIntent('memory_store', 'memory')).toBe(true);
    expect(isToolVisibleForIntent('memory_doctor', 'memory')).toBe(true);
    expect(isToolVisibleForIntent('web_search', 'memory')).toBe(false);
    expect(isToolVisibleForIntent('image_generation', 'memory')).toBe(false);
  });

  it('keeps the retrieval tools on a back-reference that narrows to memory', () => {
    // The defect this guards: 「还记得 / 记一下」 are memory-domain keywords, so the
    // turn that most needs "did I write this down" narrowed the surface to the
    // memory family — `notes_search` and `session_search` vanished from the
    // visible tools *and* from the tool_search catalog built out of them.
    const domain = detectIntentDomain('还记得上次那个命令吗')?.domain;
    expect(domain).toBe('memory');
    expect(isToolVisibleForIntent('notes_search', domain!)).toBe(true);
    expect(isToolVisibleForIntent('session_search', domain!)).toBe(true);

    const surface = [
      'memory_recall',
      'session_summarize',
      'notes_search',
      'session_search',
      'shell',
      'web_search',
    ];
    // core primitives survive (cache-safe declaration block), the rest of the
    // catalog does not.
    expect(surface.filter((name) => isToolVisibleForIntent(name, domain!))).toEqual([
      'memory_recall',
      'session_summarize',
      'notes_search',
      'session_search',
      'shell',
    ]);
  });

  it('keeps them whatever domain a back-reference happens to narrow to', () => {
    // A back-reference does not always land on `memory`: 「上次那个 web 搜索为什么
    // 失败」 is a `web` turn. An exemption written into one domain's patterns would
    // cover only the first case, and the next retrieval tool would have to be
    // remembered in every list.
    expect(detectIntentDomain('上次那个 web 搜索为什么失败了')?.domain).toBe('web');
    for (const domain of [
      'bare-chat',
      'code',
      'web',
      'multimedia',
      'memory',
      'project-management',
    ] as IntentDomain[]) {
      expect(isToolVisibleForIntent('notes_search', domain)).toBe(true);
      expect(isToolVisibleForIntent('session_search', domain)).toBe(true);
    }
  });

  it('project-management keeps task/todo/cron/brief family', () => {
    expect(isToolVisibleForIntent('task_create', 'project-management')).toBe(true);
    expect(isToolVisibleForIntent('task_get', 'project-management')).toBe(true);
    expect(isToolVisibleForIntent('todo_write', 'project-management')).toBe(true);
    expect(isToolVisibleForIntent('brief', 'project-management')).toBe(true);
    expect(isToolVisibleForIntent('web_search', 'project-management')).toBe(false);
    expect(isToolVisibleForIntent('image_generation', 'project-management')).toBe(false);
  });
});
