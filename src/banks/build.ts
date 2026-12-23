import { correctText, type Deps, type NewQuestion, type Passage } from '../domain.ts';
import { AppError } from '../errors.ts';
import { combineFacts, fallbackQuestions } from '../rules/fallback.ts';
import { fetchRules } from '../rules/fetch.ts';
import { splitPassages } from '../rules/passages.ts';
import { numbersIn } from '../rules/values.ts';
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
const MAX_COMBINED = 3;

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
  const { rulesUrl } = getBuilding(db, buildingId);
  const rules = await fetchRules(rulesUrl);
  if (getBuilding(db, buildingId).rulesUrl !== rulesUrl) {
    throw new AppError(
      409,
      'RULES_URL_CHANGED',
      'The rules URL changed while the bank was being built. Build it again.',
    );
  }
  setRulesHash(db, buildingId, rules.hash);

  const existing = latestBank(db, buildingId, rules.hash);
  if (existing && !force) return describe(existing, false, NONE_REJECTED);
  if (existing) assertRebuildAllowed(db, existing.id);

  const passages = splitPassages(rules.text);
  const { questions: llm, rejected } = await generateWithLlm(deps, passages, rules.text);
  const fallback = fallbackQuestions(passages);
  const questions =
    llm.length > 0
      ? topUp(spreadAcrossSections(llm, MAX_QUESTIONS), fallback)
      : fallbackOnly(fallback, deps.random);
  if (questions.length < MIN_QUESTIONS) {
    log.warn({ buildingId, valid: questions.length, rejected }, 'not enough questions');
    throw new AppError(
      422,
      'NOT_ENOUGH_QUESTIONS',
      `Only ${questions.length} valid questions could be made; ${MIN_QUESTIONS} are needed. ` +
        'Add specific rules, such as times (4:00 PM) and prices ($40), or check the LLM settings.',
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

/** Adds multiple-answer questions as long as they don't cost the guest a guaranteed attempt. */
function fallbackOnly(facts: NewQuestion[], random: () => number): NewQuestion[] {
  const chosen = spreadAcrossSections(facts, TARGET_QUESTIONS);
  const size = chosen.length;
  let pairs = 0;
  while (
    pairs < MAX_COMBINED &&
    size - pairs > MIN_QUESTIONS &&
    guaranteedAttempts(size - pairs - 1) === guaranteedAttempts(size)
  ) {
    pairs++;
  }
  return combineFacts(chosen, pairs, random);
}

function topUp(llm: NewQuestion[], fallback: NewQuestion[]): NewQuestion[] {
  const missing = Math.max(0, TARGET_QUESTIONS - llm.length);
  const uncovered = fallback.filter((question) => !llm.some((kept) => coversSameFact(kept, question)));
  return [...llm, ...spreadAcrossSections(uncovered, missing)];
}

/** Same passage, and the kept question's correct options contain the fallback answer's values. */
function coversSameFact(kept: NewQuestion, fallback: NewQuestion): boolean {
  const passage = fallback.passages[0]!.number;
  if (!kept.passages.some((p) => p.number === passage)) return false;
  const covered = numbersIn(correctText(kept), 'option');
  return numbersIn(correctText(fallback), 'option').isSubsetOf(covered);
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
