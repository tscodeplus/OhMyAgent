// ---------------------------------------------------------------------------
// TTS adapter early-open / cancellation tests (DashScope, Qwen, sherpa-local)
// ---------------------------------------------------------------------------
// Covers the L1/B4 contract: synthesizeStream resolves once the socket is open
// and the start command has been sent, text is buffered until the provider ack,
// post-open failures surface through `chunks`, pre-open connection failures
// reject synthesizeStream, and AbortSignal cancels promptly.

import net from 'node:net';
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createTTSProvider } from '../../src/media-providers/tts/factory.js';
import type { TTSStreamOptions } from '../../src/media-providers/tts/types.js';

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

function taskIdOf(msg: Record<string, unknown>): string {
  return asString(asRecord(msg.header)?.task_id) ?? '';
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

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for promise')), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function clauses(...values: string[]): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<string> {
      for (const value of values) yield value;
    },
  };
}

async function* emptyText(): AsyncGenerator<string> {
  // No clauses.
}

async function closedEndpointUrl(): Promise<string> {
  const server = await createTestServer(() => undefined);
  const url = server.url;
  await server.close();
  return url;
}

/** TCP listener that accepts connections but never completes the WS handshake. */
function createHangingServer(): Promise<TestServer> {
  return new Promise<TestServer>((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Hanging server has no TCP address'));
        return;
      }
      resolve({
        url: `ws://127.0.0.1:${address.port}/api-ws/v1/inference`,
        close: async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

const TTS_STREAM_OPTS: TTSStreamOptions = {
  sampleRate: 24_000,
  channels: 1,
  format: 'pcm_s16le',
};

// ---------------------------------------------------------------------------
// DashScope CosyVoice
// ---------------------------------------------------------------------------

describe('DashScope TTS early-open contract', () => {
  it('resolves synthesizeStream after run-task is sent without waiting for task-started', async () => {
    let serverSocket: WebSocket | undefined;
    let taskId = '';
    const state = { runTaskReceived: false, ackSent: false };

    const server = await createTestServer((socket) => {
      serverSocket = socket;
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          state.runTaskReceived = true;
        } else if (action === 'continue-task') {
          socket.send(Buffer.from([1, 2]));
        } else if (action === 'finish-task') {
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
    const stream = await provider.synthesizeStream(clauses('你好'), TTS_STREAM_OPTS);
    try {
      await waitFor(() => state.runTaskReceived);
      // The server has not sent task-started yet, but synthesizeStream resolved.
      expect(state.ackSent).toBe(false);

      state.ackSent = true;
      sendJson(serverSocket!, { header: { task_id: taskId, event: 'task-started' } });
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2]));
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('buffers text until task-started and flushes it in order before finish-task', async () => {
    let serverSocket: WebSocket | undefined;
    let taskId = '';
    let sourceDone = false;
    const state = {
      continues: [] as string[],
      finishTasks: 0,
      events: [] as string[],
    };

    const server = await createTestServer((socket) => {
      serverSocket = socket;
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
        } else if (action === 'continue-task') {
          const text = asString(asRecord(asRecord(msg.payload)?.input)?.text) ?? '';
          state.continues.push(text);
          state.events.push(`text:${text}`);
          socket.send(Buffer.from([1, 2]));
        } else if (action === 'finish-task') {
          state.finishTasks += 1;
          state.events.push('finish');
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const text: AsyncIterable<string> = {
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<string> {
        yield '第一段';
        yield '第二段';
        yield '第三段';
        sourceDone = true;
      },
    };
    const stream = await provider.synthesizeStream(text, TTS_STREAM_OPTS);
    try {
      await waitFor(() => sourceDone);
      // Give the pump a moment to consume the buffered clauses.
      await sleep(10);
      expect(state.continues).toEqual([]);
      expect(state.finishTasks).toBe(0);

      sendJson(serverSocket!, { header: { task_id: taskId, event: 'task-started' } });
      await waitFor(() => state.finishTasks === 1);
      expect(state.continues).toEqual(['第一段', '第二段', '第三段']);
      expect(state.events).toEqual(['text:第一段', 'text:第二段', 'text:第三段', 'finish']);
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 1, 2, 1, 2]));
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('streams live text after ack and waits for the source to end before finish-task', async () => {
    let taskId = '';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = {
      continues: [] as string[],
      finishTasks: 0,
    };

    const server = await createTestServer((socket) => {
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'continue-task') {
          const text = asString(asRecord(asRecord(msg.payload)?.input)?.text) ?? '';
          state.continues.push(text);
          socket.send(Buffer.from([3, 4]));
        } else if (action === 'finish-task') {
          state.finishTasks += 1;
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const text: AsyncIterable<string> = {
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<string> {
        yield '第一段';
        await gate;
        yield '第二段';
      },
    };
    const stream = await provider.synthesizeStream(text, TTS_STREAM_OPTS);
    try {
      await waitFor(() => state.continues.length === 1);
      expect(state.continues).toEqual(['第一段']);
      expect(state.finishTasks).toBe(0);

      release();
      await waitFor(() => state.finishTasks === 1);
      expect(state.continues).toEqual(['第一段', '第二段']);
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([3, 4, 3, 4]));
    } finally {
      release();
      stream.cancel();
      await server.close();
    }
  });

  it('surfaces post-open task-failed through the chunks iterator', async () => {
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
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
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const stream = await provider.synthesizeStream(clauses('你好'), TTS_STREAM_OPTS);
    try {
      await expect(collectChunks(stream.chunks)).rejects.toThrow(/RateLimit/);
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('rejects synthesizeStream on a pre-open connection failure', async () => {
    const url = await closedEndpointUrl();
    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 1_000,
    });
    await expect(provider.synthesizeStream(clauses('你好'), TTS_STREAM_OPTS)).rejects.toThrow();
  });

  it('rejects an already-aborted signal and aborts promptly while connecting', async () => {
    const hanging = await createHangingServer();
    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: hanging.url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 5_000,
    });
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        provider.synthesizeStream(clauses('你好'), {
          ...TTS_STREAM_OPTS,
          signal: preAborted.signal,
        }),
      ).rejects.toThrow(/abort/i);

      const ac = new AbortController();
      const started = Date.now();
      const pending = provider.synthesizeStream(clauses('你好'), {
        ...TTS_STREAM_OPTS,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 40);
      await expect(pending).rejects.toThrow(/cancel|abort/i);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      await hanging.close();
    }
  });

  it('completes cleanly for an empty text source', async () => {
    const state = { finishTasks: 0 };
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'finish-task') {
          state.finishTasks += 1;
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
        }
      });
    });

    const provider = createTTSProvider('dashscope', {
      apiKey: 'tts-key',
      baseUrl: server.url,
      model: 'cosyvoice-v2',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const stream = await provider.synthesizeStream(emptyText(), TTS_STREAM_OPTS);
    try {
      const chunks = await collectChunks(stream.chunks);
      expect(chunks).toEqual([]);
      await waitFor(() => state.finishTasks === 1);
    } finally {
      stream.cancel();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Qwen realtime TTS
// ---------------------------------------------------------------------------

describe('Qwen realtime TTS early-open contract', () => {
  it('resolves synthesizeStream after session.update is sent without waiting for session.updated', async () => {
    let serverSocket: WebSocket | undefined;
    const state = { updateReceived: false, updatedSent: false };

    const server = await createTestServer((socket) => {
      serverSocket = socket;
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          state.updateReceived = true;
        } else if (type === 'input_text_buffer.commit') {
          sendJson(socket, {
            type: 'response.audio.delta',
            delta: Buffer.from([1, 2]).toString('base64'),
          });
        } else if (type === 'session.finish') {
          sendJson(socket, { type: 'session.finished' });
        }
      });
    });

    const provider = createTTSProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(server.url).origin,
      model: 'qwen3-tts-flash-realtime',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const stream = await provider.synthesizeStream(clauses('你好'), {
      ...TTS_STREAM_OPTS,
      voice: 'Cherry',
    });
    try {
      await waitFor(() => state.updateReceived);
      expect(state.updatedSent).toBe(false);

      state.updatedSent = true;
      sendJson(serverSocket!, { type: 'session.updated', session: { id: 'sess_tts' } });
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2]));
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('buffers input_text_buffer append/commit until session.updated and finishes in order', async () => {
    let serverSocket: WebSocket | undefined;
    let sourceDone = false;
    const state = {
      appends: [] as string[],
      commits: 0,
      finishes: 0,
      events: [] as string[],
    };

    const server = await createTestServer((socket) => {
      serverSocket = socket;
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'input_text_buffer.append') {
          const text = asString(msg.text) ?? '';
          state.appends.push(text);
          state.events.push(`append:${text}`);
        } else if (type === 'input_text_buffer.commit') {
          state.commits += 1;
          state.events.push(`commit:${state.commits}`);
          sendJson(socket, {
            type: 'response.audio.delta',
            delta: Buffer.from([1, 2]).toString('base64'),
          });
        } else if (type === 'session.finish') {
          state.finishes += 1;
          state.events.push('finish');
          sendJson(socket, { type: 'session.finished' });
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
    const text: AsyncIterable<string> = {
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<string> {
        yield '第一段';
        yield '第二段';
        sourceDone = true;
      },
    };
    const stream = await provider.synthesizeStream(text, TTS_STREAM_OPTS);
    try {
      await waitFor(() => sourceDone);
      await sleep(10);
      expect(state.appends).toEqual([]);
      expect(state.commits).toBe(0);
      expect(state.finishes).toBe(0);

      sendJson(serverSocket!, { type: 'session.updated', session: { id: 'sess_tts' } });
      await waitFor(() => state.finishes === 1);
      expect(state.appends).toEqual(['第一段', '第二段']);
      expect(state.commits).toBe(2);
      expect(state.events).toEqual([
        'append:第一段',
        'commit:1',
        'append:第二段',
        'commit:2',
        'finish',
      ]);
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 1, 2]));
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('streams live text after session.updated and waits for the source to end before finish', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = { appends: [] as string[], finishes: 0 };

    const server = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts' } });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_tts' } });
        } else if (type === 'input_text_buffer.append') {
          state.appends.push(asString(msg.text) ?? '');
        } else if (type === 'input_text_buffer.commit') {
          sendJson(socket, {
            type: 'response.audio.delta',
            delta: Buffer.from([3, 4]).toString('base64'),
          });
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
      voice: 'Cherry',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const text: AsyncIterable<string> = {
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<string> {
        yield '第一段';
        await gate;
        yield '第二段';
      },
    };
    const stream = await provider.synthesizeStream(text, TTS_STREAM_OPTS);
    try {
      await waitFor(() => state.appends.length === 1);
      expect(state.appends).toEqual(['第一段']);
      expect(state.finishes).toBe(0);

      release();
      await waitFor(() => state.finishes === 1);
      expect(state.appends).toEqual(['第一段', '第二段']);
      const chunks = await collectChunks(stream.chunks);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([3, 4, 3, 4]));
    } finally {
      release();
      stream.cancel();
      await server.close();
    }
  });

  it('surfaces post-open provider errors through the chunks iterator', async () => {
    const server = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts' } });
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
    const stream = await provider.synthesizeStream(clauses('你好'), TTS_STREAM_OPTS);
    try {
      await expect(collectChunks(stream.chunks)).rejects.toThrow(/RateLimit: too many requests/);
    } finally {
      stream.cancel();
      await server.close();
    }
  });

  it('rejects synthesizeStream on a pre-open connection failure', async () => {
    const url = await closedEndpointUrl();
    const provider = createTTSProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(url).origin,
      model: 'qwen3-tts-flash-realtime',
      voice: 'Cherry',
      openTimeoutMs: 1_000,
    });
    await expect(provider.synthesizeStream(clauses('你好'), TTS_STREAM_OPTS)).rejects.toThrow();
  });

  it('rejects an already-aborted signal and aborts promptly while connecting', async () => {
    const hanging = await createHangingServer();
    const provider = createTTSProvider('qwen', {
      apiKey: 'qwen-key',
      baseUrl: new URL(hanging.url).origin,
      model: 'qwen3-tts-flash-realtime',
      voice: 'Cherry',
      openTimeoutMs: 5_000,
    });
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        provider.synthesizeStream(clauses('你好'), {
          ...TTS_STREAM_OPTS,
          signal: preAborted.signal,
        }),
      ).rejects.toThrow(/abort/i);

      const ac = new AbortController();
      const started = Date.now();
      const pending = provider.synthesizeStream(clauses('你好'), {
        ...TTS_STREAM_OPTS,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 40);
      await expect(pending).rejects.toThrow(/cancel|abort/i);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      await hanging.close();
    }
  });

  it('completes cleanly for an empty text source without session.finish', async () => {
    const state = {
      closedSockets: 0,
      appends: 0,
      commits: 0,
      finishes: 0,
    };
    const server = await createTestServer((socket) => {
      sendJson(socket, { type: 'session.created', session: { id: 'sess_tts' } });
      socket.on('close', () => {
        state.closedSockets += 1;
      });
      socket.on('message', (data) => {
        const msg = parseJson(data);
        const type = asString(msg.type);
        if (type === 'session.update') {
          sendJson(socket, { type: 'session.updated', session: { id: 'sess_tts' } });
        } else if (type === 'input_text_buffer.append') {
          state.appends += 1;
        } else if (type === 'input_text_buffer.commit') {
          state.commits += 1;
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
      voice: 'Cherry',
      openTimeoutMs: 2_000,
      finishTimeoutMs: 1_000,
    });
    const stream = await provider.synthesizeStream(emptyText(), TTS_STREAM_OPTS);
    try {
      const chunks = await collectChunks(stream.chunks);
      expect(chunks).toEqual([]);
      await waitFor(() => state.closedSockets === 1);
      expect(state.appends).toBe(0);
      expect(state.commits).toBe(0);
      expect(state.finishes).toBe(0);
    } finally {
      stream.cancel();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// sherpa-local
// ---------------------------------------------------------------------------

describe('sherpa-local TTS AbortSignal', () => {
  it('rejects synthesizeStream when the signal is already aborted', async () => {
    const provider = createTTSProvider('sherpa-local', { baseUrl: 'http://127.0.0.1:8788' });
    const ac = new AbortController();
    ac.abort();
    await expect(
      provider.synthesizeStream(clauses('你好'), {
        ...TTS_STREAM_OPTS,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/aborted/i);
  });

  it('aborts the active fetch and ends chunk iteration promptly', async () => {
    const sockets = new Set<net.Socket>();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      res.write(Buffer.from([5, 6, 7, 8]));
      // Keep the response open so the stream is waiting for more chunks.
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP server has no address');

    const ac = new AbortController();
    const provider = createTTSProvider('sherpa-local', {
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
    const stream = await provider.synthesizeStream(clauses('你好'), {
      ...TTS_STREAM_OPTS,
      signal: ac.signal,
    });
    try {
      const iterator = stream.chunks[Symbol.asyncIterator]();
      const first = await withTimeout(iterator.next(), 1_000);
      if (first.done) throw new Error('Expected an audio chunk');
      expect(Buffer.from(first.value)).toEqual(Buffer.from([5, 6, 7, 8]));

      const pending = iterator.next();
      ac.abort();
      const second = await withTimeout(pending, 1_000);
      expect(second.done).toBe(true);
    } finally {
      stream.cancel();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
