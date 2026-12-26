// ---------------------------------------------------------------------------
// Streaming STT/TTS provider layer tests (interfaces, factories, adapters)
// ---------------------------------------------------------------------------
// The DashScope adapters are exercised against an in-process `ws` server that
// speaks the same JSON/binary framing as the real endpoints. No network or API
// key is required.

import { describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  createStreamingSTTProvider,
  listStreamingSTTProviders,
} from '../../src/media-providers/stt/streaming-factory.js';
import { createTTSProvider, listTTSProviders } from '../../src/media-providers/tts/factory.js';
import type { TTSStreamOptions } from '../../src/media-providers/tts/types.js';
import { isInitialSttError } from '../../src/media-providers/stt/streaming.js';
import { resolveRealtimeEndpoint } from '../../src/media-providers/realtime-endpoint.js';

interface TestServer {
  url: string;
  close(): Promise<void>;
}

function createTestServer(
  onConnection: (socket: WebSocket, request: import('node:http').IncomingMessage) => void,
): Promise<TestServer> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', (socket, request) => onConnection(socket, request));
  return new Promise<TestServer>((resolve, reject) => {
    wss.once('listening', () => {
      const address = wss.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Test WebSocketServer has no TCP address'));
        return;
      }
      resolve({
        url: `ws://127.0.0.1:${address.port}/api-ws/v1/inference`,
        close: async () => {
          for (const client of wss.clients) {
            try {
              client.terminate();
            } catch {
              // Already closed.
            }
          }
          await new Promise<void>((done) => wss.close(() => done()));
        },
      });
    });
    wss.once('error', reject);
  });
}

function rawToBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(String(data));
}

function parseJson(data: WebSocket.RawData): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawToBuffer(data).toString('utf8'));
  const record = asRecord(parsed);
  if (!record) throw new Error('Expected JSON object');
  return record;
}

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function headerAction(msg: Record<string, unknown>): string | undefined {
  return asString(asRecord(msg.header)?.action);
}

function headerEvent(msg: Record<string, unknown>): string | undefined {
  return asString(asRecord(msg.header)?.event);
}

function taskIdOf(msg: Record<string, unknown>): string {
  return asString(asRecord(msg.header)?.task_id) ?? '';
}

