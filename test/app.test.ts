import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { Deps } from '../src/domain.ts';
import { type RulesServer, serveRules, testDeps } from './helpers.ts';

const STAFF_KEY = 'test-staff-key';
let rules: RulesServer;
let deps: Deps;
let app: FastifyInstance;
beforeEach(async () => {
  rules = await serveRules();
  deps = testDeps();
  app = buildApp({ ...deps, staffKey: STAFF_KEY });
});
afterEach(async () => {
  await app.close();
  await rules.close();
});

type Method = InjectOptions['method'];
async function call(method: Method, url: string, body?: object, headers: object = {}) {
  const payload = body && { payload: body };
  const response = await app.inject({ method, url, headers: { ...headers }, ...payload });
  return { status: response.statusCode, body: response.json() };
}
const staff = (method: Method, url: string, body?: object) =>
  call(method, url, body, { 'x-staff-key': STAFF_KEY });

async function setUp(id = 'harbor-lofts') {
  const saved = await staff('PUT', `/v1/buildings/${id}`, { name: id, rulesUrl: rules.url(id) });
  const built = await staff('POST', `/v1/buildings/${id}/banks`);
  return { saved, built };
}
const start = (buildingId = 'harbor-lofts') =>
  staff('POST', '/v1/attempts', { buildingId, guestRef: 'BK-1042' });
const correctAnswers = (attemptId: string) =>
  deps.db
    .prepare('SELECT bank_question_id AS id, correct FROM attempt_questions WHERE attempt_id = ?')
    .all(attemptId)
    .map((q) => ({ questionId: q.id, selected: JSON.parse(q.correct as string) }));

test.each(['harbor-lofts', 'pine-court'])('full flow for %s, without an LLM', async (id) => {
  const { saved, built } = await setUp(id);
  expect(saved.status).toBe(200);
  expect(built).toMatchObject({ status: 201, body: { version: 1, sources: { llm: 0 } } });
  expect(built.body).not.toHaveProperty('created');
  expect(await staff('POST', `/v1/buildings/${id}/banks`, { force: false })).toMatchObject({
    status: 200,
    body: { bankId: built.body.bankId },
  });

  const started = await start(id);
  expect(started).toMatchObject({ status: 201, body: { number: 1, status: 'active' } });
  const { attemptId } = started.body;
  expect(await start(id)).toEqual({ status: 200, body: started.body });
  const { quizUrl, ...attempt } = started.body;
  expect(quizUrl).toBe(`http://localhost:80/quiz/${attemptId}`);
  expect(attempt).toMatchObject({ maxAttempts: 3 });
  expect(await call('GET', `/v1/attempts/${attemptId}`)).toEqual({ status: 200, body: attempt });
  expect(JSON.stringify(started.body)).not.toMatch(/"correct"|"rule"|"source"/);
  expect(started.body.questions.map((q: { weight: number }) => q.weight)).toEqual([
    1, 1.1, 1.21, 1.331, 1.4641, 1.6105,
  ]);

  const answers = correctAnswers(attemptId);
  const submitted = await call('POST', `/v1/attempts/${attemptId}/submit`, { answers });
  expect(submitted).toMatchObject({ status: 200, body: { finalScore: 4, passed: true } });
  expect(await call('GET', `/v1/attempts/${attemptId}`)).toEqual(submitted);
  expect(await start(id)).toMatchObject({ status: 409, body: { error: { code: 'ALREADY_PASSED' } } });
});

test('the guest page is served without the staff key and holds no quiz data', async () => {
  await setUp();
  const { attemptId } = (await start()).body;
  const page = await app.inject({ url: `/quiz/${attemptId}` });
  expect(page.statusCode).toBe(200);
  expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(page.body).toMatch(/^<!doctype html>/i);
  expect(page.body).not.toContain(attemptId);
});

test('a guest who failed can retake through the link', async () => {
  await setUp();
  const { attemptId, questions } = (await start()).body;
  const answers = questions.map((q: { questionId: string }) => ({
    questionId: q.questionId,
    selected: [],
  }));
  expect(await call('POST', `/v1/attempts/${attemptId}/submit`, { answers })).toMatchObject({
    body: { finalScore: 0, passed: false },
  });
  const retake = await call('POST', `/v1/attempts/${attemptId}/retake`);
  expect(retake).toMatchObject({ status: 201, body: { number: 2, status: 'active' } });
  expect(retake.body.attemptId).not.toBe(attemptId);
  expect(await call('POST', `/v1/attempts/${attemptId}/retake`)).toEqual({
    status: 200,
    body: retake.body,
  });
});

