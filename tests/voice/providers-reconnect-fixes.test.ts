import { describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createStreamingSTTProvider } from '../../src/media-providers/stt/streaming-factory.js';
import type { StreamingSTTOptions } from '../../src/media-providers/stt/streaming.js';

interface TestServer {
  url: string;
  close(): Promise<void>;
}

function createTestServer(onConnection: (socket: WebSocket) => void): Promise<TestServer> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', (socket) => onConnection(socket));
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
  return JSON.parse(rawToBuffer(data).toString('utf8')) as Record<string, unknown>;
}

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

const STT_OPEN_OPTS: StreamingSTTOptions = {
  model: 'qwen3-asr-flash-realtime',
  language: 'zh-CN',
  sampleRate: 16_000,
  channels: 1,
};

describe('Qwen realtime STT stale partial cleanup', () => {
  it.each(['close', 'error'] as const)(
    'does not carry prior partial text across a reconnect after a connection %s',
    async (mode) => {
      const state = { connections: 0 };
      const server = await createTestServer((socket) => {
        const connectionIndex = state.connections++;
        sendJson(socket, { type: 'session.created', session: { id: `sess_${connectionIndex}` } });
        socket.on('message', (data) => {
          const msg = parseJson(data);
          const type = msg.type;
          if (type === 'session.update') {
            sendJson(socket, {
              type: 'session.updated',
              session: { id: `sess_${connectionIndex}` },
            });
          } else if (type === 'input_audio_buffer.append') {
            if (connectionIndex === 0) {
              sendJson(socket, {
                type: 'conversation.item.input_audio_transcription.text',
                text: '旧',
                stash: '',
              });
              if (mode === 'close') {
                socket.close();
              } else {
                sendJson(socket, {
                  type: 'error',
                  error: { code: 'RateLimit', message: 'connection failed' },
                });
              }
            } else {
              sendJson(socket, {
                type: 'conversation.item.input_audio_transcription.delta',
                delta: '新',
              });
            }
          }
          // Second connection's commit deliberately never completes so the
          // finish-timeout fallback emits the accumulated partial transcript.
        });
      });

      const partials: string[] = [];
      const finals: Array<{ text: string; utteranceId: string }> = [];
      const errors: Error[] = [];
      const provider = createStreamingSTTProvider('qwen', {
        apiKey: 'qwen-key',
        baseUrl: new URL(server.url).origin,
        model: 'qwen3-asr-flash-realtime',
        chunkMs: 10,
        openTimeoutMs: 2_000,
        finishTimeoutMs: 60,
      });
      const session = await provider.open(STT_OPEN_OPTS, {
        onPartial: (text) => partials.push(text),
        onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
        onError: (err) => errors.push(err),
      });

      try {
        session.pushPcm(Buffer.alloc(320, 1));
        await waitFor(() => partials.length === 1);
        expect(partials[0]).toBe('旧');
        await waitFor(() => errors.length === 1);

        session.pushPcm(Buffer.alloc(320, 2));
        session.endUtterance();
        await waitFor(() => finals.length === 1);
        expect(partials).toEqual(['旧', '新']);
        expect(finals[0]).toEqual({ text: '新', utteranceId: '1' });
        expect(errors).toHaveLength(1);
        expect(errors[0]!.message).toMatch(mode === 'close' ? /closed unexpectedly/ : /RateLimit/);
      } finally {
        await session.close();
        await server.close();
      }
    },
  );
});

const DASH_SCOPE_OPTS: StreamingSTTOptions = {
  model: 'paraformer-realtime-v2',
  sampleRate: 16_000,
  channels: 1,
};

describe('DashScope realtime STT failed background reopen', () => {
  it('preserves queued audio across a failed background reopen and flushes it on retry', async () => {
    const state = {
      connections: 0,
      runTasks: 0,
      finishTasks: 0,
      retryBinaries: [] as Buffer[],
    };
    const server = await createTestServer((socket) => {
      const connectionIndex = state.connections++;
      if (connectionIndex === 1) {
        // Warm pre-open after cancel fails while the next utterance is being
        // queued; close slightly later so the queued frame arrives first.
        setTimeout(() => {
          try {
            socket.close();
          } catch {
            // Already closed.
          }
        }, 200);
        return;
      }
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          if (connectionIndex === 2) state.retryBinaries.push(rawToBuffer(data));
          return;
        }
        const msg = parseJson(data);
        const header = msg.header as Record<string, unknown> | undefined;
        const action = typeof header?.action === 'string' ? header.action : undefined;
        if (action === 'run-task') {
          taskId = typeof header?.task_id === 'string' ? header.task_id : '';
          state.runTasks += 1;
          sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
        } else if (action === 'finish-task') {
          state.finishTasks += 1;
          sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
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
    const session = await provider.open(DASH_SCOPE_OPTS, {
      onFinal: () => undefined,
      onError: (err) => errors.push(err),
    });

    try {
      await waitFor(() => state.runTasks === 1);
      session.cancelUtterance();
      await waitFor(() => state.finishTasks === 1);
      // cancelUtterance pre-opens a fresh warm task on connection 2.
      await waitFor(() => state.connections === 2);

      session.pushPcm(Buffer.from([3, 4]));
      await waitFor(() => errors.length === 1);

      // The retry connects successfully and must flush the frame queued for
      // the failed background open before the new frame.
      session.pushPcm(Buffer.from([5, 6]));
      await waitFor(() => state.connections === 3 && state.retryBinaries.length === 2);
      expect(state.retryBinaries).toEqual([Buffer.from([3, 4]), Buffer.from([5, 6])]);
    } finally {
      await session.close();
      await server.close();
    }
  });
});