function sttResult(taskId: string, text: string, sentenceEnd: boolean): unknown {
  return {
    header: { task_id: taskId, event: 'result-generated' },
    payload: { output: { sentence: { text, sentence_end: sentenceEnd } } },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function collectChunks(iterable: AsyncIterable<Buffer>): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

const STT_OPEN_OPTS = {
  model: 'paraformer-realtime-v2',
  language: 'zh-CN',
  sampleRate: 16_000,
  channels: 1 as const,
};

const TTS_STREAM_OPTS: TTSStreamOptions = {
  sampleRate: 24_000,
  channels: 1,
  format: 'pcm_s16le',
};

// ---------------------------------------------------------------------------
// Factories + mock providers
// ---------------------------------------------------------------------------

describe('streaming STT factory and mock provider', () => {
  it('lists registered providers and rejects unknown ids', () => {
    const ids = listStreamingSTTProviders();
    expect(ids).toContain('dashscope');
    expect(ids).toContain('mock');
    expect(createStreamingSTTProvider('mock', {}).id).toBe('mock');
    expect(() => createStreamingSTTProvider('nope', {})).toThrow(
      /Unknown streaming STT provider "nope"/,
    );
  });

  it('mock STT emits partial/final on endUtterance and stops after close', async () => {
    const partials: string[] = [];
    const finals: Array<{ text: string; utteranceId: string }> = [];
    let opened = 0;
    const provider = createStreamingSTTProvider('mock', {});
    const session = await provider.open(STT_OPEN_OPTS, {
      onOpen: () => {
        opened += 1;
      },
      onPartial: (text) => partials.push(text),
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
    });

    expect(opened).toBe(1);
    session.pushPcm(Buffer.alloc(320));
    session.endUtterance();
    expect(partials).toEqual(['mock partial']);
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('mock transcript');

    session.cancelUtterance();
    session.endUtterance();
    expect(finals).toHaveLength(2);
    expect(finals[0].utteranceId).not.toBe(finals[1].utteranceId);

    await session.close();
    await session.close();
    session.endUtterance();
    expect(finals).toHaveLength(2);
  });
});

describe('TTS factory and mock provider', () => {
  it('lists registered providers and rejects unknown ids', () => {
    const ids = listTTSProviders();
    expect(ids).toContain('dashscope');
    expect(ids).toContain('mock');
    expect(createTTSProvider('mock', {}).id).toBe('mock');
    expect(() => createTTSProvider('nope', {})).toThrow(/Unknown TTS provider "nope"/);
  });

  it('mock TTS yields even PCM silence and stops on cancel', async () => {
    const provider = createTTSProvider('mock', {});
    async function* text(): AsyncGenerator<string> {
      yield '你好';
    }
    const stream = await provider.synthesizeStream(text(), TTS_STREAM_OPTS);
    const chunks = await collectChunks(stream.chunks);
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length % 2).toBe(0);
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* slowText(): AsyncGenerator<string> {
      yield '第一段';
      await gate;
      yield '第二段';
    }
    const stream2 = await provider.synthesizeStream(slowText(), TTS_STREAM_OPTS);
    const iterator = stream2.chunks[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    stream2.cancel();
    const second = await iterator.next();
    expect(second.done).toBe(true);
    release();
  });
});

// ---------------------------------------------------------------------------
// DashScope realtime STT adapter
// ---------------------------------------------------------------------------

describe('DashScope realtime STT adapter', () => {
  it('sends run-task, streams partial/final, finalizes trailing text, and reopens lazily', async () => {
    const state = {
      auth: [] as string[],
      runTasks: [] as Array<Record<string, unknown>>,
      binaries: [] as Buffer[],
      secondConnectionBinaries: [] as Buffer[],
      finishTasks: 0,
      connections: 0,
    };

    const server = await createTestServer((socket, request) => {
      const connectionIndex = state.connections++;
      state.auth.push(asString(request.headers.authorization) ?? '');
      let taskId = '';
      let binaryCount = 0;

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          const frame = rawToBuffer(data);
          state.binaries.push(frame);
          if (connectionIndex === 0) {
            binaryCount += 1;
            if (binaryCount === 1) {
              sendJson(socket, sttResult(taskId, '你', false));
            } else if (binaryCount === 2) {
              sendJson(socket, sttResult(taskId, '你好', true));
            } else if (binaryCount === 3) {
              sendJson(socket, sttResult(taskId, '未完', false));
            }
          } else {
            state.secondConnectionBinaries.push(frame);
          }
          return;
        }

        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          state.runTasks.push(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'finish-task') {
          state.finishTasks += 1;
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
        }
      });
    });

    const partials: string[] = [];
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });

    const session = await provider.open(STT_OPEN_OPTS, {
      onPartial: (text) => partials.push(text),
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    });

    try {
      await waitFor(() => state.runTasks.length === 1);
      expect(state.auth[0]).toBe('Bearer test-key');
      expect(state.runTasks).toHaveLength(1);
      const runPayload = asRecord(state.runTasks[0].payload);
      expect(runPayload?.task_group).toBe('audio');
      expect(runPayload?.task).toBe('asr');
      expect(runPayload?.function).toBe('recognition');
      expect(runPayload?.model).toBe('paraformer-realtime-v2');
      const params = asRecord(runPayload?.parameters);
      expect(params?.format).toBe('pcm');
      expect(params?.sample_rate).toBe(16_000);
      expect(params?.language_hints).toEqual(['zh']);
      expect(typeof params?.max_sentence_silence).toBe('number');

      session.pushPcm(Buffer.from([1, 2]));
      await waitFor(() => partials.length === 1);
      expect(partials).toEqual(['你']);

      // Provider sentence_end is only an internal silence boundary: it must not
      // finalize the utterance ahead of the session's endUtterance.
      session.pushPcm(Buffer.from([3, 4]));
      await waitFor(() => partials.length === 2);
      expect(partials[1]).toBe('你好');
      expect(finals).toEqual([]);

      session.pushPcm(Buffer.from([5, 6]));
      await waitFor(() => partials.length === 3);
      expect(partials[2]).toBe('你好未完');
      expect(finals).toEqual([]);

      session.endUtterance();
      await waitFor(() => finals.length === 1 && state.finishTasks === 1);
      expect(finals[0]).toEqual({ text: '你好未完', utteranceId: '1' });

      session.pushPcm(Buffer.from([7, 8]));
      await waitFor(
        () => state.runTasks.length === 2 && state.secondConnectionBinaries.length === 1,
      );
      expect(state.auth[1]).toBe('Bearer test-key');
      expect(state.secondConnectionBinaries[0]).toEqual(Buffer.from([7, 8]));

      await session.close();
      session.pushPcm(Buffer.from([9]));
      session.endUtterance();
      await sleep(30);
      expect(state.runTasks).toHaveLength(2);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('emits one empty final for a sealed utterance with no text and emits nothing when canceled', async () => {
    const state = { connections: 0, runTasks: 0, finishTasks: 0 };
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const partials: string[] = [];
    const errors: Error[] = [];

    const server = await createTestServer((socket) => {
      const connectionIndex = state.connections++;
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          if (connectionIndex === 1) sendJson(socket, sttResult(taskId, '应丢弃', false));
          return;
        }
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          state.runTasks += 1;
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'finish-task') {
          state.finishTasks += 1;
          if (connectionIndex === 1) sendJson(socket, sttResult(taskId, '应丢弃', true));
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
        }
      });
    });

    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await provider.open(STT_OPEN_OPTS, {
      onPartial: (text) => partials.push(text),
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    });

    try {
      // Server-VAD style utterance sealed without any recognized text.
      session.pushPcm(Buffer.from([1, 2]));
      session.endUtterance();
      await waitFor(() => finals.length === 1);
      expect(finals[0]).toEqual({ text: '', utteranceId: '1' });

      // Idle silent endUtterance with no active task: one explicit empty final,
      // without opening a provider connection just to get the task-finished.
      const runsBefore = state.runTasks;
      session.endUtterance();
      await waitFor(() => finals.length === 2);
      expect(finals[1]).toEqual({ text: '', utteranceId: '2' });
      expect(state.runTasks).toBe(runsBefore);

      // Canceled utterance must not emit any final even if the server answers.
      session.pushPcm(Buffer.from([3, 4]));
      await waitFor(() => partials.length === 1);
      expect(partials[0]).toBe('应丢弃');
      session.cancelUtterance();
      await sleep(30);
      expect(finals).toHaveLength(2);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('discards text and reopens on the next frame after cancelUtterance', async () => {
    const state = {
      runTasks: 0,
      secondConnectionBinaries: [] as Buffer[],
      connections: 0,
    };
    const partials: string[] = [];
    const finals: string[] = [];
    const errors: Error[] = [];

    const server = await createTestServer((socket) => {
      const connectionIndex = state.connections++;
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          if (connectionIndex === 0) {
            sendJson(socket, sttResult(taskId, '应丢弃', false));
          } else {
            state.secondConnectionBinaries.push(rawToBuffer(data));
          }
          return;
        }
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          state.runTasks += 1;
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'finish-task') {
          // A late result from the cancelled task must be ignored.
          sendJson(socket, sttResult(taskId, '应丢弃', true));
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
        }
      });
    });

    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await provider.open(STT_OPEN_OPTS, {
      onPartial: (text) => partials.push(text),
      onFinal: (text) => finals.push(text),
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.from([1, 2]));
      await waitFor(() => partials.length === 1);
      expect(partials[0]).toBe('应丢弃');

      session.cancelUtterance();
      session.pushPcm(Buffer.from([3, 4]));
      await waitFor(() => state.runTasks === 2 && state.secondConnectionBinaries.length === 1);
      await sleep(20);
      expect(finals).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('maps runtime task-failed to onError', async () => {
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          sendJson(socket, {
            header: {
              task_id: taskId,
              event: 'task-failed',
              error_code: 'InvalidParameter',
              error_message: 'boom',
            },
            payload: {},
          });
          return;
        }
        const msg = parseJson(data);
        if (headerAction(msg) === 'run-task') {
          taskId = taskIdOf(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        }
      });
    });

    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await provider.open(STT_OPEN_OPTS, {
      onFinal: () => undefined,
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.from([1, 2]));
      await waitFor(() => errors.length === 1);
      expect(errors[0].message).toContain('InvalidParameter');
      expect(errors[0].message).toContain('boom');
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('reports connection close or task failure before task-started as a runtime error after early open', async () => {
    const closingServer = await createTestServer((socket) => {
      socket.close();
    });
    const providerA = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: closingServer.url,
      openTimeoutMs: 2_000,
    });
    try {
      const errors: Error[] = [];
      const session = await providerA.open(STT_OPEN_OPTS, {
        onFinal: () => undefined,
        onError: (err) => errors.push(err),
      });
      await waitFor(() => errors.length === 1);
      expect(errors[0]!.message).toMatch(/connection closed before task started|task failed/i);
      await session.close();
    } finally {
      await closingServer.close();
    }

    const failingServer = await createTestServer((socket) => {
      socket.on('message', (data) => {
        const msg = parseJson(data);
        if (headerAction(msg) !== 'run-task') return;
        sendJson(socket, {
          header: {
            task_id: taskIdOf(msg),
            event: 'task-failed',
            error_code: 'InvalidApiKey',
            error_message: 'bad key',
          },
          payload: {},
        });
      });
    });
    const providerB = createStreamingSTTProvider('dashscope', {
      apiKey: 'bad-key',
      baseUrl: failingServer.url,
      openTimeoutMs: 2_000,
    });
    try {
      const errors: Error[] = [];
      const session = await providerB.open(STT_OPEN_OPTS, {
        onFinal: () => undefined,
        onError: (err) => errors.push(err),
      });
      await waitFor(() => errors.length === 1);
      expect(errors[0]!.message).toContain('InvalidApiKey');
      await session.close();
    } finally {
      await failingServer.close();
    }

    const noKeyProvider = createStreamingSTTProvider('dashscope', { baseUrl: 'ws://127.0.0.1:1' });
    await expect(noKeyProvider.open(STT_OPEN_OPTS, { onFinal: () => undefined })).rejects.toThrow(
      /apiKey/,
    );
  });
});

