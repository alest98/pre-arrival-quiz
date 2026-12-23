import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { createLlmClient, LlmError } from '../src/llm/client.ts';

interface Reply {
  status?: number;
  content?: string;
  body?: string;
  delayMs?: number;
}

let server: Server;
let replies: Reply[];
let requests: { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[];
beforeEach(async () => {
  replies = [];
  requests = [];
  server = createServer((request, response) => {
    let data = '';
    request.on('data', (chunk) => (data += chunk));
    request.on('end', () => {
      requests.push({ url: request.url!, headers: request.headers, body: JSON.parse(data) });
      const { status = 200, content = '', body, delayMs = 0 } = replies.shift()!;
      const payload = body ?? JSON.stringify({ choices: [{ message: { content } }] });
      setTimeout(() => response.writeHead(status).end(payload), delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const log = { info: vi.fn(), warn: vi.fn() };
const ask = (apiKey?: string, timeoutMs = 2000, reasoningEffort?: string) => {
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const schema = z.object({ ok: z.boolean() });
  const input = { model: 'small', system: 'Be brief.', user: 'Go.', schema };
  return createLlmClient({ baseUrl, apiKey, timeoutMs, reasoningEffort }, log).json(input);
};
const good: Reply = { content: '{"ok":true}' };

test('sends the prompt and reads a valid reply', async () => {
  replies = [good];
  expect(await ask('secret-key')).toEqual({ ok: true });
  expect(requests[0]).toMatchObject({
    url: '/v1/chat/completions',
    headers: { authorization: 'Bearer secret-key' },
    body: {
      model: 'small',
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Go.' },
      ],
    },
  });
});

test('sends no authorization header without a key', async () => {
  replies = [good];
  await ask();
  expect(requests[0]!.headers).not.toHaveProperty('authorization');
});

test('reads JSON inside a Markdown code fence', async () => {
  replies = [{ content: 'Here you go:\n```json\n{"ok":true}\n```\n' }];
  expect(await ask()).toEqual({ ok: true });
});

test.each<[string, Reply]>([
  ['rate limit', { status: 429 }],
  ['server error', { status: 500 }],
  ['invalid JSON', { content: '{"ok":' }],
  ['unexpected shape', { content: '{"ok":"maybe"}' }],
  ['reply without choices', { body: '{}' }],
  [
    'output the provider rejected as invalid JSON',
    { status: 400, body: '{"error":{"code":"json_validate_failed"}}' },
  ],
  ['timeout', { ...good, delayMs: 400 }],
])('retries once after: %s', async (_name, first) => {
  replies = [first, good];
  expect(await ask(undefined, 150)).toEqual({ ok: true });
  expect(requests).toHaveLength(2);
});

test('gives up after two tries', async () => {
  replies = [{ status: 500 }, { status: 500 }];
  await expect(ask()).rejects.toThrow(LlmError);
  expect(requests).toHaveLength(2);
});

test('does not retry a rejected key, and never logs it', async () => {
  replies = [{ status: 401 }];
  await expect(ask('secret-key')).rejects.toThrow(/401/);
  expect(requests).toHaveLength(1);
  const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls]);
  expect(logged).toContain('small');
  expect(logged).not.toContain('secret-key');
});

test('sends the reasoning effort only when it is set', async () => {
  replies = [good, good];
  await ask();
  await ask(undefined, 2000, 'low');
  expect(requests[0]!.body).not.toHaveProperty('reasoning_effort');
  expect(requests[1]!.body).toMatchObject({ reasoning_effort: 'low' });
});

test("reports the provider's error code, and does not retry other bad requests", async () => {
  const error = { code: 'model_not_found', message: 'Bad key secret-key' };
  replies = [{ status: 400, body: JSON.stringify({ error }) }];
  await expect(ask()).rejects.toThrow('LLM answered with status 400 (model_not_found)');
  expect(requests).toHaveLength(1);
});
