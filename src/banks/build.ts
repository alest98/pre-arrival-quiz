import type { Deps, NewQuestion, Passage } from '../domain.ts';
import { AppError } from '../errors.ts';
import { fallbackQuestions } from '../rules/fallback.ts';
import { fetchRules } from '../rules/fetch.ts';
import { splitPassages } from '../rules/passages.ts';
import { extractValues } from '../rules/values.ts';
import { guaranteedAttempts, spreadAcrossSections } from '../selection.ts';
import {
  assertRebuildAllowed,
  type Bank,
  getBuilding,
  latestBank,
  publishBank,
  setRulesHash,
} from './store.ts';

const MAX_QUESTIONS = 16;
const TARGET_QUESTIONS = 14;
const MIN_QUESTIONS = 6;

/** How many LLM questions each check dropped. */
export interface Rejected {
  schema: number;
  evidence: number;
  verifier: number;
}

export interface LlmResult {
  questions: NewQuestion[];
  rejected: Rejected;
}

export type LlmGenerator = (passages: Passage[], rulesText: string) => Promise<LlmResult>;

export interface Log {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
}

export interface BuildDeps extends Deps {
  /** Missing when no LLM is configured. */
  generate?: LlmGenerator | undefined;
  log: Log;
}

export interface BuildResult {
  created: boolean;
  bankId: string;
  version: number;
  questionCount: number;
  target: number;
  guaranteedAttempts: number;
  sources: { llm: number; fallback: number };
  rejected: Rejected;
}

const NONE_REJECTED: Rejected = { schema: 0, evidence: 0, verifier: 0 };

export async function buildBank(
  deps: BuildDeps,
  input: { buildingId: string; force: boolean },
): Promise<BuildResult> {
  const { db, log } = deps;
  const { buildingId, force } = input;
  const rules = await fetchRules(getBuilding(db, buildingId).rulesUrl);
  setRulesHash(db, buildingId, rules.hash);

  const existing = latestBank(db, buildingId, rules.hash);
  if (existing && !force) return describe(existing, false, NONE_REJECTED);
  if (existing) assertRebuildAllowed(db, existing.id);

  const passages = splitPassages(rules.text);
  const { questions: llm, rejected } = await generateWithLlm(deps, passages, rules.text);
  const questions = topUp(llm.slice(0, MAX_QUESTIONS), fallbackQuestions(passages));
  if (questions.length < MIN_QUESTIONS) {
    log.warn({ buildingId, valid: questions.length, rejected }, 'not enough questions');
    throw new AppError(
      422,
      'NOT_ENOUGH_QUESTIONS',
      `Only ${questions.length} valid questions could be made; ${MIN_QUESTIONS} are needed. ` +
        'Add specific rules, such as times and prices, or check the LLM settings.',
      { valid: questions.length, required: MIN_QUESTIONS, rejected },
    );
  }

  const { bank, created } = publishBank(deps, {
    buildingId,
    rulesHash: rules.hash,
    rulesText: rules.text,
    questions,
    force,
  });
  const result = describe(bank, created, rejected);
  log.info({ buildingId, ...result }, 'question bank ready');
  return result;
}

async function generateWithLlm(
  { generate, log }: BuildDeps,
  passages: Passage[],
  rulesText: string,
): Promise<LlmResult> {
  if (!generate) return { questions: [], rejected: NONE_REJECTED };
  try {
    return await generate(passages, rulesText);
  } catch (error) {
    log.warn({ reason: String(error) }, 'LLM unavailable, using fallback questions');
    return { questions: [], rejected: NONE_REJECTED };
  }
}

function topUp(llm: NewQuestion[], fallback: NewQuestion[]): NewQuestion[] {
  const missing = Math.max(0, TARGET_QUESTIONS - llm.length);
  const uncovered = fallback.filter((question) => !llm.some((kept) => coversSameFact(kept, question)));
  return [...llm, ...spreadAcrossSections(uncovered, missing)];
}

/** Same passage, and the fallback answer appears in one of the kept question's correct options. */
function coversSameFact(kept: NewQuestion, fallback: NewQuestion): boolean {
  const passage = fallback.passages[0]!.number;
  if (!kept.passages.some((p) => p.number === passage)) return false;
  const answers = correctTexts(fallback);
  const keptValues = correctTexts(kept).flatMap(extractValues);
  return keptValues.some((value) => answers.includes(value.label));
}

function correctTexts(question: NewQuestion): string[] {
  return question.options.filter((o) => question.correct.includes(o.id)).map((o) => o.text);
}

function describe(bank: Bank, created: boolean, rejected: Rejected): BuildResult {
  const llm = bank.questions.filter((q) => q.source === 'llm').length;
  return {
    created,
    bankId: bank.id,
    version: bank.version,
    questionCount: bank.questions.length,
    target: TARGET_QUESTIONS,
    guaranteedAttempts: guaranteedAttempts(bank.questions.length),
    sources: { llm, fallback: bank.questions.length - llm },
    rejected,
  };
}
