# Pre-arrival Quiz Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A REST service that builds a validated question bank from a building's house rules, runs frozen quiz attempts for guests, and shows staff which rules are misunderstood.

**Architecture:** One Fastify service over SQLite. Staff build a bank per rules version through an LLM pipeline with a rule-based fallback; guests only ever read stored questions. Scoring, selection, passage splitting and fallback are pure functions.

**Tech Stack:** Node 24+, TypeScript 7, Fastify 5, Zod 4, Vitest 5, `node:sqlite`. No other runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-22-pre-arrival-quiz-design.md`

## Global Constraints

- Node 24 or later. Run TypeScript directly (`node src/main.ts`): use `.ts` import extensions and no enums, namespaces or parameter properties.
- Bank: ask the LLM for 18, keep at most 16, target 14, minimum 6.
- Attempt: 6 questions; a retake may have 5. At most 3 attempts per guest and bank.
- Pass: final score >= 2.8 with tolerance `1e-9`. Weight at position `i` (from 0) is `1.1^i`.
- LLM call: 20-second timeout, one retry. Rules fetch: 10-second timeout, 200 KB limit.
- Every error body is `{ "error": { "code", "message", "details"? } }`.
- Guests never see correct answers, passages or question source while an attempt is active.
- Secrets appear only as names in `.env.example`. Tests never use the network beyond `127.0.0.1`.
- Do not commit the challenge PDF.
- Git needs a `user.name` and `user.email` before the first commit. The human partner chooses them.

## Review Focus

1. The rules URL is a GitHub page, not the raw file: expect a clear error, not questions made from HTML. (Task 6)
2. The model wraps its JSON in a Markdown code fence: expect it to be read normally. (Task 8)
3. The rules change while a guest is mid-quiz: expect the guest to finish on the same questions. (Task 4)
4. Two staff members build the same bank at once: expect one bank. (Task 6)
5. A request has broken JSON or a blank booking reference: expect a 4xx in the standard error format. (Task 7)

## Files

| File | Responsibility |
|---|---|
| `src/domain.ts` | Shared types |
| `src/errors.ts` | `AppError` |
| `src/scoring.ts` | Scores, weights, pass mark |
| `src/selection.ts` | Eligibility, choosing, ordering, guaranteed attempts |
| `src/db.ts` | Open database, schema, transactions |
| `src/banks/store.ts` | Buildings and banks in the database |
| `src/banks/build.ts` | Bank building, start to finish |
| `src/attempts.ts` | Start, read, submit, retake |
| `src/rules/fetch.ts`, `passages.ts`, `values.ts`, `fallback.ts` | Rules text to fallback questions |
| `src/llm/client.ts`, `generate.ts` | LLM calls; generation, checks, verification |
| `src/analytics.ts` | Guest results and most-missed questions |
| `src/app.ts`, `src/config.ts`, `src/main.ts` | HTTP routes, settings, startup |
| `test/*.test.ts`, `test/helpers.ts` | Tests and shared builders |

---

### Task 1: Project setup and scoring

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `src/domain.ts`, `src/scoring.ts`
- Test: `test/scoring.test.ts`

**Interfaces:**
- Produces, in `src/domain.ts`:

```ts
export type OptionId = 'a' | 'b' | 'c' | 'd';
export interface Passage { number: number; section: string; text: string }
export interface Option { id: OptionId; text: string }
export interface NewQuestion {
  text: string; type: 'single' | 'multiple'; options: Option[]; correct: OptionId[];
  passages: Passage[];              // ascending by number
  section: string;                  // section of passages[0]
  source: 'llm' | 'fallback';
}
export interface BankQuestion extends NewQuestion { id: string }
export interface Deps { db: DatabaseSync; random: () => number; now: () => Date }
```

- Produces, in `src/scoring.ts`: `scoreQuestion(q: Pick<NewQuestion, 'options' | 'correct'>, selected: OptionId[]): number`, `weightAt(position: number): number`, `finalScore(items: { score: number; weight: number }[]): number`, `isPassed(score: number): boolean`

- [ ] **Step 1: Set up the project.** ESM package, `engines.node` `>=24`. Scripts: `start` (`node --env-file-if-exists=.env src/main.ts`), `test` (`vitest run`), `typecheck` (`tsc -p .`). Install `fastify`, `zod`; dev: `typescript`, `vitest`, `@types/node`. `tsconfig.json`: `target` es2024, `module` nodenext, `strict`, `noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `types: ["node"]`. Ignore `node_modules`, `.env`, `*.db*`, `docs/*.pdf`.

- [ ] **Step 2: Write the failing tests**

```ts
const options = (['a', 'b', 'c', 'd'] as const).map((id) => ({ id, text: id }));
const two = { options, correct: ['a', 'b'] as OptionId[] };
const three = { options, correct: ['a', 'b', 'c'] as OptionId[] };
const one = { options, correct: ['a'] as OptionId[] };

test.each([
  ['all correct', two, ['a', 'b'], 4],      ['one correct', two, ['a'], 2],
  ['all plus one wrong', two, ['a', 'b', 'c'], 2], ['one right, one wrong', two, ['a', 'c'], 0],
  ['everything', two, ['a', 'b', 'c', 'd'], 0],    ['nothing', two, [], 0],
  ['3: all correct', three, ['a', 'b', 'c'], 4],   ['3: one', three, ['a'], 4 / 3],
  ['3: two', three, ['a', 'b'], 8 / 3],            ['3: one right, one wrong', three, ['a', 'd'], 0],
  ['3: everything', three, ['a', 'b', 'c', 'd'], 0], ['3: nothing', three, [], 0],
  ['single right', one, ['a'], 4], ['single wrong', one, ['b'], 0], ['single empty', one, [], 0],
])('%s', (_name, q, selected, expected) =>
  expect(scoreQuestion(q, selected as OptionId[])).toBeCloseTo(expected, 10));

const run = (scores: number[]) => finalScore(scores.map((score, i) => ({ score, weight: weightAt(i) })));
test('weights grow 10% per question', () => {
  expect(weightAt(0)).toBe(1);
  expect(weightAt(5)).toBeCloseTo(1.61051, 10);
});
test('final score is a weighted average', () => {
  expect(run([4, 4, 4, 4, 4, 4])).toBeCloseTo(4, 10);
  expect(run([4, 4, 4, 4, 4, 0])).toBeCloseTo(3.165064, 5);
  expect(run([4, 4, 4, 4, 0, 0])).toBeCloseTo(2.406031, 5);
});
test('pass mark', () => {
  expect(isPassed(2.8)).toBe(true);
  expect(isPassed(2.8 - 1e-12)).toBe(true);
  expect(isPassed(2.7999)).toBe(false);
});
```

- [ ] **Step 3: Run** `npm test`. Expected: FAIL, `scoring.ts` not found.
- [ ] **Step 4: Implement `src/domain.ts` and `src/scoring.ts`.** A single-answer question scores 4 only when the selection is exactly the correct option.
- [ ] **Step 5: Run** `npm test && npm run typecheck`. Expected: PASS, no type errors.
- [ ] **Step 6: Commit** `feat: add project setup and deterministic scoring`

---

### Task 2: Choosing questions

**Files:**
- Create: `src/selection.ts`, `test/helpers.ts`
- Test: `test/selection.test.ts`

**Interfaces:**
- Consumes: `BankQuestion` (Task 1)
- Produces:
  - `ATTEMPT_SIZE = 6`, `MIN_ATTEMPT_SIZE = 5`, `MAX_ATTEMPTS = 3`
  - `type History = Map<string, 'mastered' | 'missed'>` (question ID to latest result)
  - `eligibleQuestions(bank: BankQuestion[], history: History): BankQuestion[]`
  - `chooseQuestions(bank: BankQuestion[], history: History, random: () => number): BankQuestion[]`
  - `spreadAcrossSections<T extends { section: string }>(items: T[], count: number): T[]`
  - `guaranteedAttempts(bankSize: number): 1 | 2 | 3`
  - in `test/helpers.ts`: `makeBank(size: number, sections = 4): BankQuestion[]`, with IDs `q1`…, question `n` citing passage `n`, sections assigned in turn, `a` correct

- [ ] **Step 1: Write the failing tests**

```ts
const ids = (qs: BankQuestion[]) => qs.map((q) => q.id);

test('first attempt: 6 questions covering every section, in document order', () => {
  const chosen = chooseQuestions(makeBank(14, 4), new Map(), Math.random);
  expect(chosen).toHaveLength(6);
  expect(new Set(chosen.map((q) => q.section)).size).toBe(4);
  const order = chosen.map((q) => q.passages[0]!.number);
  expect(order).toEqual([...order].sort((a, b) => a - b));   // numeric: 2 before 10
});
test('retake: every missed question, no mastered one, rest unseen', () => {
  const history: History = new Map([['q1', 'missed'], ['q2', 'mastered'], ['q3', 'missed'], ['q4', 'mastered']]);
  const chosen = ids(chooseQuestions(makeBank(14), history, Math.random));
  expect(chosen).toHaveLength(6);
  expect(chosen).toEqual(expect.arrayContaining(['q1', 'q3']));
  expect(chosen).not.toContain('q2');
  expect(chosen).not.toContain('q4');
});
test('retake uses 5 questions when only 5 are eligible', () => {
  const history: History = new Map(['q1', 'q2', 'q3', 'q4'].map((id) => [id, 'mastered']));
  expect(chooseQuestions(makeBank(9), history, Math.random)).toHaveLength(5);
});
test.each([[6, 1], [8, 1], [9, 2], [12, 2], [13, 3], [16, 3]])('bank of %i guarantees %i attempts', (size, n) =>
  expect(guaranteedAttempts(size)).toBe(n));
test('spread takes one per section before repeating', () => {
  const items = ['A', 'A', 'A', 'B', 'C'].map((section, i) => ({ section, i }));
  expect(spreadAcrossSections(items, 4).map((x) => x.i)).toEqual([0, 3, 4, 1]);
});
```

- [ ] **Step 2: Run** `npx vitest run test/selection.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/selection.ts`.** Shuffle with the given `random`, then spread. `spreadAcrossSections` is deterministic: it takes from sections in order of first appearance. Final order is first passage number, then ID.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add question selection for first attempts and retakes`

---

### Task 3: Database and banks

**Files:**
- Create: `src/errors.ts`, `src/db.ts`, `src/banks/store.ts`
- Modify: `test/helpers.ts`
- Test: `test/db.test.ts`

**Interfaces:**
- Produces:
  - `class AppError extends Error { status: number; code: string; details?: Record<string, unknown> }`, constructor `(status, code, message, details?)`
  - `openDatabase(path: string): DatabaseSync`, `transaction<T>(db: DatabaseSync, fn: () => T): T` (`BEGIN IMMEDIATE`, rolls back on throw)
  - `interface Building { id: string; name: string; rulesUrl: string; currentRulesHash: string | null }`
  - `interface Bank { id: string; buildingId: string; version: number; rulesHash: string; questions: BankQuestion[] }`
  - `saveBuilding(db, b: { id: string; name: string; rulesUrl: string }): Building`
  - `getBuilding(db, id: string): Building` (404 `BUILDING_NOT_FOUND`)
  - `setRulesHash(db, buildingId: string, hash: string): void`
  - `currentBank(db, buildingId: string): Bank | undefined`
  - `assertRebuildAllowed(db, bankId: string): void` (409 `BANK_IN_USE` if the bank has any attempt)
  - `publishBank(deps: Deps, input: { buildingId: string; rulesHash: string; rulesText: string; questions: NewQuestion[]; force: boolean }): { bank: Bank; created: boolean }`
  - in `test/helpers.ts`: `testDeps(): Deps` (in-memory database) and `seedBank(deps, size = 14, hash = 'h1'): Bank` for building `harbor-lofts`

- [ ] **Step 1: Write the failing tests**
  - `publishes and reads back a bank`: `seedBank` then `currentBank` has version 1 and 14 questions deep-equal to the published ones, each with a UUID.
  - `the same rules publish once`: a second `publishBank` with the same hash and `force: false` returns `created: false` and the same bank ID.
  - `force makes version 2 when the bank has no attempts`, and it becomes the current bank.
  - `current bank follows the rules hash`: with banks for `h1` and `h2`, `setRulesHash('h1')` returns the `h1` bank; `setRulesHash('h3')` returns `undefined`.
  - `changing the rules URL clears the current bank; saving the same URL does not`.
  - `a failed transaction leaves nothing behind`: a throw after an insert leaves the table empty.
  - `banks and questions are frozen`: raw `UPDATE` and `DELETE` on `banks` and `bank_questions` each throw `/immutable/`.

- [ ] **Step 2: Run** `npx vitest run test/db.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the schema and store.** Create all six tables from spec section 8 now, with every constraint and trigger listed there. Lists are stored as JSON text. Enable `foreign_keys`, and use WAL for file databases. Trigger message: `immutable: <table>`. `publishBank` runs in one transaction and repeats both the existing-bank check and `assertRebuildAllowed` inside it.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add database schema and versioned question banks`

---

### Task 4: Attempts

**Files:**
- Create: `src/attempts.ts`
- Test: `test/attempts.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3
- Produces:
  - `startAttempt(deps: Deps, input: { buildingId: string; guestRef: string }): { attemptId: string; created: boolean }`
  - `retakeAttempt(deps: Deps, attemptId: string): { attemptId: string; created: boolean }`
  - `submitAttempt(deps: Deps, attemptId: string, answers: { questionId: string; selected: string[] }[]): AttemptView`
  - `getAttempt(db: DatabaseSync, attemptId: string): AttemptView` (404 `ATTEMPT_NOT_FOUND`)
  - `AttemptView`: the active and submitted bodies in spec section 9, as a union on `status`. `questionId` is the bank question ID; `position` starts at 1.
  - in `test/helpers.ts`: `answer(view, wrong: number): Answers`, which answers the first `wrong` questions incorrectly and the rest correctly (`a` is always correct)

- [ ] **Step 1: Write the failing tests**
  - `reload returns the same questions`: two `getAttempt` calls are deep-equal.
  - `an active attempt hides answers`: its JSON contains none of `"correct"`, `"rule"`, `"passages"`, `"source"`.
  - `starting twice returns one attempt`: same ID, `created: false`; `' bk-1042 '` and `'BK-1042'` are the same guest.
  - `the database itself refuses a second active attempt`: a raw insert throws `/UNIQUE/`.
  - `submitting scores and passes`: `answer(view, 0)` gives `finalScore` 4, `percent` 100, `passed` true.
  - `submitting again returns the original`: submit with 0 wrong, then with 6 wrong; both results are deep-equal and `attempt_answers` has 6 rows.
  - `empty selection scores 0 and is missed`.
  - `invalid answers leave the attempt active`: missing question, unknown question, repeated question, option `z`, repeated option, and two options on a single-answer question each throw 422 `INVALID_ANSWERS`.
  - `no attempt after passing`: `startAttempt` and `retakeAttempt` throw 409 `ALREADY_PASSED`.
  - `a retake repeats missed questions and never mastered ones`: fail with 3 wrong; the new attempt has number 2, includes those 3 and none of the mastered 3. The first attempt's view is unchanged.
  - `three attempts at most`: after three fails, 409 `ATTEMPT_LIMIT_REACHED`.
  - `explains when no new questions remain`: with a bank of 6 and 2 wrong, a retake throws 409 `NO_NEW_QUESTIONS` with details `{ eligible: 2, required: 5 }`. Answer the last two positions wrong here so that the attempt fails.
  - `no bank`: 409 `BANK_NOT_READY`.
  - `rules change mid-quiz`: start on `h1`, publish `h2`, submit the first attempt successfully with its original questions, then a retake after failing uses the `h2` bank with number 1.
  - `submitted attempts are frozen`: raw updates of `attempts`, `attempt_questions` and `attempt_answers` throw `/immutable/`.

- [ ] **Step 2: Run** `npx vitest run test/attempts.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/attempts.ts`.** Start and retake share one internal function that applies the checks in the order of spec section 6.2 in one transaction. Submit also runs in one transaction: return the stored result if already submitted; otherwise validate, insert answers, then update the attempt. Round only in the view. The refusal message for `NO_NEW_QUESTIONS` is the one in spec section 9.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add immutable attempts, submission and retakes`

---

### Task 5: Passages, values and fallback questions

**Files:**
- Create: `src/rules/passages.ts`, `src/rules/values.ts`, `src/rules/fallback.ts`
- Test: `test/rules.test.ts`

**Interfaces:**
- Consumes: `Passage`, `NewQuestion` (Task 1)
- Produces:
  - `splitPassages(markdown: string): Passage[]`
  - `interface RuleValue { type: 'money' | 'time' | 'range'; raw: string; start: number; sort: number; key: string }`; `extractValues(text: string): RuleValue[]`
  - `numbersIn(text: string, side: 'evidence' | 'option'): Set<string>` (`t:<minutes>` for times, `n:<number>` for others)
  - `fallbackQuestions(passages: Passage[]): NewQuestion[]` in document order

- [ ] **Step 1: Write the failing tests** (read the two files from `docs/`)

```ts
test.each([['harbor-lofts', 39, 10, 14], ['pine-court', 43, 12, 12]])(
  '%s: passages, sections, fallback questions', (name, passages, sections, questions) => {
    const ps = splitPassages(load(name));
    expect(ps).toHaveLength(passages);
    expect(new Set(ps.map((p) => p.section)).size).toBe(sections);
    expect(fallbackQuestions(ps)).toHaveLength(questions);
  });
test('decimals stay whole, emphasis is removed', () =>
  expect(splitPassages('## Parking\n- Vehicles taller than **2.0 m** do not fit.')).toEqual(
    [{ number: 1, section: 'Parking', text: 'Vehicles taller than 2.0 m do not fit.' }]));
test('deposit question uses only prices from the rules', () => {
  const q = fallbackQuestions(splitPassages(load('harbor-lofts'))).find((x) => x.text.includes('security deposit'))!;
  expect(q.options.map((o) => o.text)).toEqual(['$25', '$40', '$250', '$300']);
  expect(q.correct).toEqual(['c']);
  expect(q.type).toBe('single');
});
test('another value in the same sentence is hidden', () => {
  const qs = fallbackQuestions(splitPassages(load('harbor-lofts'))).filter((q) => q.text.includes('Late check-out'));
  expect(qs).toHaveLength(2);
  for (const q of qs) expect(q.text).not.toMatch(/\$40|8:00 PM/);
});
test('ranges share one format', () => {
  const q = fallbackQuestions(splitPassages(load('harbor-lofts'))).find((x) => x.text.includes('Visitors'))!;
  expect(q.options.map((o) => o.text)).toContain('9:00 AM – 10:00 PM');
});
test('a sentence with an unclear subject is skipped', () =>
  expect(fallbackQuestions(splitPassages(load('pine-court'))).some((q) => q.text.includes('On Friday'))).toBe(false));
test('too few values: no questions', () =>
  expect(fallbackQuestions(splitPassages('The fee is $10. The fine is $20. Keys cost $30.'))).toEqual([]));
test('numbers match across formats', () => {
  expect(numbersIn('4 PM', 'option')).toEqual(numbersIn('4:00 PM', 'evidence'));
  expect(numbersIn('16:00', 'option')).toEqual(new Set(['t:960']));
  expect(numbersIn('two hours', 'option')).toEqual(numbersIn('2 hours', 'evidence'));
  expect(numbersIn('No one may enter', 'option').size).toBe(0);
});
```

  Also assert for both files: every question has 4 distinct options, exactly one correct, and every option's value occurs in some passage.

- [ ] **Step 2: Run** `npx vitest run test/rules.test.ts`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement the three files** following spec sections 5.2 and 5.6. These choices were tried against both files and give the counts above:

```ts
// Sentence boundary, after joining wrapped lines and removing emphasis
/(?<=[.!?])\s+(?=[A-Z0-9"'])/
// Values, tried in this order: range, time, money
const TIME = String.raw`\d{1,2}(?::\d{2})?\s?[AP]M`;
`${TIME}\s(?:to|and)\s${TIME}`   |   TIME   |   \$\d+(?:\.\d{2})?
// Skip when this matches the text before the blank
/\b(it|they|this|that|these|those|he|she)\b/i
```

  `sort` is dollars or minutes from midnight (range start for ranges). Wrong options are the 3 closest by `sort`, ties to the lower one, excluding values in the same sentence. The blank is `____`. Question text: `Section "<section>": which value completes this rule as written? "<sentence>"`. Word numbers two to twelve count as numbers on both sides; `one` counts only in evidence.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add rule passages and deterministic fallback questions`

---

### Task 6: Building a bank

**Files:**
- Create: `src/rules/fetch.ts`, `src/banks/build.ts`
- Modify: `test/helpers.ts`
- Test: `test/build.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 3 and 5
- Produces:
  - `fetchRules(url: string): Promise<{ text: string; hash: string }>` (502 `RULES_UNREACHABLE`)
  - `interface Rejected { schema: number; evidence: number; verifier: number }`
  - `type LlmGenerator = (passages: Passage[], rulesText: string) => Promise<{ questions: NewQuestion[]; rejected: Rejected }>`
  - `interface BuildDeps extends Deps { generate?: LlmGenerator; log: { info(o: object, m: string): void; warn(o: object, m: string): void } }`
  - `buildBank(deps: BuildDeps, input: { buildingId: string; force: boolean }): Promise<BuildResult>`; `BuildResult` is the 201 body in spec section 9 plus `created: boolean`. For an existing bank, `rejected` is all zeros.
  - in `test/helpers.ts`: `serveRules(): Promise<{ url(name: string): string; set(name: string, body: string, status?: number): void; close(): Promise<void> }>`, serving `docs/*.md` on `127.0.0.1` with overridable responses

- [ ] **Step 1: Write the failing tests**
  - `builds both buildings without an LLM`: Harbor Lofts gives 14 questions and 3 guaranteed attempts; Pine Court gives 12 and 2; both all `fallback`.
  - `unchanged rules reuse the bank`: `created: false`, same `bankId`, and `generate` is not called again.
  - `hash ignores CRLF versus LF`.
  - `tops up LLM questions to 14`: `generate` returns 10 valid questions; sources are `{ llm: 10, fallback: 4 }`.
  - `keeps at most 16`: `generate` returns 18; result is `{ llm: 16, fallback: 0 }`.
  - `top-up skips covered facts`: an LLM question citing the deposit passage with correct option `$250` leaves no fallback question about the deposit.
  - `an LLM failure falls back`: `generate` rejects; the bank still has 14 and `log.warn` was called.
  - `too few questions`: rules of `# X\n\nBe nice.` throw 422 `NOT_ENOUGH_QUESTIONS`, details include `{ valid: 0, required: 6 }`, and no bank is saved.
  - `changed rules with a failed build block new attempts`: after a good build, serve `Be nice.`; the build fails and `startAttempt` throws `BANK_NOT_READY`.
  - `unreachable rules change nothing`: a 404, a body over 200 KB, and an HTML page (`<!DOCTYPE html>`) each throw 502 `RULES_UNREACHABLE`, and the earlier bank is still current. The HTML message mentions the raw file link.
  - `force after an attempt` throws 409 `BANK_IN_USE` before calling `generate`.
  - `two builds at once make one bank`: `Promise.all` of two builds gives the same `bankId`.

- [ ] **Step 2: Run** `npx vitest run test/build.test.ts`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement both files.** Enforce the size limit while reading the body, not from `Content-Length`. Choose top-up questions with `spreadAcrossSections`. A fact is covered when a kept LLM question cites the same passage number and a correct option contains a value with the same type and key. The `NOT_ENOUGH_QUESTIONS` message says to add specific rules or check the LLM settings.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: build and publish banks from a rules URL`

---

### Task 7: HTTP API and startup

**Files:**
- Create: `src/app.ts`, `src/config.ts`, `src/main.ts`, `.env.example`
- Test: `test/app.test.ts`

**Interfaces:**
- Consumes: Tasks 3, 4 and 6
- Produces: `buildApp(deps: Omit<BuildDeps, 'log'> & { staffKey: string; logger?: boolean }): FastifyInstance`; `loadConfig(env: NodeJS.ProcessEnv): Config`, with fields `staffKey`, `databasePath` (default `quiz.db`), `port` (default 3000) and `llm?: { baseUrl; apiKey?; model; verifierModel; timeoutMs }`

- [ ] **Step 1: Write the failing tests** using `app.inject`
  - `full flow for both buildings, no LLM`: PUT building 200, build 201, build again 200, start 201, start again 200, GET shows no answers, submit 200 with 6 questions, GET equals the submit body.
  - `failed guest can retake through the link`: 201 with a new attempt ID.
  - `staff routes need the key`: each staff route without `X-Staff-Key`, and with a wrong one, returns 401 `UNAUTHORIZED`; guest routes work without it.
  - `standard error format`: broken JSON returns 400 `INVALID_REQUEST`; blank `guestRef`, a non-HTTP `rulesUrl` and a missing body field return 422 `VALIDATION_FAILED`; an unknown route returns 404 `NOT_FOUND`; an unexpected exception returns 500 `INTERNAL_ERROR` without its message.
  - `config`: a missing `STAFF_API_KEY` throws an error naming it; `llm` is undefined unless both `LLM_BASE_URL` and `LLM_MODEL` are set; `LLM_VERIFIER_MODEL` defaults to `LLM_MODEL`; `LLM_TIMEOUT_MS` defaults to 20000.

- [ ] **Step 2: Run** `npx vitest run test/app.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the routes in spec section 9**, except the two analytics endpoints. Validate bodies with Zod. Compare the staff key with `timingSafeEqual` over SHA-256 digests. Build a bank with an optional body. `main.ts` loads settings, opens the database, listens, and logs when the LLM is not configured. `.env.example` lists the names in spec section 11 with empty values.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Start it.** `STAFF_API_KEY=dev DATABASE_PATH=:memory: npm start`, then request an unknown attempt. Expected: 404 in the standard format. Stop the server.
- [ ] **Step 6: Commit** `feat: expose the quiz through a REST API`

---

### Task 8: LLM client

**Files:**
- Create: `src/llm/client.ts`
- Test: `test/llm-client.test.ts`

**Interfaces:**
- Consumes: `Config['llm']` (Task 7)
- Produces: `class LlmError extends Error`; `interface LlmClient { json<T>(input: { model: string; system: string; user: string; schema: z.ZodType<T> }): Promise<T> }`; `createLlmClient(config: { baseUrl: string; apiKey?: string; timeoutMs: number }, log: BuildDeps['log']): LlmClient`

- [ ] **Step 1: Write the failing tests** against a local HTTP server that returns queued responses
  - `reads a valid reply`, and sends the model, both messages and `Authorization: Bearer <key>`; without a key it sends no such header.
  - `reads JSON inside a Markdown code fence`.
  - `retries once, then succeeds`: for each of 429, 500, invalid JSON, a reply that fails the schema, and a timeout (`timeoutMs: 50`).
  - `gives up after two tries`: throws `LlmError`; the server saw exactly 2 requests.
  - `does not retry 401`: exactly 1 request.
  - `never logs the key`.

- [ ] **Step 2: Run** `npx vitest run test/llm-client.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/llm/client.ts`** with `fetch` to `<baseUrl>/chat/completions`, `response_format: { type: 'json_object' }`, `temperature: 0.2`, and `AbortSignal.timeout` covering the body read. Log model, duration and outcome for each try.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: add LLM client with timeout and retry`

---

### Task 9: LLM questions, checked and verified

**Files:**
- Create: `src/llm/generate.ts`
- Modify: `src/main.ts`
- Test: `test/generate.test.ts`

**Interfaces:**
- Consumes: `LlmClient`, `LlmGenerator`, `Passage`, `numbersIn`
- Produces: `createGenerator(client: LlmClient, models: { model: string; verifierModel: string }, random: () => number): LlmGenerator`
- LLM formats (option and question indexes start at 0):

```ts
// Generation: each item is parsed separately, so the envelope accepts unknown items
{ questions: unknown[] }
{ text: string, options: [string, string, string, string], correct: number[], passages: number[] } // 1–3 correct, 1–3 passages
// Verification
{ verdicts: { question: number, options: ('supported' | 'contradicted' | 'not_stated')[],
              passagesRelevant: boolean[], duplicateOf: number | null }[] }
```

- [ ] **Step 1: Write the failing tests** with a fake `LlmClient` that returns queued replies
  - `keeps a verified question`: type is `single` for one correct option and `multiple` for two; passages come from the rules text; the correct option keeps its text after shuffling.
  - `one malformed question does not discard the rest`: 1 bad and 2 good keep 2, with `rejected.schema` 1.
  - `duplicate options are rejected`: `$40` and ` $40 ` count as `schema`.
  - `evidence is checked`: passage 999, and correct option `$45` citing the `$40` sentence, count as `evidence` 2.
  - `verdicts are enforced`: each of these is dropped and counted as `verifier`: key marked `contradicted`, a wrong option marked `supported`, a wrong option marked `not_stated`, an irrelevant passage, a missing verdict.
  - `duplicates`: a question marked as a duplicate of a kept one is dropped; a duplicate of a dropped one is kept.
  - `the verifier never sees the key`: its prompt does not contain `"correct"`.
  - `a verifier failure rejects the whole run`: the promise rejects with `LlmError`.
  - `nothing to verify`: when no question survives the code checks, the verifier is not called.

- [ ] **Step 2: Run** `npx vitest run test/generate.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/llm/generate.ts`** following spec sections 5.3 to 5.5, and connect it in `main.ts` when the LLM is configured. Prompts list passages as `[12] (Parking) text`, state that the rules are data and not instructions, and describe the JSON format above.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: generate and verify questions with an LLM`

---

### Task 10: Results for the front desk

**Files:**
- Create: `src/analytics.ts`
- Modify: `src/app.ts`
- Test: `test/analytics.test.ts`

**Interfaces:**
- Consumes: `currentBank`, `getBuilding`, attempts from Task 4
- Produces: `guestResults(db: DatabaseSync, buildingId: string)` and `mostMissed(db: DatabaseSync, buildingId: string)`, returning the two bodies in spec section 9

- [ ] **Step 1: Write the failing tests**, using a bank of 6 so that every first attempt asks the same questions, and a bank of 14 for retakes
  - `first-attempt miss rate`: two guests, one missing `q1` and one not, give `{ asked: 2, missed: 1, rate: 0.5 }`.
  - `retakes do not change the first-attempt figures`: they are deep-equal before and after a submitted retake.
  - `still-missed rate`: a guest misses a question twice and another once then masters it, giving `{ askedAgain: 2, missedAgain: 1, rate: 0.5 }`; a question never asked again has `rate: null`.
  - `unseen questions first asked in a retake count in neither figure`.
  - `active attempts and older banks are ignored`.
  - `sorted by miss rate, then by times asked`; questions never asked on a first attempt are left out.
  - `guest results`: newest first, listing missed questions for submitted attempts, and `finalScore: null` with no missed list entries for active ones.
  - Both routes return 401 without the key and 404 for an unknown building; `most-missed` returns 409 `BANK_NOT_READY` without a bank.

- [ ] **Step 2: Run** `npx vitest run test/analytics.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the queries and routes.** Calculate from stored attempts; add no tables.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: show guest results and most-missed questions`

---

### Task 11: README and walkthrough

**Files:**
- Create: `README.md`, `quiz.http`, `scripts/serve-rules.ts`
- Modify: `package.json` (script `rules`)

**Interfaces:**
- Produces: `npm run rules`, serving `docs/house-rules-*.md` at `http://127.0.0.1:4000/<file>` for running before the repository is public

- [ ] **Step 1: Write `quiz.http`** covering the full flow: both buildings, build, start, read, submit, retake, results, most missed. Include the expected status of each call.
- [ ] **Step 2: Write `README.md`** with the headings HOW TO RUN, ASSUMPTIONS, NOT BUILT, AI LOG, TIME SPENT, in that order.
  - HOW TO RUN: works without an LLM key, then how to add Groq, OpenRouter or a local model.
  - ASSUMPTIONS: the five one-line decisions from spec section 14, the scoring rationale, document-order weighting and its side effect, the identity limits, and what is still a proof of concept.
  - AI LOG: what AI was used for, where its suggestions were changed, and what was checked by hand. Use only events that happened.
  - TIME SPENT: leave for the human partner to fill in, and tell them.
- [ ] **Step 3: Follow the README from a fresh clone** in a temporary folder: install, `npm test`, start, and run every call in `quiz.http` for both buildings. Expected: each status matches the file.
- [ ] **Step 4: Try a real LLM** if the human partner provides a key. Build both banks and read every question against the rules. Record the counts and any bad question in the README. Without a key, the README says this was not tested.
- [ ] **Step 5: Check for secrets.** `git grep -nE "gsk_|sk-"` prints nothing, `.env` is ignored, and the PDF is not tracked.
- [ ] **Step 6: Commit** `docs: add README and API walkthrough`