// ---------------------------------------------------------------------------
// DashScope TTS adapter
// ---------------------------------------------------------------------------

describe('DashScope TTS adapter', () => {
  it('sends run-task/continue-task/finish-task and streams PCM chunks', async () => {
    const state = {
      auth: [] as string[],
      runTasks: [] as Array<Record<string, unknown>>,
      continues: [] as string[],
      finishTasks: 0,
      closedSockets: 0,
    };

    const server = await createTestServer((socket, request) => {
      state.auth.push(asString(request.headers.authorization) ?? '');
      let taskId = '';
      socket.on('close', () => {
        state.closedSockets += 1;
      });
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          state.runTasks.push(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'continue-task') {
          const text = asString(asRecord(asRecord(msg.payload)?.input)?.text) ?? '';
          state.continues.push(text);
          socket.send(text === '你好' ? Buffer.from([1, 2]) : Buffer.from([3, 4]));
        } else if (action === 'finish-task') {
          state.finishTasks += 1;
          socket.send(Buffer.from([5, 6]));
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      voice: 'longxiaochun_v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
      yield '世界';
    }

    const stream = await provider.synthesizeStream(text(), TTS_STREAM_OPTS);
    try {
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

      expect(state.auth[0]).toBe('Bearer tts-key');
      expect(state.continues).toEqual(['你好', '世界']);
      expect(state.finishTasks).toBe(1);
      const runPayload = asRecord(state.runTasks[0].payload);
      expect(runPayload?.task_group).toBe('audio');
      expect(runPayload?.task).toBe('tts');
      expect(runPayload?.function).toBe('SpeechSynthesizer');
      expect(runPayload?.model).toBe('cosyvoice-v2');
      const params = asRecord(runPayload?.parameters);
      expect(params?.text_type).toBe('PlainText');
      expect(params?.format).toBe('pcm');
      expect(params?.sample_rate).toBe(24_000);
      expect(params?.voice).toBe('longxiaochun_v2');

      await waitFor(() => state.closedSockets === 1);
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('cancel aborts the stream and socket promptly', async () => {
    const state = {
      continues: [] as string[],
      closedSockets: 0,
    };
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('close', () => {
        state.closedSockets += 1;
      });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'continue-task') {
          const text = asString(asRecord(asRecord(msg.payload)?.input)?.text) ?? '';
          state.continues.push(text);
          socket.send(Buffer.from([1, 2, 3, 4]));
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      voice: 'longxiaochun_v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* slowText(): AsyncGenerator<string> {
      yield '第一段';
      await gate;
      yield '第二段';
    }

    const stream = await provider.synthesizeStream(slowText(), TTS_STREAM_OPTS);
    try {
      const iterator = stream.chunks[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value).toEqual(Buffer.from([1, 2, 3, 4]));

      stream.cancel();
      const second = await iterator.next();
      expect(second.done).toBe(true);
      await waitFor(() => state.closedSockets === 1);
      expect(state.continues).toEqual(['第一段']);
    } finally {
      release();
      stream.cancel();
      await server.close();
    }
  });

  it('maps task-failed to a chunks error', async () => {
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'continue-task') {
          sendJson(socket, {
            header: {
              task_id: taskId,
              event: 'task-failed',
              error_code: 'RateLimit',
              error_message: 'too many requests',
            },
            payload: {},
          });
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      voice: 'longxiaochun_v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
    }

    const stream = await provider.synthesizeStream(text(), TTS_STREAM_OPTS);
    try {
      await expect(collectChunks(stream.chunks)).rejects.toThrow(/RateLimit/);
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('closes cleanly when the server hangs up after finish-task without task-finished', async () => {
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'continue-task') {
          socket.send(Buffer.from([7, 8]));
        } else if (action === 'finish-task') {
          socket.close();
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      voice: 'longxiaochun_v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
    }

    const stream = await provider.synthesizeStream(text(), TTS_STREAM_OPTS);
    try {
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([7, 8]));
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('rejects on open failure, missing credentials, and never hangs on a silent server', async () => {
    const closingServer = await createTestServer((socket) => {
      socket.close();
    });
    const providerA = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: closingServer.url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 2_000,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
    }
    try {
      const streamA = await providerA.synthesizeStream(text(), TTS_STREAM_OPTS);
      await expect(collectChunks(streamA.chunks)).rejects.toThrow(
        /closed before task started|closed before task finished/,
      );
    } finally {
      await closingServer.close();
    }

    const silentServer = await createTestServer((socket) => {
      socket.on('message', () => {
        // Never send task-started.
      });
    });
    const providerB = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: silentServer.url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 50,
    });
    try {
      const streamB = await providerB.synthesizeStream(text(), TTS_STREAM_OPTS);
      await expect(collectChunks(streamB.chunks)).rejects.toThrow(/timed out/);
    } finally {
      await silentServer.close();
    }

    const noKey = createTTSProvider('dashscope', { model: 'cosyvoice-v2' });
    await expect(noKey.synthesizeStream(text(), TTS_STREAM_OPTS)).rejects.toThrow(/apiKey/);
    const noModel = createTTSProvider('dashscope', { apiKey: 'tts-key' });
    await expect(noModel.synthesizeStream(text(), TTS_STREAM_OPTS)).rejects.toThrow(/model/);
  });

  it('errors instead of hanging when task-finished never arrives', async () => {
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'continue-task') {
          socket.send(Buffer.from([9, 10]));
        } else if (action === 'finish-task') {
          // Never send task-finished.
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 50,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
    }

    const stream = await provider.synthesizeStream(text(), TTS_STREAM_OPTS);
    try {
      await expect(collectChunks(stream.chunks)).rejects.toThrow(/timed out/);
    } finally {
      stream.cancel();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Qwen Realtime STT adapter (OpenAI Realtime-style transcription protocol)
// ---------------------------------------------------------------------------

describe('realtime endpoint resolution', () => {
  it('maps region, root, /inference and REST base URLs to /realtime?model=...', () => {
    expect(resolveRealtimeEndpoint({ region: 'cn-beijing' }, 'qwen3-asr-flash-realtime')).toBe(
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
    expect(resolveRealtimeEndpoint({ region: 'ap-southeast-1' }, 'qwen3-tts-flash-realtime')).toBe(
      'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3-tts-flash-realtime',
    );
    expect(
      resolveRealtimeEndpoint(
        { baseUrl: 'https://ws-caa.example.cn-beijing.maas.aliyuncs.com' },
        'qwen3-asr-flash-realtime',
      ),
    ).toBe(
      'wss://ws-caa.example.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
    expect(
      resolveRealtimeEndpoint(
        {
          baseUrl: 'wss://ws-caa.example.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference?keep=1',
        },
        'qwen3-tts-flash-realtime',
      ),
    ).toBe(
      'wss://ws-caa.example.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?keep=1&model=qwen3-tts-flash-realtime',
    );
    expect(
      resolveRealtimeEndpoint(
        { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
        'qwen3-asr-flash-realtime',
      ),
    ).toBe('wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime');
  });
});

describe('Qwen realtime STT adapter', () => {
  it('connects to /realtime?model=..., updates a manual-mode session, streams base64 PCM and emits partial/final', async () => {
    const state = {
      urls: [] as string[],
      auth: [] as string[],
      updates: [] as Array<Record<string, unknown>>,
      binaries: [] as Buffer[],
      commits: 0,
      finishes: 0,
    };

    const server = await createTestServer((socket, request) => {
      state.urls.push(request.url ?? '');
      state.auth.push(asString(request.headers.authorization) ?? '');
      sendJson(socket, { type: 'session.created', session: { id: 'sess_1' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          state.updates.push(msg);
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_1' } });
        } else if (type === 'input_audio_buffer.append') {
          state.binaries.push(Buffer.from(asString(msg.audio) ?? '', 'base64'));
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.text',
            text: '你',
            stash: '好',
          });
        } else if (type === 'input_audio_buffer.commit') {
          state.commits += 1;
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: '你好',
          });
        } else if (type === 'session.finish') {
          state.finishes += 1;
          sendJson(socket, { type: 'session.finished' });
        }
      });
    });

    const partials: string[] = [];
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-asr-flash-realtime',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });

    const session = await provider.open(
      { ...STT_OPEN_OPTS, model: 'qwen3-asr-flash-realtime', language: 'zh-CN' },
      {
        onPartial: (text) => partials.push(text),
        onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
        onError: (err) => errors.push(err),
      },
    );

    try {
      expect(state.urls[0]).toContain('/api-ws/v1/realtime');
      expect(state.urls[0]).toContain('model=qwen3-asr-flash-realtime');
      expect(state.auth[0]).toBe('Bearer qwen-key');
      await waitFor(() => state.updates.length === 1);
      expect(state.updates).toHaveLength(1);
      expect(state.updates[0].type).toBe('session.update');
      const updateSession = asRecord(state.updates[0].session);
      expect(updateSession?.modalities).toEqual(['text']);
      expect(updateSession?.input_audio_format).toBe('pcm');
      expect(updateSession?.sample_rate).toBe(16_000);
      expect(updateSession?.turn_detection).toBeNull();
      expect(asRecord(updateSession?.input_audio_transcription)?.language).toBe('zh');

      session.pushPcm(Buffer.from([1, 2, 3, 4]));
      session.endUtterance();
      await waitFor(() => finals.length === 1);

      expect(partials).toEqual(['你好']);
      expect(finals[0]).toEqual({ text: '你好', utteranceId: '1' });
      expect(Buffer.concat(state.binaries)).toEqual(Buffer.from([1, 2, 3, 4]));
      expect(state.commits).toBe(1);
      expect(state.finishes).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('resolves open after session.update without waiting for session.updated and buffers audio until ack', async () => {
    let serverSocket: WebSocket | undefined;
    const state = { updates: 0, appends: [] as Buffer[], commits: 0 };
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const errors: Error[] = [];

    const server = await createTestServer((socket) => {
      serverSocket = socket;
      sendJson(socket, { type: 'session.created', session: { id: 'sess_delayed' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          state.updates += 1;
          // Deliberately withhold session.updated: `open()` must not wait for it.
        } else if (type === 'input_audio_buffer.append') {
          state.appends.push(Buffer.from(asString(msg.audio) ?? '', 'base64'));
        } else if (type === 'input_audio_buffer.commit') {
          state.commits += 1;
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: '延迟确认',
          });
        }
      });
    });

    const provider = createStreamingSTTProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-asr-flash-realtime',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await provider.open(
      { ...STT_OPEN_OPTS, model: 'qwen3-asr-flash-realtime', language: 'zh-CN' },
      {
        onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
        onError: (err) => errors.push(err),
      },
    );

    try {
      await waitFor(() => state.updates === 1);
      session.pushPcm(Buffer.from([1, 2, 3, 4]));
      session.endUtterance();
      await sleep(30);
      // Audio and the utterance end stay buffered until session.updated.
      expect(state.appends).toEqual([]);
      expect(state.commits).toBe(0);

      sendJson(serverSocket!, { type: 'session.updated', session: { id: 'sess_delayed' } });
      await waitFor(() => finals.length === 1);
      expect(finals[0]).toEqual({ text: '延迟确认', utteranceId: '1' });
      expect(Buffer.concat(state.appends)).toEqual(Buffer.from([1, 2, 3, 4]));
      expect(state.commits).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('keeps one WebSocket across multiple utterances using commit only (no session.finish between)', async () => {
    const state = {
      connections: 0,
      appends: [] as Buffer[],
      commits: 0,
      finishes: 0,
    };
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const errors: Error[] = [];

    const server = await createTestServer((socket) => {
      state.connections += 1;
      sendJson(socket, { type: 'session.created', session: { id: 'sess_persist' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_persist' } });
        } else if (type === 'input_audio_buffer.append') {
          state.appends.push(Buffer.from(asString(msg.audio) ?? '', 'base64'));
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.text',
            text: `片段${state.commits + 1}`,
            stash: '',
          });
        } else if (type === 'input_audio_buffer.commit') {
          state.commits += 1;
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: state.commits === 1 ? '第一句' : '第二句',
          });
        } else if (type === 'session.finish') {
          state.finishes += 1;
          sendJson(socket, { type: 'session.finished' });
        }
      });
    });

    const provider = createStreamingSTTProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-asr-flash-realtime',
      chunkMs: 10,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await provider.open(STT_OPEN_OPTS, {
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.alloc(320, 1));
      session.endUtterance();
      await waitFor(() => finals.length === 1);
      expect(finals[0]).toEqual({ text: '第一句', utteranceId: '1' });

      // Second utterance continues on the same live provider session.
      session.pushPcm(Buffer.alloc(320, 2));
      session.endUtterance();
      await waitFor(() => finals.length === 2);
      expect(finals[1]).toEqual({ text: '第二句', utteranceId: '2' });

      expect(state.connections).toBe(1);
      expect(state.commits).toBe(2);
      expect(state.finishes).toBe(0);
      expect(state.appends).toEqual([Buffer.alloc(320, 1), Buffer.alloc(320, 2)]);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('falls back to the partial transcript and reconnects lazily when finalization times out', async () => {
    const state = { connections: 0, commits: 0 };
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const errors: Error[] = [];
    const server = await createTestServer((socket) => {
      const connectionIndex = state.connections++;
      sendJson(socket, {
        type: 'session.created',
        session: { id: `sess_timeout_${connectionIndex}` },
      });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, {
            type: 'session.updated',
            session: { id: `sess_timeout_${connectionIndex}` },
          });
        } else if (type === 'input_audio_buffer.append') {
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.text',
            text: connectionIndex === 0 ? '慢' : '恢复',
            stash: connectionIndex === 0 ? '了' : '',
          });
        } else if (type === 'input_audio_buffer.commit') {
          state.commits += 1;
          if (connectionIndex > 0) {
            sendJson(socket, {
              type: 'conversation.item.input_audio_transcription.completed',
              transcript: '恢复',
            });
          }
          // First connection never completes: the adapter must emit its partial,
          // retire the stale socket, and open a fresh one for the next utterance.
        }
      });
    });
    const provider = createStreamingSTTProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-asr-flash-realtime',
      chunkMs: 10,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 60,
    });
    const session = await provider.open(STT_OPEN_OPTS, {
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    });
    try {
      session.pushPcm(Buffer.alloc(320, 1));
      session.endUtterance();
      await waitFor(() => finals.length === 1);
      expect(finals[0]).toEqual({ text: '慢了', utteranceId: '1' });
      expect(errors).toEqual([]);

      session.pushPcm(Buffer.alloc(320, 2));
      session.endUtterance();
      await waitFor(() => finals.length === 2 && state.connections === 2);
      expect(finals[1]).toEqual({ text: '恢复', utteranceId: '2' });
      expect(state.commits).toBe(2);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('reports one explicit empty final for an empty transcript, ignores duplicate completions, and seals silent endUtterances', async () => {
    const state = { commits: 0, connections: 0 };
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const errors: Error[] = [];

    const server = await createTestServer((socket) => {
      state.connections += 1;
      sendJson(socket, { type: 'session.created', session: { id: 'sess_empty' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_empty' } });
        } else if (type === 'input_audio_buffer.commit') {
          state.commits += 1;
          if (state.commits === 1) {
            // Empty transcript sent twice: only one final may be reported.
            sendJson(socket, {
              type: 'conversation.item.input_audio_transcription.completed',
              transcript: '',
            });
            sendJson(socket, {
              type: 'conversation.item.input_audio_transcription.completed',
              transcript: '',
            });
          } else {
            sendJson(socket, {
              type: 'conversation.item.input_audio_transcription.completed',
              transcript: '第二句',
            });
          }
        }
      });
    });

    const provider = createStreamingSTTProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-asr-flash-realtime',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await provider.open(STT_OPEN_OPTS, {
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.alloc(64, 1));
      session.endUtterance();
      await waitFor(() => finals.length === 1);
      expect(finals[0]).toEqual({ text: '', utteranceId: '1' });
      await sleep(20);
      expect(finals).toHaveLength(1);

      session.pushPcm(Buffer.alloc(64, 2));
      session.endUtterance();
      await waitFor(() => finals.length === 2);
      expect(finals[1]).toEqual({ text: '第二句', utteranceId: '2' });

      // A session-driven endUtterance with no audio still seals the utterance
      // with an explicit empty final and no provider commit.
      const commitsBefore = state.commits;
      session.endUtterance();
      await waitFor(() => finals.length === 3);
      expect(finals[2]).toEqual({ text: '', utteranceId: '3' });
      expect(state.commits).toBe(commitsBefore);
      expect(state.connections).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('cancels an utterance, reconnects lazily for the next one, and ignores the cancelled result', async () => {
    const state = {
      connections: 0,
      appends: [] as Buffer[],
      finalsFromCancel: [] as string[],
    };
    const partials: string[] = [];
    const finals: Array<{ text: string; utteranceId: string }> = [];
    const errors: Error[] = [];

    const server = await createTestServer((socket) => {
      const connectionIndex = state.connections++;
      sendJson(socket, { type: 'session.created', session: { id: `sess_${connectionIndex}` } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: `sess_${connectionIndex}` } });
        } else if (type === 'input_audio_buffer.append') {
          state.appends.push(Buffer.from(asString(msg.audio) ?? '', 'base64'));
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.text',
            text: connectionIndex === 0 ? '应丢弃' : '新',
            stash: '',
          });
        } else if (type === 'input_audio_buffer.commit') {
          sendJson(socket, {
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: connectionIndex === 0 ? '应丢弃' : '新的',
          });
        }
      });
    });

    const provider = createStreamingSTTProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-asr-flash-realtime',
      chunkMs: 10,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await provider.open(STT_OPEN_OPTS, {
      onPartial: (text) => partials.push(text),
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.alloc(320, 1));
      await waitFor(() => partials.length === 1);
      expect(partials[0]).toBe('应丢弃');

      session.cancelUtterance();
      session.pushPcm(Buffer.alloc(320, 2));
      await waitFor(() => state.connections === 2 && state.appends.length >= 2);
      await waitFor(() => partials.length === 2);
      expect(state.appends[1]).toEqual(Buffer.alloc(320, 2));

      session.endUtterance();
      await waitFor(() => finals.length >= 1);
      await sleep(20);
      expect(finals).toEqual([{ text: '新的', utteranceId: '1' }]);
      state.finalsFromCancel = finals.map((f) => f.text);
      expect(state.finalsFromCancel).not.toContain('应丢弃');
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('marks errors before session.updated as initial handshake failures and runtime errors as recoverable', async () => {
    const failingServer = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_bad' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        if (asString(msg.type) === 'session.update') {
          sendJson(socket, {
            type: 'error',
            error: { code: 'InvalidApiKey', message: 'bad key' },
          });
        }
      });
    });
    const provider = createStreamingSTTProvider('qwen', {
      apiKey: 'bad-key',
      baseUrl: new URL(failingServer.url).origin,
      model: 'qwen3-asr-flash-realtime',
      openTimeoutMs: 2_000,
    });
    const providerErrors: Error[] = [];
    const badSession = await provider.open(STT_OPEN_OPTS, {
      onFinal: () => undefined,
      onError: (err) => providerErrors.push(err),
    });
    try {
      await waitFor(() => providerErrors.length === 1);
      expect(providerErrors[0].message).toMatch(/InvalidApiKey: bad key/);
      expect(isInitialSttError(providerErrors[0])).toBe(true);
    } finally {
      await badSession.close();
      await failingServer.close();
    }

    const errors: Error[] = [];
    const runtimeServer = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_runtime' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        if (asString(msg.type) === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_runtime' } });
        } else if (asString(msg.type) === 'input_audio_buffer.commit') {
          sendJson(socket, {
            type: 'error',
            error: { code: 'RateLimit', message: 'too many requests' },
          });
        }
      });
    });
    const runtimeProvider = createStreamingSTTProvider('qwen', {
      apiKey: 'key',
      baseUrl: new URL(runtimeServer.url).origin,
      model: 'qwen3-asr-flash-realtime',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const session = await runtimeProvider.open(STT_OPEN_OPTS, {
      onFinal: () => undefined,
      onError: (err) => errors.push(err),
    });
    try {
      session.pushPcm(Buffer.from([1, 2]));
      session.endUtterance();
      await waitFor(() => errors.length === 1);
      expect(errors[0].message).toContain('RateLimit');
      expect(errors[0].message).toContain('too many requests');
      expect(isInitialSttError(errors[0])).toBe(false);
    } finally {
      await session.close();
      await runtimeServer.close();
    }

    const noKey = createStreamingSTTProvider('qwen', { model: 'qwen3-asr-flash-realtime' });
    await expect(noKey.open(STT_OPEN_OPTS, { onFinal: () => undefined })).rejects.toThrow(/apiKey/);
    const noModel = createStreamingSTTProvider('qwen', { apiKey: 'key' });
    await expect(
      noModel.open({ ...STT_OPEN_OPTS, model: '' }, { onFinal: () => undefined }),
    ).rejects.toThrow(/model/);
  });
});

