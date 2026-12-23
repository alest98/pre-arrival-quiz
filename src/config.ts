import { z } from 'zod';

const blankAsMissing = (value: unknown) => (value === '' ? undefined : value);
const optional = z.preprocess(blankAsMissing, z.string().optional());
const wholeNumber = (fallback: number) =>
  z.preprocess(blankAsMissing, z.coerce.number().int().positive().default(fallback));

const Env = z.object({
  STAFF_API_KEY: z.string({ error: 'is required' }).min(1, 'is required'),
  DATABASE_PATH: z.preprocess(blankAsMissing, z.string().default('quiz.db')),
  PORT: wholeNumber(3000),
  LLM_BASE_URL: optional,
  LLM_API_KEY: optional,
  LLM_MODEL: optional,
  LLM_VERIFIER_MODEL: optional,
  LLM_TIMEOUT_MS: wholeNumber(20_000),
  LLM_REASONING_EFFORT: optional,
});

export interface LlmConfig {
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  verifierModel: string;
  timeoutMs: number;
  /** Sent only when set, because not every API accepts it. */
  reasoningEffort: string | undefined;
}

export interface Config {
  staffKey: string;
  databasePath: string;
  port: number;
  /** Undefined unless both the base URL and the model are set. */
  llm: LlmConfig | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`);
    throw new Error(`Invalid settings: ${problems.join('; ')}`);
  }
  const e = parsed.data;
  const llm =
    e.LLM_BASE_URL && e.LLM_MODEL
      ? {
          baseUrl: e.LLM_BASE_URL.replace(/\/+$/, ''),
          apiKey: e.LLM_API_KEY,
          model: e.LLM_MODEL,
          verifierModel: e.LLM_VERIFIER_MODEL ?? e.LLM_MODEL,
          timeoutMs: e.LLM_TIMEOUT_MS,
          reasoningEffort: e.LLM_REASONING_EFFORT,
        }
      : undefined;
  return { staffKey: e.STAFF_API_KEY, databasePath: e.DATABASE_PATH, port: e.PORT, llm };
}
