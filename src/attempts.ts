import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { type Bank, currentBank } from './banks/store.ts';
import { transaction } from './db.ts';
import type { Deps, NewQuestion, Option, OptionId, Passage } from './domain.ts';
import { AppError } from './errors.ts';
import { finalScore, isPassed, MAX_SCORE, scoreQuestion, weightAt } from './scoring.ts';
import {
  chooseQuestions,
  eligibleQuestions,
  type History,
  MAX_ATTEMPTS,
  MIN_ATTEMPT_SIZE,
} from './selection.ts';

export interface Answer {
  questionId: string;
  selected: string[];
}

interface AttemptHeader {
  attemptId: string;
  building: string;
  number: number;
}

interface QuestionView {
  questionId: string;
  position: number;
  weight: number;
  type: NewQuestion['type'];
  text: string;
  options: Option[];
}

/** What a guest sees before submitting: no answers, evidence or source. */
export interface ActiveAttempt extends AttemptHeader {
  status: 'active';
  questions: QuestionView[];
}

export interface SubmittedAttempt extends AttemptHeader {
  status: 'submitted';
  finalScore: number;
  maxScore: number;
  percent: number;
  passed: boolean;
  questions: (QuestionView & {
    score: number;
    missed: boolean;
    selected: OptionId[];
    correct: OptionId[];
    /** The house rules behind the answer. */
    rule: string[];
  })[];
}

export type AttemptView = ActiveAttempt | SubmittedAttempt;

interface AttemptRow {
  id: string;
  bankId: string;
  buildingId: string;
  building: string;
  guestRef: string;
  number: number;
  status: AttemptView['status'];
  finalScore: number | null;
  passed: number | null;
}

interface FrozenQuestion extends QuestionView {
  correct: OptionId[];
  passages: Passage[];
}

export function startAttempt(
  deps: Deps,
  input: { buildingId: string; guestRef: string },
): { attemptId: string; created: boolean } {
  return transaction(deps.db, () =>
    openAttempt(deps, input.buildingId, input.guestRef.trim().toUpperCase()),
  );
}

export function retakeAttempt(
  deps: Deps,
  attemptId: string,
): { attemptId: string; created: boolean } {
  return transaction(deps.db, () => {
    const attempt = readAttempt(deps.db, attemptId);
    if (attempt.status === 'active') return { attemptId, created: false };
    if (attempt.passed) throw alreadyPassed();
    return openAttempt(deps, attempt.buildingId, attempt.guestRef);
  });
}