// ---------------------------------------------------------------------------
// Qwen Realtime TTS adapter (OpenAI Realtime-style synthesis protocol)
// ---------------------------------------------------------------------------

describe('Qwen realtime TTS adapter', () => {
  it('connects to /realtime?model=..., updates a commit-mode session and streams audio deltas per clause', async () => {
    const state = {
      urls: [] as string[],
      auth: [] as string[],
      updates: [] as Array<Record<string, unknown>>,
      appends: [] as string[],
      commits: 0,
      finishes: 0,
      closedSockets: 0,
    };

    const server = await createTestServer((socket, request) => {
      state.urls.push(request.url ?? '');
      state.auth.push(asString(request.headers.authorization) ?? '');
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts' } });
      socket.on('close', () => {
        state.closedSockets += 1;
      });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          state.updates.push(msg);
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_tts' } });
        } else if (type === 'input_text_buffer.append') {
          state.appends.push(asString(msg.text) ?? '');
        } else if (type === 'input_text_buffer.commit') {
          state.commits += 1;
          const bytes = state.commits === 1 ? [1, 2] : [3, 4];
          sendJson(socket, {
            type: 'response.audio.delta',
            delta: Buffer.from(bytes).toString('base64'),
          });
          sendJson(socket, { type: 'response.audio.done' });
          sendJson(socket, { type: 'response.done' });
        } else if (type === 'session.finish') {
          state.finishes += 1;
          sendJson(socket, { type: 'session.finished' });
        }
      });
    });

    const provider = createTTSProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-tts-flash-realtime',
      // voice intentionally omitted from config: call.start/TTS options supply it.
      languageType: 'zh-CN',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
      yield '世界';
    }

    const stream = await provider.synthesizeStream(text(), { ...TTS_STREAM_OPTS, voice: 'Cherry' });
    try {
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]));
      expect(state.urls[0]).toContain('/api-ws/v1/realtime');
      expect(state.urls[0]).toContain('model=qwen3-tts-flash-realtime');
      expect(state.auth[0]).toBe('Bearer qwen-key');
      expect(state.updates).toHaveLength(1);
      const updateSession = asRecord(state.updates[0].session);
      expect(updateSession?.voice).toBe('Cherry');
      expect(updateSession?.mode).toBe('commit');
      expect(updateSession?.language_type).toBe('Chinese');
      expect(updateSession?.response_format).toBe('pcm');
      expect(updateSession?.sample_rate).toBe(24_000);
      expect(state.appends).toEqual(['你好', '世界']);
      expect(state.commits).toBe(2);
      expect(state.finishes).toBe(1);
      await waitFor(() => state.closedSockets >= 1);
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('refreshes the finish timer while audio deltas keep arriving after session.finish', async () => {
    const state = { finishes: 0, closedSockets: 0 };
    const server = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts_slow' } });
      socket.on('close', () => {
        state.closedSockets += 1;
      });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_tts_slow' } });
        } else if (type === 'session.finish') {
          state.finishes += 1;
          const bytes = [1, 2, 3, 4];
          bytes.forEach((byte, index) => {
            setTimeout(
              () => {
                sendJson(socket, {
                  type: 'response.audio.delta',
                  delta: Buffer.from([byte]).toString('base64'),
                });
                if (index === bytes.length - 1) {
                  setTimeout(() => sendJson(socket, { type: 'session.finished' }), 140);
                }
              },
              120 * (index + 1),
            );
          });
        }
      });
    });

    const provider = createTTSProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-tts-flash-realtime',
      voice: 'Cherry',
      openTimeoutMs: 2_000,
      // Shorter than the total streaming time; each chunk must refresh it.
      finishTimeoutMs: 250,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
    }

    const stream = await provider.synthesizeStream(text(), TTS_STREAM_OPTS);
    try {
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]));
      expect(state.finishes).toBe(1);
      await waitFor(() => state.closedSockets >= 1);
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('cancel aborts the stream and socket promptly', async () => {
    const state = {
      appends: [] as string[],
      closedSockets: 0,
    };
    const server = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts_cancel' } });
      socket.on('close', () => {
        state.closedSockets += 1;
      });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_tts_cancel' } });
        } else if (type === 'input_text_buffer.append') {
          state.appends.push(asString(msg.text) ?? '');
        } else if (type === 'input_text_buffer.commit') {
          sendJson(socket, {
            type: 'response.audio.delta',
            delta: Buffer.from([1, 2, 3, 4]).toString('base64'),
          });
        }
      });
    });

    const provider = createTTSProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-tts-flash-realtime',
      voice: 'Cherry',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* slowText(): AsyncGenerator<string> {
      yield '第一段';
      await gate;
      yield '第二段';
    }

    const stream = await provider.synthesizeStream(slowText(), TTS_STREAM_OPTS);
    try {
      const iterator = stream.chunks[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value).toEqual(Buffer.from([1, 2, 3, 4]));

      stream.cancel();
      const second = await iterator.next();
      expect(second.done).toBe(true);
      await waitFor(() => state.closedSockets === 1);
      expect(state.appends).toEqual(['第一段']);
    } finally {
      release();
      stream.cancel();
      await server.close();
    }
  });

  it('maps provider errors and missing credentials to clear rejections', async () => {
    const server = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts_err' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        if (asString(msg.type) === 'session.update') {
          sendJson(socket, {
            type: 'error',
            error: { code: 'RateLimit', message: 'too many requests' },
          });
        }
      });
    });
    const provider = createTTSProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-tts-flash-realtime',
      voice: 'Cherry',
      openTimeoutMs: 2_000,
    });
    async function* text(): AsyncGenerator<string> {
      yield '你好';
    }
    try {
      const stream = await provider.synthesizeStream(text(), TTS_STREAM_OPTS);
      await expect(collectChunks(stream.chunks)).rejects.toThrow(/RateLimit: too many requests/);
    } finally {
      await server.close();
    }

    const noKey = createTTSProvider('qwen', { model: 'qwen3-tts-flash-realtime', voice: 'Cherry' });
    await expect(noKey.synthesizeStream(text(), TTS_STREAM_OPTS)).rejects.toThrow(/apiKey/);
    const noModel = createTTSProvider('qwen', { apiKey: 'key', voice: 'Cherry' });
    await expect(noModel.synthesizeStream(text(), TTS_STREAM_OPTS)).rejects.toThrow(/model/);
    const noVoice = createTTSProvider('qwen', {
      apiKey: 'key',
      model: 'qwen3-tts-flash-realtime',
    });
    await expect(noVoice.synthesizeStream(text(), TTS_STREAM_OPTS)).rejects.toThrow(/voice/);
  });
});
