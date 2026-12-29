import { describe, expect, it, vi } from 'vitest';
import { writeSpokenDigest, type WriteDigestInput } from '../../src/voice/dialogue/writer.js';
import type { DialogueLlmRequest, TaskFacts } from '../../src/voice/dialogue/types.js';

const FACTS: TaskFacts = { files: ['src/pay/retry.ts'], numbers: ['3', '1'] };
const FINAL_TEXT = 'Updated src/pay/retry.ts: retry limit changed from 3 to 1.';
const USER_TEXT = '把重试上限改小一点';
const LANGUAGE = 'Simplified Chinese';

function makeLlm(responses: Array<string | null | Error>): {
  llm: { complete: (req: DialogueLlmRequest) => Promise<string | null> };
  requests: DialogueLlmRequest[];
} {
  const requests: DialogueLlmRequest[] = [];
  let index = 0;
  return {
    requests,
    llm: {
      async complete(req) {
        requests.push(req);
        const next = index < responses.length ? responses[index++] : null;
        if (next instanceof Error) throw next;
        return next ?? null;
      },
    },
  };
}

function baseInput(overrides: Partial<WriteDigestInput> = {}): WriteDigestInput {
  return {
    llm: null,
    language: LANGUAGE,
    userText: USER_TEXT,
    finalText: FINAL_TEXT,
    facts: FACTS,
    maxChars: 400,
    ...overrides,
  };
}