export function submitAttempt(deps: Deps, attemptId: string, answers: Answer[]): AttemptView {
  const { db } = deps;
  return transaction(db, () => {
    if (readAttempt(db, attemptId).status === 'submitted') return getAttempt(db, attemptId);

    const questions = readQuestions(db, attemptId);
    const selections = validateAnswers(questions, answers);
    const scored = questions.map((question, i) => ({
      position: question.position,
      weight: question.weight,
      selected: selections[i]!,
      score: scoreQuestion(question, selections[i]!),
    }));

    const insert = db.prepare(
      `INSERT INTO attempt_answers (attempt_id, position, selected, score, missed)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const { position, selected, score } of scored) {
      insert.run(attemptId, position, JSON.stringify(selected), score, Number(score < MAX_SCORE));
    }
    const total = finalScore(scored);
    db.prepare(
      `UPDATE attempts SET status = 'submitted', final_score = ?, passed = ?, submitted_at = ?
       WHERE id = ?`,
    ).run(total, Number(isPassed(total)), deps.now().toISOString(), attemptId);
    return getAttempt(db, attemptId);
  });
}

export function getAttempt(db: DatabaseSync, attemptId: string): AttemptView {
  const attempt = readAttempt(db, attemptId);
  const header = { attemptId, building: attempt.building, number: attempt.number };
  const questions = readQuestions(db, attemptId);
  if (attempt.status === 'active') {
    return {
      ...header,
      status: 'active',
      questions: questions.map(({ correct: _correct, passages: _passages, ...q }) => ({
        ...q,
        weight: round(q.weight, 4),
      })),
    };
  }
  const answers = db
    .prepare('SELECT * FROM attempt_answers WHERE attempt_id = ? ORDER BY position')
    .all(attemptId);
  const total = attempt.finalScore!;
  return {
    ...header,
    status: 'submitted',
    finalScore: round(total),
    maxScore: MAX_SCORE,
    percent: Math.round((total / MAX_SCORE) * 100),
    passed: attempt.passed === 1,
    questions: questions.map(({ passages, ...q }, i) => ({
      ...q,
      weight: round(q.weight, 4),
      score: round(answers[i]!.score as number),
      missed: answers[i]!.missed === 1,
      selected: JSON.parse(answers[i]!.selected as string),
      rule: passages.map((p) => p.text),
    })),
  };
}

/** Returns the guest's active attempt or creates the next one. Runs inside a transaction. */
function openAttempt(
  deps: Deps,
  buildingId: string,
  guestRef: string,
): { attemptId: string; created: boolean } {
  const { db } = deps;
  const bank = currentBank(db, buildingId);
  if (!bank) {
    throw new AppError(
      409,
      'BANK_NOT_READY',
      'This building has no question bank for its current rules. Build one first.',
    );
  }
  const previous = db
    .prepare('SELECT id, status, passed FROM attempts WHERE bank_id = ? AND guest_ref = ?')
    .all(bank.id, guestRef);
  const active = previous.find((attempt) => attempt.status === 'active');
  if (active) return { attemptId: active.id as string, created: false };
  if (previous.some((attempt) => attempt.passed === 1)) throw alreadyPassed();
  if (previous.length >= MAX_ATTEMPTS) {
    throw new AppError(
      409,
      'ATTEMPT_LIMIT_REACHED',
      `This guest has used all ${MAX_ATTEMPTS} attempts. Review the missed rules with the guest.`,
    );
  }

  const history = readHistory(db, bank, guestRef);
  const eligible = eligibleQuestions(bank.questions, history).length;
  if (eligible < MIN_ATTEMPT_SIZE) {
    throw new AppError(
      409,
      'NO_NEW_QUESTIONS',
      `A retake needs ${MIN_ATTEMPT_SIZE} questions this guest hasn't mastered; ${eligible} remain. ` +
        'Review the missed rules with the guest.',
      { eligible, required: MIN_ATTEMPT_SIZE },
    );
  }

  const attemptId = randomUUID();
  db.prepare(
    `INSERT INTO attempts (id, bank_id, guest_ref, number, status, created_at)
     VALUES (?, ?, ?, ?, 'active', ?)`,
  ).run(attemptId, bank.id, guestRef, previous.length + 1, deps.now().toISOString());
  const insert = db.prepare(
    `INSERT INTO attempt_questions
       (attempt_id, position, weight, bank_question_id, text, type, options, correct, passages, section)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  chooseQuestions(bank.questions, history, deps.random).forEach((q, i) => {
    insert.run(
      attemptId,
      i + 1,
      weightAt(i),
      q.id,
      q.text,
      q.type,
      JSON.stringify(q.options),
      JSON.stringify(q.correct),
      JSON.stringify(q.passages),
      q.section,
    );
  });
  return { attemptId, created: true };
}

function readHistory(db: DatabaseSync, bank: Bank, guestRef: string): History {
  const rows = db
    .prepare(
      `SELECT q.bank_question_id AS id, a.missed
       FROM attempts t
       JOIN attempt_questions q ON q.attempt_id = t.id
       JOIN attempt_answers a ON a.attempt_id = q.attempt_id AND a.position = q.position
       WHERE t.bank_id = ? AND t.guest_ref = ?
       ORDER BY t.number`,
    )
    .all(bank.id, guestRef);
  // Later attempts overwrite earlier ones, leaving the latest result.
  return new Map(rows.map((row) => [row.id as string, row.missed === 1 ? 'missed' : 'mastered']));
}

function readAttempt(db: DatabaseSync, attemptId: string): AttemptRow {
  const row = db
    .prepare(
      `SELECT t.id, t.bank_id AS bankId, b.id AS buildingId, b.name AS building,
              t.guest_ref AS guestRef, t.number, t.status, t.final_score AS finalScore, t.passed
       FROM attempts t
       JOIN banks k ON k.id = t.bank_id
       JOIN buildings b ON b.id = k.building_id
       WHERE t.id = ?`,
    )
    .get(attemptId);
  if (!row) throw new AppError(404, 'ATTEMPT_NOT_FOUND', 'This attempt does not exist.');
  return row as unknown as AttemptRow;
}

function readQuestions(db: DatabaseSync, attemptId: string): FrozenQuestion[] {
  return db
    .prepare('SELECT * FROM attempt_questions WHERE attempt_id = ? ORDER BY position')
    .all(attemptId)
    .map((row) => ({
      questionId: row.bank_question_id as string,
      position: row.position as number,
      weight: row.weight as number,
      type: row.type as NewQuestion['type'],
      text: row.text as string,
      options: JSON.parse(row.options as string),
      correct: JSON.parse(row.correct as string),
      passages: JSON.parse(row.passages as string),
    }));
}

/** Returns the selected options in question order. */
function validateAnswers(questions: FrozenQuestion[], answers: Answer[]): OptionId[][] {
  const byQuestion = new Map(answers.map((a) => [a.questionId, a.selected]));
  if (answers.length !== questions.length || byQuestion.size !== questions.length) {
    throw invalidAnswers(`Answer each of the ${questions.length} questions exactly once.`);
  }
  return questions.map((question) => {
    const selected = byQuestion.get(question.questionId);
    if (!selected) {
      throw invalidAnswers(`Question ${question.position} has no answer. Send [] for "don't know".`);
    }
    const optionIds: string[] = question.options.map((option) => option.id);
    if (new Set(selected).size !== selected.length || selected.some((id) => !optionIds.includes(id))) {
      throw invalidAnswers(`Question ${question.position} has an unknown or repeated option.`);
    }
    if (question.type === 'single' && selected.length > 1) {
      throw invalidAnswers(`Question ${question.position} accepts only one option.`);
    }
    return selected as OptionId[];
  });
}

function invalidAnswers(message: string): AppError {
  return new AppError(422, 'INVALID_ANSWERS', message);
}

function alreadyPassed(): AppError {
  return new AppError(409, 'ALREADY_PASSED', 'This guest has already passed the quiz.');
}

function round(value: number, decimals = 2): number {
  return Number(value.toFixed(decimals));
}