test.each<[Method, string]>([
  ['PUT', '/v1/buildings/harbor-lofts'],
  ['POST', '/v1/buildings/harbor-lofts/banks'],
  ['POST', '/v1/attempts'],
])('staff route needs the key: %s %s', async (method, url) => {
  const denied = { status: 401, body: { error: { code: 'UNAUTHORIZED' } } };
  expect(await call(method, url, {})).toMatchObject(denied);
  expect(await call(method, url, {}, { 'x-staff-key': 'wrong' })).toMatchObject(denied);
});

test.each<[string, Method, string, object]>([
  ['blank guest reference', 'POST', '/v1/attempts', { buildingId: 'x', guestRef: '  ' }],
  ['missing guest reference', 'POST', '/v1/attempts', { buildingId: 'x' }],
  ['rules URL that is not HTTP', 'PUT', '/v1/buildings/x', { name: 'X', rulesUrl: 'file:///etc/hosts' }],
  ['building ID with spaces', 'PUT', '/v1/buildings/a%20b', { name: 'X', rulesUrl: 'http://x.test' }],
  ['answers that are not a list', 'POST', '/v1/attempts/x/submit', { answers: 'a' }],
])('%s returns 422', async (_name, method, url, body) => {
  const response = await staff(method, url, body);
  expect(response).toMatchObject({ status: 422, body: { error: { code: 'VALIDATION_FAILED' } } });
  expect(response.body.error.message).toBeTruthy();
});

test('broken JSON returns 400 and an empty JSON body is allowed', async () => {
  await setUp();
  const headers = { 'content-type': 'application/json', 'x-staff-key': STAFF_KEY };
  const url = '/v1/buildings/harbor-lofts/banks';
  const broken = await app.inject({ method: 'POST', url, headers, payload: '{"force":' });
  expect(broken.statusCode).toBe(400);
  expect(broken.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
  const empty = await app.inject({ method: 'POST', url, headers, payload: '' });
  expect(empty.statusCode).toBe(200);
});

test('unknown routes, buildings and attempts return 404', async () => {
  expect(await call('GET', '/nope')).toMatchObject({
    status: 404,
    body: { error: { code: 'NOT_FOUND' } },
  });
  expect(await staff('POST', '/v1/buildings/nope/banks')).toMatchObject({
    status: 404,
    body: { error: { code: 'BUILDING_NOT_FOUND' } },
  });
  expect(await call('GET', '/v1/attempts/nope')).toMatchObject({
    status: 404,
    body: { error: { code: 'ATTEMPT_NOT_FOUND' } },
  });
});

test('unexpected errors do not leak their message', async () => {
  deps.db.close();
  const response = await call('GET', '/v1/attempts/x');
  expect(response).toMatchObject({ status: 500, body: { error: { code: 'INTERNAL_ERROR' } } });
  expect(JSON.stringify(response.body)).not.toMatch(/database/i);
  deps.db.open();
});

test('settings have defaults, and blank values count as missing', () => {
  expect(() => loadConfig({ STAFF_API_KEY: '' })).toThrow(/STAFF_API_KEY/);
  expect(loadConfig({ STAFF_API_KEY: 'k', PORT: '', LLM_BASE_URL: 'http://llm.test' })).toEqual({
    staffKey: 'k',
    databasePath: 'quiz.db',
    port: 3000,
    llm: undefined,
  });
  const llm = { LLM_BASE_URL: 'http://llm.test/v1/', LLM_MODEL: 'small', LLM_TIMEOUT_MS: '' };
  expect(loadConfig({ STAFF_API_KEY: 'k', ...llm }).llm).toEqual({
    baseUrl: 'http://llm.test/v1',
    apiKey: undefined,
    model: 'small',
    verifierModel: 'small',
    timeoutMs: 20000,
    reasoningEffort: undefined,
  });
  const low = { ...llm, LLM_REASONING_EFFORT: 'low' };
  expect(loadConfig({ STAFF_API_KEY: 'k', ...low }).llm).toMatchObject({ reasoningEffort: 'low' });
  expect(() => loadConfig({ STAFF_API_KEY: 'k', PORT: 'abc' })).toThrow(/PORT/);
});
