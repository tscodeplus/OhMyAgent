import { describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createStreamingSTTProvider } from '../../src/media-providers/stt/streaming-factory.js';
import {
  isInitialSttError,
  type StreamingSTTOptions,
} from '../../src/media-providers/stt/streaming.js';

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

function headerAction(msg: Record<string, unknown>): string | undefined {
  const header = msg.header as Record<string, unknown> | undefined;
  return typeof header?.action === 'string' ? header.action : undefined;
}

function taskIdOf(msg: Record<string, unknown>): string {
  const header = msg.header as Record<string, unknown> | undefined;
  return typeof header?.task_id === 'string' ? header.task_id : '';
}

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function sendStarted(socket: WebSocket, taskId: string): void {
  sendJson(socket, { header: { task_id: taskId, event: 'task-started' } });
}

function sendFinished(socket: WebSocket, taskId: string): void {
  sendJson(socket, { header: { task_id: taskId, event: 'task-finished' } });
}

function sendSentence(socket: WebSocket, taskId: string, text: string, sentenceEnd: boolean): void {
  sendJson(socket, {
    header: { task_id: taskId, event: 'result-generated' },
    payload: { output: { sentence: { text, sentence_end: sentenceEnd } } },
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DASHSCOPE_OPTS: StreamingSTTOptions = {
  model: 'paraformer-realtime-v2',
  sampleRate: 16_000,
  channels: 1,
};

describe('DashScope realtime STT finish-timeout and early-open behavior', () => {
  it('finalizes recognized text on finish timeout without emitting an error', async () => {
    const state = { connections: 0, binaries: 0 };
    const server = await createTestServer((socket) => {
      state.connections++;
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          state.binaries++;
          if (state.binaries === 1) sendSentence(socket, taskId, '第一句', true);
          if (state.binaries === 2) sendSentence(socket, taskId, '第二句', false);
          return;
        }
        const msg = parseJson(data);
        if (headerAction(msg) === 'run-task') {
          taskId = taskIdOf(msg);
          sendStarted(socket, taskId);
        }
        // finish-task deliberately never receives task-finished.
      });
    });

    const finals: Array<{ text: string; utteranceId: string }> = [];
    const partials: string[] = [];
    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 80,
    });
    const session = await provider.open(DASHSCOPE_OPTS, {
      onPartial: (text) => partials.push(text),
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.from([1, 2]));
      await waitFor(() => partials.includes('第一句'));
      session.pushPcm(Buffer.from([3, 4]));
      await waitFor(() => partials.includes('第一句第二句'));
      session.endUtterance();
      await waitFor(() => finals.length === 1);
      expect(finals[0]).toEqual({ text: '第一句第二句', utteranceId: '1' });
      expect(errors).toEqual([]);
      // The timeout path retires the task and pre-opens the next warm task.
      await waitFor(() => state.connections === 2);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('keeps the error path for an empty finish timeout', async () => {
    const server = await createTestServer((socket) => {
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = parseJson(data);
        if (headerAction(msg) === 'run-task') {
          taskId = taskIdOf(msg);
          sendStarted(socket, taskId);
        }
        // finish-task never completes.
      });
    });

    const finals: string[] = [];
    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 60,
    });
    const session = await provider.open(DASHSCOPE_OPTS, {
      onFinal: (text) => finals.push(text),
      onError: (err) => errors.push(err),
    });

    try {
      session.endUtterance();
      await waitFor(() => errors.length === 1);
      expect(errors[0]!.message).toMatch(/finish timed out/);
      expect(finals).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('resolves open() once run-task is sent and queues audio/finish until task-started', async () => {
    const state = {
      connections: 0,
      runTasks: 0,
      binaries: 0,
      finishTasks: 0,
      events: [] as string[],
    };
    let releaseStarted!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      releaseStarted = resolve;
    });
    const server = await createTestServer((socket) => {
      state.connections++;
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          state.binaries++;
          state.events.push('binary');
          return;
        }
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          state.runTasks++;
          state.events.push('run-task');
          void startedGate.then(() => {
            if (socket.readyState === WebSocket.OPEN) sendStarted(socket, taskId);
          });
        } else if (action === 'finish-task') {
          state.finishTasks++;
          state.events.push('finish-task');
          sendFinished(socket, taskId);
        }
      });
    });

    const finals: string[] = [];
    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 200,
    });
    // open() must resolve before the provider sends task-started.
    const session = await provider.open(DASHSCOPE_OPTS, {
      onFinal: (text) => finals.push(text),
      onError: (err) => errors.push(err),
    });

    try {
      await waitFor(() => state.runTasks === 1);
      session.pushPcm(Buffer.from([1, 2]));
      session.endUtterance();
      await sleep(30);
      expect(state.binaries).toBe(0);
      expect(state.finishTasks).toBe(0);

      releaseStarted();
      await waitFor(() => finals.length === 1);
      expect(finals).toEqual(['']);
      expect(state.binaries).toBe(1);
      expect(state.finishTasks).toBe(1);
      // The final settles the utterance in order; the adapter then pre-opens a
      // warm task for the next one, which may land before this assertion on a
      // slower runner.
      expect(state.events.slice(0, 3)).toEqual(['run-task', 'binary', 'finish-task']);
      expect(state.events.slice(3).every((event) => event === 'run-task')).toBe(true);
      expect(state.runTasks).toBeLessThanOrEqual(2);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('pre-opens the next task and swallows idle warm-task errors until the next push', async () => {
    const state = {
      connections: 0,
      runTasks: 0,
      binaries: [] as Array<{ index: number; data: Buffer }>,
    };
    const server = await createTestServer((socket) => {
      const index = state.connections++;
      if (index === 1) {
        // Warm pre-open fails while idle: it never answers task-started and
        // closes after the next task has been pre-opened.
        setTimeout(() => {
          try {
            socket.close();
          } catch {
            // Already closed.
          }
        }, 50);
        return;
      }
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          state.binaries.push({ index, data: rawToBuffer(data) });
          return;
        }
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          state.runTasks++;
          sendStarted(socket, taskId);
        } else if (action === 'finish-task') {
          sendFinished(socket, taskId);
        }
      });
    });

    const finals: string[] = [];
    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 500,
    });
    const session = await provider.open(DASHSCOPE_OPTS, {
      onFinal: (text) => finals.push(text),
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.from([1, 2]));
      session.endUtterance();
      await waitFor(() => finals.length === 1);

      // Next task was pre-opened in the background and then fails silently.
      await waitFor(() => state.connections === 2);
      await sleep(100);
      expect(errors).toEqual([]);

      // The next utterance retries and reopens the task.
      session.pushPcm(Buffer.from([5, 6]));
      await waitFor(() => state.connections === 3);
      await waitFor(() => state.binaries.some((b) => b.index === 2));
      const retried = state.binaries.find((b) => b.index === 2)!;
      expect(retried.data).toEqual(Buffer.from([5, 6]));
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('cancelUtterance closes the current task and pre-opens a fresh warm task', async () => {
    const state = {
      connections: 0,
      finishTasks: new Map<number, number>(),
      binaries: [] as Array<{ index: number; data: Buffer }>,
    };
    const server = await createTestServer((socket) => {
      const index = state.connections++;
      let taskId = '';
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          state.binaries.push({ index, data: rawToBuffer(data) });
          return;
        }
        const msg = parseJson(data);
        const action = headerAction(msg);
        if (action === 'run-task') {
          taskId = taskIdOf(msg);
          sendStarted(socket, taskId);
        } else if (action === 'finish-task') {
          state.finishTasks.set(index, (state.finishTasks.get(index) ?? 0) + 1);
          // A late result from the canceled task must be ignored.
          sendSentence(socket, taskId, '应丢弃', true);
          sendFinished(socket, taskId);
        }
      });
    });

    const finals: string[] = [];
    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 500,
    });
    const session = await provider.open(DASHSCOPE_OPTS, {
      onFinal: (text) => finals.push(text),
      onError: (err) => errors.push(err),
    });

    try {
      session.pushPcm(Buffer.from([1, 2]));
      await waitFor(() => state.binaries.some((b) => b.index === 0));
      session.cancelUtterance();
      await waitFor(() => state.finishTasks.get(0) === 1);
      await waitFor(() => state.connections === 2);

      session.pushPcm(Buffer.from([3, 4]));
      await waitFor(() => state.binaries.some((b) => b.index === 1));
      const next = state.binaries.find((b) => b.index === 1)!;
      expect(next.data).toEqual(Buffer.from([3, 4]));
      expect(finals).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await session.close();
      await server.close();
    }
  });

  it('emits non-initial runtime errors for failures after open() resolved', async () => {
    const server = await createTestServer((socket) => {
      socket.on('message', (data) => {
        const msg = parseJson(data);
        if (headerAction(msg) !== 'run-task') return;
        sendJson(socket, {
          header: {
            task_id: taskIdOf(msg),
            event: 'task-failed',
            error_code: 'InvalidParameter',
            error_message: 'boom',
          },
          payload: {},
        });
      });
    });

    const errors: Error[] = [];
    const provider = createStreamingSTTProvider('dashscope', {
      apiKey: 'test-key',
      baseUrl: server.url,
      openTimeoutMs: 2_000,
      finishTimeoutMs: 500,
    });
    try {
      const session = await provider.open(DASHSCOPE_OPTS, {
        onFinal: () => undefined,
        onError: (err) => errors.push(err),
      });
      try {
        await waitFor(() => errors.length === 1);
        expect(errors[0]!.message).toMatch(/InvalidParameter/);
        expect(isInitialSttError(errors[0])).toBe(false);
      } finally {
        await session.close();
      }
    } finally {
      await server.close();
    }
  });
});
