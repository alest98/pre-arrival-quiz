import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { guestResults, mostMissed } from './analytics.ts';
import { getAttempt, retakeAttempt, startAttempt, submitAttempt } from './attempts.ts';
import { type BuildDeps, buildBank, type LlmGenerator, type Log } from './banks/build.ts';
import { saveBuilding } from './banks/store.ts';
import type { Deps } from './domain.ts';
import { AppError } from './errors.ts';

const BuildingId = z.string().regex(/^[a-z0-9-]{1,64}$/, 'use lowercase letters, digits and hyphens');
const BuildingBody = z.object({
  name: z.string().trim().min(1),
  rulesUrl: z.url({ protocol: /^https?$/ }),
});
const BankBody = z.object({ force: z.boolean().default(false) });
const AttemptBody = z.object({
  buildingId: z.string().min(1),
  guestRef: z.string().trim().min(1).max(64),
});
const SubmitBody = z.object({
  answers: z.array(z.object({ questionId: z.string(), selected: z.array(z.string()) })),
});

const QUIZ_PAGE = readFileSync(join(import.meta.dirname, 'quiz.html'), 'utf8');

type WithId = { Params: { id: string } };

export function buildApp(
  options: Deps & {
    staffKey: string;
    logger?: boolean;
    /** Left out when no LLM is configured. */
    createLlm?: ((log: Log) => LlmGenerator) | undefined;
  },
): FastifyInstance {
  const { staffKey, logger = false, createLlm, ...rest } = options;
  const app = Fastify({ logger });
  const deps: BuildDeps = { ...rest, log: app.log, generate: createLlm?.(app.log) };
  const { db } = deps;

  // Bodies are optional on some routes, so an empty JSON body is not an error.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (body === '') done(null, undefined);
    else parseJson(request, body as string, done);
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send(errorBody('NOT_FOUND', 'This route does not exist.')),
  );
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).send(errorBody(error.code, error.message, error.details));
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send(errorBody('INVALID_REQUEST', error.message));
    }
    request.log.error(error);
    return reply.status(500).send(errorBody('INTERNAL_ERROR', 'Something went wrong.'));
  });

  const expectedKey = digest(staffKey);
  const staff = {
    onRequest: async (request: FastifyRequest) => {
      if (!timingSafeEqual(digest(String(request.headers['x-staff-key'] ?? '')), expectedKey)) {
        throw new AppError(401, 'UNAUTHORIZED', 'Send a valid X-Staff-Key header.');
      }
    },
  };

  app.put<WithId>('/v1/buildings/:id', staff, async (request) => {
    const id = parse(BuildingId, request.params.id, 'id');
    const { name, rulesUrl } = saveBuilding(db, { id, ...parse(BuildingBody, request.body) });
    return { id, name, rulesUrl };
  });

  app.post<WithId>('/v1/buildings/:id/banks', staff, async (request, reply) => {
    const { force } = parse(BankBody, request.body ?? {});
    const { created, ...bank } = await buildBank(deps, { buildingId: request.params.id, force });
    return reply.status(created ? 201 : 200).send(bank);
  });

  app.post('/v1/attempts', staff, async (request, reply) => {
    const { attemptId, created } = startAttempt(deps, parse(AttemptBody, request.body));
    const quizUrl = `${request.protocol}://${request.host}/quiz/${attemptId}`;
    return reply.status(created ? 201 : 200).send({ ...getAttempt(db, attemptId), quizUrl });
  });

  // The page is the same for everyone: it reads the attempt ID from its own address.
  app.get('/quiz/:id', (_request, reply) => reply.type('text/html; charset=utf-8').send(QUIZ_PAGE));

  app.get<WithId>('/v1/attempts/:id', async (request) => getAttempt(db, request.params.id));

  app.post<WithId>('/v1/attempts/:id/submit', async (request) =>
    submitAttempt(deps, request.params.id, parse(SubmitBody, request.body).answers),
  );

  app.post<WithId>('/v1/attempts/:id/retake', async (request, reply) => {
    const { attemptId, created } = retakeAttempt(deps, request.params.id);
    return reply.status(created ? 201 : 200).send(getAttempt(db, attemptId));
  });

  app.get<WithId>('/v1/buildings/:id/attempts', staff, async (request) =>
    guestResults(db, request.params.id),
  );

  app.get<WithId>('/v1/buildings/:id/most-missed', staff, async (request) =>
    mostMissed(db, request.params.id),
  );

  return app;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, name = 'body'): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) => `${issue.path.join('.') || name}: ${issue.message}`,
  );
  throw new AppError(422, 'VALIDATION_FAILED', problems.join('; '));
}

function errorBody(code: string, message: string, details?: Record<string, unknown>) {
  return { error: { code, message, ...(details && { details }) } };
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}