describe('writeSpokenDigest', () => {
  it('parses JSON spoken + followUp', async () => {
    const { llm } = makeLlm([
      JSON.stringify({
        spoken: '已经改好 src/pay/retry.ts 的重试上限，从 3 次调到 1 次。',
        followUp: '要不要我顺手跑一下测试？',
      }),
    ]);

    const result = await writeSpokenDigest(baseInput({ llm }));
    expect(result).toEqual({
      spoken: '已经改好 src/pay/retry.ts 的重试上限，从 3 次调到 1 次。',
      followUp: '要不要我顺手跑一下测试？',
      source: 'llm',
    });
  });

  it('accepts fenced JSON and prose-wrapped JSON', async () => {
    const fenced = makeLlm([
      '```json\n{"spoken":"已经改好 src/pay/retry.ts，从 3 次调到 1 次。"}\n```',
    ]);
    const fencedResult = await writeSpokenDigest(baseInput({ llm: fenced.llm }));
    expect(fencedResult).toEqual({
      spoken: '已经改好 src/pay/retry.ts，从 3 次调到 1 次。',
      source: 'llm',
    });

    const proseWrapped = makeLlm(['Here is the digest: {"spoken":"都处理好了。"}']);
    const proseResult = await writeSpokenDigest(baseInput({ llm: proseWrapped.llm }));
    expect(proseResult).toEqual({ spoken: '都处理好了。', source: 'llm' });
  });

  it('falls back to plain text and strips cautious wrappers', async () => {
    const plain = await writeSpokenDigest(
      baseInput({ llm: makeLlm(['调整完成了，详细改动在屏幕上。']).llm }),
    );
    expect(plain).toEqual({ spoken: '调整完成了，详细改动在屏幕上。', source: 'llm' });

    const wrapped = await writeSpokenDigest(baseInput({ llm: makeLlm(['**调整完成了。**']).llm }));
    expect(wrapped).toEqual({ spoken: '调整完成了。', source: 'llm' });

    const quoted = await writeSpokenDigest(baseInput({ llm: makeLlm(['"调整完成了。"']).llm }));
    expect(quoted).toEqual({ spoken: '调整完成了。', source: 'llm' });

    const fencedPlain = await writeSpokenDigest(
      baseInput({ llm: makeLlm(['```\n调整完成了。\n```']).llm }),
    );
    expect(fencedPlain).toEqual({ spoken: '调整完成了。', source: 'llm' });

    const inlineFenced = await writeSpokenDigest(
      baseInput({ llm: makeLlm(['```调整完成了。```']).llm }),
    );
    expect(inlineFenced).toEqual({ spoken: '调整完成了。', source: 'llm' });
  });

  it('salvages fields from malformed JSON instead of speaking JSON syntax', async () => {
    const { llm } = makeLlm(['{"spoken":"已经改好了。","followUp":"要继续吗？",}']);
    const result = await writeSpokenDigest(baseInput({ llm }));
    expect(result).toEqual({ spoken: '已经改好了。', followUp: '要继续吗？', source: 'llm' });

    const broken = await writeSpokenDigest(baseInput({ llm: makeLlm(['{not valid JSON']).llm }));
    expect(broken).toBeNull();
  });

  it('rejects unbacked numbers and paths from spoken or followUp', async () => {
    const badNumber = await writeSpokenDigest(
      baseInput({ llm: makeLlm(['{"spoken":"把上限改成了 5 次。"}']).llm }),
    );
    expect(badNumber).toBeNull();

    const badPath = await writeSpokenDigest(
      baseInput({ llm: makeLlm(['{"spoken":"改好了 src/pay/other.ts。"}']).llm }),
    );
    expect(badPath).toBeNull();

    const badFollowUp = await writeSpokenDigest(
      baseInput({
        llm: makeLlm(['{"spoken":"已经改好了。","followUp":"总共 9 个文件要提交吗？"}']).llm,
      }),
    );
    expect(badFollowUp).toBeNull();
  });

  it('allows tokens absent from facts when they appear verbatim in the final text', async () => {
    const input = baseInput({
      facts: { files: [], numbers: [] },
      finalText: 'Result saved to build/output.json with 99 lines.',
      llm: makeLlm(['{"spoken":"结果保存在 build/output.json，共 99 行。"}']).llm,
    });
    const result = await writeSpokenDigest(input);
    expect(result).toEqual({
      spoken: '结果保存在 build/output.json，共 99 行。',
      source: 'llm',
    });
  });

  it('retries once with a tighter instruction when over maxChars', async () => {
    const longSpoken = '这是一段非常非常长的口语总结内容需要压缩一下才能符合长度限制。';
    const shortSpoken = '已经处理好了。';
    expect(longSpoken.length).toBeGreaterThan(20);
    const { llm, requests } = makeLlm([
      JSON.stringify({ spoken: longSpoken }),
      JSON.stringify({ spoken: shortSpoken }),
    ]);

    const result = await writeSpokenDigest(baseInput({ llm, maxChars: 20 }));
    expect(result).toEqual({ spoken: shortSpoken, source: 'llm' });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain('Tighter instruction');
    expect(requests[1]!.prompt).toContain('20 characters');
    expect(requests[1]!.prompt).toContain(longSpoken);
  });

  it('keeps over-length text when the compress retry is still over maxChars', async () => {
    const first = '这是一段非常非常长的口语总结内容需要压缩一下才能符合长度限制。';
    const stillLong = '压缩之后还是有一点长的口语总结内容。';
    expect(stillLong.length).toBeGreaterThan(10);
    expect(stillLong.length).toBeLessThan(first.length);
    const { llm, requests } = makeLlm([
      JSON.stringify({ spoken: first }),
      JSON.stringify({ spoken: stillLong }),
    ]);

    const result = await writeSpokenDigest(baseInput({ llm, maxChars: 10 }));
    expect(result).toEqual({ spoken: stillLong, source: 'llm' });
    expect(requests).toHaveLength(2);
  });

  it('keeps the first reply when the compress retry fails or returns nothing', async () => {
    const first = '这是一段非常非常长的口语总结内容需要压缩一下才能符合长度限制。';
    const { llm, requests } = makeLlm([JSON.stringify({ spoken: first }), null]);

    const result = await writeSpokenDigest(baseInput({ llm, maxChars: 10 }));
    expect(result).toEqual({ spoken: first, source: 'llm' });
    expect(requests).toHaveLength(2);

    const emptyRetry = makeLlm([JSON.stringify({ spoken: first }), '   ']);
    const emptyResult = await writeSpokenDigest(baseInput({ llm: emptyRetry.llm, maxChars: 10 }));
    expect(emptyResult).toEqual({ spoken: first, source: 'llm' });
  });

  it('returns null when the LLM is missing, returns null/empty, or throws', async () => {
    expect(await writeSpokenDigest(baseInput({ llm: null }))).toBeNull();
    expect(await writeSpokenDigest(baseInput({ llm: makeLlm([null]).llm }))).toBeNull();
    expect(await writeSpokenDigest(baseInput({ llm: makeLlm(['']).llm }))).toBeNull();
    expect(await writeSpokenDigest(baseInput({ llm: makeLlm(['   ']).llm }))).toBeNull();
    expect(
      await writeSpokenDigest(baseInput({ llm: makeLlm(['{"spoken":"   "}']).llm })),
    ).toBeNull();
    expect(await writeSpokenDigest(baseInput({ llm: makeLlm(['{}']).llm }))).toBeNull();
    expect(
      await writeSpokenDigest(baseInput({ llm: makeLlm([new Error('boom')]).llm })),
    ).toBeNull();
  });

  it('drops followUp when followUpAllowed is false', async () => {
    const { llm, requests } = makeLlm([
      JSON.stringify({ spoken: '已经改好了。', followUp: '要继续吗？' }),
    ]);
    const result = await writeSpokenDigest(baseInput({ llm, followUpAllowed: false }));
    expect(result).toEqual({ spoken: '已经改好了。', source: 'llm' });
    expect('followUp' in (result ?? {})).toBe(false);
    expect(requests[0]!.prompt).toContain('Do not include "followUp"');
  });

  it('builds a prompt containing user text, final text, context, facts, language, and JSON contract', async () => {
    const { llm, requests } = makeLlm([
      '{"spoken":"已经改好 src/pay/retry.ts，从 3 次调到 1 次。"}',
    ]);
    const input = baseInput({
      llm,
      language: 'Japanese',
      maxChars: 120,
      timeoutMs: 1234,
      style: 'concise',
      context: [
        {
          turnId: 'turn-0',
          userText: '上一个请求内容',
          spoken: '上一句口语摘要',
          followUp: '上一句追问',
          status: 'success',
          facts: FACTS,
        },
      ],
    });
    await writeSpokenDigest(input);

    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.system).toContain('voice assistant');
    expect(req.system).toContain('Write for the ear');
    expect(req.system).toContain('Speaking style "concise"');
    expect(req.system).toContain('brief and direct');
    expect(req.system).toContain('{"spoken":"..."');
    expect(req.system).not.toMatch(/openai|anthropic|deepseek|claude|gpt/i);
    expect(req.prompt).toContain('Target language: Japanese');
    expect(req.prompt).toContain(USER_TEXT);
    expect(req.prompt).toContain(FINAL_TEXT);
    expect(req.prompt).toContain('src/pay/retry.ts');
    expect(req.prompt).toContain('3, 1');
    expect(req.prompt).toContain('上一个请求内容');
    expect(req.prompt).toContain('上一句口语摘要');
    expect(req.prompt).toContain('上一句追问');
    expect(req.prompt).toContain('status: success');
    expect(req.prompt).toContain('at most 120 characters');
    expect(req.prompt).toContain('"followUp"');
    expect(req.timeoutMs).toBe(1234);
    expect(req.temperature).toBeTypeOf('number');
    expect(req.maxTokens).toBeTypeOf('number');
  });

  it('handles empty context and missing context gracefully', async () => {
    const { llm, requests } = makeLlm(['{"spoken":"都处理好了。"}']);
    await writeSpokenDigest(baseInput({ llm, context: [] }));
    expect(requests[0]!.prompt).toContain(
      'Recent conversation context (for continuity only):\n(none)',
    );
  });

  it('does not throw when the LLM rejects asynchronously', async () => {
    const llm = { complete: vi.fn().mockRejectedValue(new Error('network down')) };
    await expect(writeSpokenDigest(baseInput({ llm }))).resolves.toBeNull();
  });
});
