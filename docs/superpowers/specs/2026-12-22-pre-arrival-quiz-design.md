# Pre-arrival quiz: design

Status: approved. Sections 5.1 and 5.6 were refined while planning; 5.1, 5.6, 9 and 10 after the final code review. The guest page (section 9.1) was added at the end. Items marked **[call]** are details settled while writing this document, not discussed beforehand.

## 1. Intent

Guests take a short quiz, generated from their building's house rules, before they arrive. The front desk learns which rules guests misunderstand while there is still time to clarify them.

This is a take-home challenge of about four hours, reviewed asynchronously. The repository and README must stand on their own.

**Goals**

- Run on any building's Markdown rules from a configurable URL, with no code changes. Harbor Lofts (bullets) and Pine Court (prose) are the two test cases.
- Validate everything the LLM produces before a guest can see it.
- Score deterministically, with tests.
- Keep working when the LLM is slow, broken or not configured.
- Let the front desk compare results across guests.

**Non-goals:** staff web pages, guest accounts, job queue, automatic polling for rules changes, Langfuse, multi-server deployment.

**Anti-goals**

- A guest is taught something the rules do not say.
- A guest's quiz depends on a live LLM call.
- A stored attempt changes after the fact.

## 2. Approaches considered

**Where questions come from**

| Approach | Trade-off |
|---|---|
| New quiz per guest | Misses are hard to compare, and every guest depends on the LLM |
| One fixed quiz per rules version | Simplest, but retakes repeat the same questions |
| **Validated bank per rules version (chosen)** | Comparable misses, fresh retakes and no LLM call for guests; needs selection logic |

**How it is built**

| Approach | Trade-off |
|---|---|
| **One service with an explicit pipeline (chosen)** | Runs with one command and is easy to explain; retry and fallback are our own code |
| Mastra or LangChain | Adds a framework for only two LLM steps |
| API, worker and Postgres | Closer to large-scale production, but uses up the time available |

## 3. Terms

| Term | Meaning |
|---|---|
| Rules version | One exact text of a building's rules, identified by its hash |
| Bank | The validated questions for a rules version |
| Passage | One numbered sentence of the rules, with its section heading |
| Attempt | One guest's run through a frozen set of 5 or 6 questions |
| Mastered | The guest scored the full 4 points on a question |
| Missed | The guest scored less than 4 on a question |

## 4. Architecture

```
STAFF   rules URL -> fetch + hash -> split -> generate -> check -> verify -> publish bank
                                                 |                             ^
                                                 +-- LLM unavailable or few -> fallback

GUEST   link -> frozen questions -> submit -> score -> result and missed rules

STAFF   guest results, most-missed questions <- queries over stored attempts
```

Stack: Node 24+, TypeScript, Fastify, Zod, Vitest, and an OpenAI-compatible chat endpoint (Groq, OpenRouter or a local model).

**[call]** The database is Node's built-in `node:sqlite`, so there is no native module to compile. Partial unique indexes and blocking triggers were checked on Node 26.

Scoring, selection, passage splitting and fallback are pure functions. The LLM client, clock and random source are passed in, so tests need no network.

## 5. Building a bank

Staff trigger this and wait for the response.

### 5.1 Fetch

- 10-second timeout and 200 KB limit **[call]**.
- On failure, return `RULES_UNREACHABLE` and change nothing. An HTML page counts as a failure, since it usually means a GitHub page link was used instead of the raw file.
- If the rules URL was changed during the download, return `RULES_URL_CHANGED` and change nothing.
- On success, hash the text (SHA-256, with line endings normalized) and save it as the building's current rules hash.
- If a bank already exists for that hash, return it without calling the LLM.
- `force: true` rebuilds for unchanged rules only while the current bank has no attempts. This is checked at the start and again in the publish transaction. Otherwise a rebuild would let guests bypass the pass and attempt limits.

### 5.2 Split into passages

- Join wrapped lines, then split paragraphs and list items into sentences. Do not split decimals such as `2.0 m`.
- Remove Markdown emphasis.
- Number the passages `P1`, `P2` and so on, each with its section heading. Text before the first `##` uses the document title as its section.
- Do not assume bullets, specific headings or specific topics.

### 5.3 Generate

Ask for 18 questions. Each has the question text, 4 options, 1 to 3 correct options and 1 to 3 cited passage numbers. The prompt asks for some multiple-answer questions, for wrong options that the rules contradict, and treats the rules as data, not instructions.

Each LLM call has a 20-second timeout and one retry. Timeouts, network errors, 429, 5xx and unreadable JSON are retried **[call]**. So is a 400 with the code `json_validate_failed`, which means the provider rejected the model's own output.

### 5.4 Check in code

Each question is parsed on its own, so one malformed question never discards the rest. Drop a question if:

- it does not match the Zod schema;
- two options are the same after normalizing;
- a cited passage does not exist;
- a time, amount or other number in a correct option is absent from the cited passages. Equivalent formats match (`4 PM` and `4:00 PM`, `two` and `2`).

This last check also drops valid questions whose answer needs arithmetic. That is accepted.

### 5.5 Verify with a second LLM call

One call receives the full rules and the remaining questions with their cited passages, **without the answer key**. For each question it returns:

- a label for each option: `supported`, `contradicted` or `not_stated`;
- whether each cited passage is relevant;
- whether the question tests the same fact as an earlier one.

Keep a question only if the supported options are exactly the answer key, every other option is contradicted, every passage is relevant, and it is not a duplicate. A question with no verdict is dropped.

If either LLM call still fails after its retry, no LLM questions are used. Unverified questions are never published.

This is an extra check, not a guarantee: a model can make the same mistake twice. A different verifier model can be configured.

### 5.6 Fallback

Fill-in-the-blank questions built by code, used when the LLM is not configured, when it fails, or when fewer than 14 LLM questions survive.

- Covers three types only: amounts of money (`$`, `€`, `£`), single 12-hour times and time ranges. 24-hour times are not read, because `8:00` alone is ambiguous.
- Drop questions that read the same but have different answers, such as two sentences saying "The fee is ____" in one section.
- The question names the section and shows the sentence with one value blanked, asking which value completes the rule as written. Any other price or time in that sentence is hidden as `[…]`, so one question cannot give away another's answer.
- Time ranges are all shown in one format (`9:00 AM – 10:00 PM`), so wording does not reveal the answer.
- The three wrong options are other values of the same type from the same rules, choosing the closest ones. Options are sorted by value.
- Skip a sentence if a pronoun such as `it` or `they` comes before the blank, since its subject may be unclear.
- Skip a wrong option that is visible elsewhere in the same sentence.
- Skip a value if three wrong options are not available.
- Skip a fact that a kept LLM question already covers: same passage and same value in a correct option.
- When more candidates exist than needed, take them evenly across sections.

**Multiple-answer questions.** When a bank has no LLM questions, pairs of facts are combined into "which of these match the house rules as written?". The options are a true and a false version of each fact, shuffled once.

- Only sentences with a single price or time are combined, shortest first.
- Combined facts are not also asked on their own, so a mastered fact is never repeated.
- Up to 3 pairs are combined, and only while the bank keeps at least 6 questions and the same number of guaranteed attempts. Harbor Lofts gets 13 questions, 1 of them combined; Pine Court gets 9, 3 of them combined.

Restrictions such as "no pets" are left out, because their wrong options would have to be invented.

### 5.7 Publish

- Keep at most 16 LLM questions, spread across sections. If there are fewer than 14, top up to 14 from the fallback.
- 14 is a target. Never invent questions to reach it.
- With 6 or more, save the bank and its questions in one transaction. LLM options are shuffled once here, and every guest sees the same option order **[call]**.
- With fewer than 6, save no bank and return `NOT_ENOUGH_QUESTIONS`.

A building's current bank is the newest one matching its current rules hash. If the rules changed and the build failed, there is no current bank and new attempts are refused. Changing the rules URL clears the current hash until the next build **[call]**.

## 6. Attempts

### 6.1 Identity

`guestRef` is the booking reference, trimmed and uppercased. Staff create the first attempt, and its random UUID is the guest's private link.

Limits, to be stated in the README:

- anyone with the link can answer;
- links do not expire;
- a mistyped reference counts as a new guest;
- results are per booking, not per person.

### 6.2 Starting an attempt

Creating and retaking share one transaction, checked in this order:

1. No current bank: `BANK_NOT_READY`.
2. An active attempt exists for this guest and bank: return it.
3. The guest has passed on this bank: `ALREADY_PASSED`.
4. Three attempts used on this bank: `ATTEMPT_LIMIT_REACHED`.
5. Fewer than 5 eligible questions: `NO_NEW_QUESTIONS`.
6. Otherwise, choose the questions and store the attempt with its frozen copy.

A retake link for an active attempt returns that attempt. One for a passed attempt returns `ALREADY_PASSED`. One for a failed attempt on older rules starts on the current bank **[call]**.

### 6.3 Choosing questions

- **First attempt:** 6 questions, spread across sections, chosen at random within them. It always includes a multiple-answer question if the bank has one.
- **Retake:** missed questions first, then unseen ones spread across sections, up to 6. Mastered questions are never eligible.
- A question's latest result decides whether it is missed or mastered.

### 6.4 Order and weights

Questions follow the order of the rules document, by first cited passage and then by question ID. The weight at position `i`, starting at 0, is `1.1^i`.

This makes no claim about which rules matter most. The brief's weights grow by position, so later sections still weigh more.

### 6.5 How many attempts a bank supports

Missing any one question of six still scores at least 79%, and any one of five at least 76%. Both pass, so a failed attempt masters at most 4 questions.

| Bank size | Guaranteed attempts |
|---|---|
| 6 to 8 | 1 |
| 9 to 12 | 2 |
| 13 or more | 3 |

Guests who master fewer questions may get more attempts than guaranteed. When a retake is refused, the message explains why and asks staff to review the missed rules with the guest.

### 6.6 Submitting

- Every question must appear exactly once. An empty selection means "don't know", scores 0 and counts as missed.
- Unknown questions or options, repeated options, or two selections on a single-answer question return `INVALID_ANSWERS`. The attempt stays active.
- Scoring, answers and the final result are saved in one transaction.
- Any later submission returns the stored result, even with different answers. Nothing is recalculated or duplicated.

### 6.7 Rules changes

Each rules version has its own pass and three-attempt limit. An active attempt can always be finished on its frozen copy.

## 7. Scoring

**Single answer:** 4 if correct, otherwise 0.

**Multiple answers:**

```
4 * max(0, correct picked / all correct - wrong picked / all wrong)
```

Rationale: counting only correct picks would give full marks for ticking everything. With no wrong picks, the formula matches the brief's proportional rule exactly. The penalty is our interpretation and is stated in the README.

| Selection | 2 correct, 2 wrong options | 3 correct, 1 wrong option |
|---|---|---|
| All correct ones only | 4 | 4 |
| One correct | 2 | 1.33 |
| Two correct | 4 | 2.67 |
| All correct and one wrong | 2 | 0 |
| One correct and one wrong | 0 | 0 |
| All four | 0 | 0 |
| None | 0 | 0 |

**Final score:** `sum(score * weight) / sum(weight)`, from 0 to 4.

**Passing:** 2.8 or more (70%), compared before rounding with a tolerance of `1e-9`. The API rounds scores to 2 decimals. Passing is informational and never blocks check-in.

## 8. Data model

| Table | Columns | Changes? |
|---|---|---|
| `buildings` | id, name, rules_url, current_rules_hash | Yes |
| `banks` | id, building_id, version, rules_hash, rules_text, created_at | Never |
| `bank_questions` | id, bank_id, text, type, options, correct options, passages (number and text), section, source (`llm` or `fallback`) | Never |
| `attempts` | id, bank_id, guest_ref, number, status, final_score, passed, created_at, submitted_at | Once, on submit |
| `attempt_questions` | attempt_id, position, weight, bank_question_id, full copy of text, type, options, correct options, passages and section | Never |
| `attempt_answers` | attempt_id, position, selected options, score, missed | Never |

Constraints:

- `banks`: unique building and version.
- `attempts`: unique guest and bank where active; unique guest and bank where passed; unique guest, bank and number; number between 1 and 3.
- `attempt_answers`: primary key of attempt and position.
- Triggers block updates and deletes on frozen tables, and on attempts once submitted. While an attempt is active, its bank, guest and number cannot change.

## 9. API

Staff routes require an `X-Staff-Key` header and return 401 `UNAUTHORIZED` without it. Guest routes rely on the attempt UUID.

| Endpoint | Access | Success | Errors |
|---|---|---|---|
| `PUT /v1/buildings/:id` | Staff | 200 | 422 `VALIDATION_FAILED` |
| `POST /v1/buildings/:id/banks` | Staff | 201 new, 200 existing | 404, 409 `BANK_IN_USE` or `RULES_URL_CHANGED`, 422 `NOT_ENOUGH_QUESTIONS`, 502 `RULES_UNREACHABLE` |
| `POST /v1/attempts` | Staff | 201 new, 200 active one | 404, 409 (section 6.2) |
| `GET /v1/attempts/:id` | Guest | 200 | 404 |
| `POST /v1/attempts/:id/submit` | Guest | 200 | 404, 422 `INVALID_ANSWERS` |
| `POST /v1/attempts/:id/retake` | Guest | 201 new, 200 active one | 404, 409 (section 6.2) |
| `GET /v1/buildings/:id/attempts` | Staff | 200 | 404 |
| `GET /v1/buildings/:id/most-missed` | Staff | 200 | 404, 409 `BANK_NOT_READY` |

```jsonc
// PUT /v1/buildings/harbor-lofts
{ "name": "Harbor Lofts", "rulesUrl": "https://example.com/house-rules-harbor-lofts.md" }

// POST /v1/buildings/harbor-lofts/banks   (body optional)
{ "force": false }
// 201
{ "bankId": "…", "version": 1, "questionCount": 14, "target": 14,
  "guaranteedAttempts": 3, "sources": { "llm": 11, "fallback": 3 },
  "rejected": { "schema": 1, "evidence": 2, "verifier": 4 } }

// POST /v1/attempts
{ "buildingId": "harbor-lofts", "guestRef": "BK-1042" }

// GET /v1/attempts/:id while active: no correct answers, passages or source
{ "attemptId": "…", "building": "Harbor Lofts", "number": 1, "status": "active",
  "questions": [ { "questionId": "…", "position": 1, "weight": 1, "type": "single",
    "text": "…", "options": [ { "id": "a", "text": "…" } ] } ] }

// POST /v1/attempts/:id/submit
{ "answers": [ { "questionId": "…", "selected": ["b"] }, { "questionId": "…", "selected": [] } ] }
// 200, and GET returns the same body once submitted
{ "attemptId": "…", "number": 1, "status": "submitted", "finalScore": 3.12, "maxScore": 4,
  "percent": 78, "passed": true,
  "questions": [ { "questionId": "…", "score": 4, "missed": false, "selected": ["b"],
    "correct": ["b"], "rule": ["Check-in opens at 4:00 PM."] } ] }

// GET /v1/buildings/:id/attempts
{ "attempts": [ { "attemptId": "…", "guestRef": "BK-1042", "number": 1, "bankVersion": 1,
  "status": "submitted", "finalScore": 3.12, "passed": true, "submittedAt": "…",
  "missed": [ { "questionId": "…", "text": "…", "section": "Parking" } ] } ] }

// GET /v1/buildings/:id/most-missed
{ "bankVersion": 1, "questions": [ { "questionId": "…", "text": "…", "section": "Parking",
  "rule": ["…"], "firstAttempt": { "asked": 20, "missed": 9, "rate": 0.45 },
  "retake": { "askedAgain": 6, "missedAgain": 2, "rate": 0.33 } } ] }

// Any error
{ "error": { "code": "NO_NEW_QUESTIONS",
  "message": "A retake needs 5 questions this guest hasn't mastered; 3 remain. Review the missed rules with the guest.",
  "details": { "eligible": 3, "required": 5 } } }
```

`NOT_ENOUGH_QUESTIONS` reports how many questions were valid, how many are required, why others were rejected, and what to do: add specific rules or check the LLM settings.

### 9.1 Guest page

`GET /quiz/:id` serves one static HTML page that uses the guest endpoints above. It has no framework, build step or extra dependencies. `POST /v1/attempts` also returns its address as `quizUrl`, and every attempt includes `maxAttempts`.

- Single-answer questions use radio buttons and multiple-answer ones use checkboxes.
- Submitting with unanswered questions asks for confirmation first.
- The result shows the score and, for each miss, the guest's answer, the correct answer and the rule.
- After failing, "Try again" opens the retake or explains why there is none, in words meant for the guest.
- Question text is always inserted as plain text, never as HTML.
- Scoring and limits stay on the server. Answers not yet submitted are lost on reload.

## 10. Analytics

Figures are calculated from submitted attempts on the current bank. There are no summary tables.

| Figure | Calculation | Use |
|---|---|---|
| First-attempt miss rate | Missed ÷ asked, on attempt 1 only | Which rules guests misunderstand |
| Still-missed rate | Missed again ÷ asked again, on attempts 2 and 3, only for questions that guest had missed before | Which rules may be badly worded |

- Retakes are kept apart because they repeat missed questions on purpose and would inflate the miss rate.
- Unseen questions first asked in a retake count in neither figure.
- A question asked only in retakes has no miss rate (`null`) and is listed last.
- Sort by miss rate, then by times asked. Counts are always shown so small samples are visible.

**What the front desk does with it:** clarify the most-missed rules in pre-arrival messages, and reword those still missed after a retake.

## 11. Configuration and operations

Names in `.env.example`, never values: `STAFF_API_KEY` (required), `DATABASE_PATH`, `PORT`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_VERIFIER_MODEL` (defaults to `LLM_MODEL`), `LLM_TIMEOUT_MS` (defaults to 20000), `LLM_REASONING_EFFORT` (sent only when set).

The LLM counts as configured when the base URL and model are set, so a local model needs no key. Without them, the app uses the fallback and logs that it did.

Structured logs record LLM call time, model, outcome and rejection counts, and never keys.

## 12. Tests

- **Scoring:** both tables in section 7, weights, final score, and values just above and below the pass mark.
- **Selection:** missed first, never mastered, section spread, document order, attempts guaranteed for banks of 6, 9 and 13.
- **Passages and fallback:** both rule files split correctly; each yields at least 6 fallback questions; every option exists in the source; rules without enough values yield none.
- **LLM pipeline, with a fake client:** malformed JSON, one bad question among good ones, unknown passage, unsupported number, verifier disagreement, timeout, verifier failure.
- **Attempts:** reload returns the same questions; double create returns one attempt; resubmitting different answers returns the original result; frozen rows reject changes; each 409 code.
- **API:** the full flow for both buildings without an LLM; answers never appear while an attempt is active; staff routes reject a missing key.
- **Analytics:** first attempts and retakes are counted separately.

## 13. Build order

1. Scoring and selection, with tests.
2. Database, attempts and submission.
3. Passage splitting, fallback and bank publishing. The app now works end to end.
4. LLM generation, checks and verification.
5. Results and most-missed endpoints.
6. `.http` walkthrough and README.

If time runs short, cut from the still-missed rate first. Never cut validation, scoring tests or the fallback.

## 14. README

Headings required by the email: HOW TO RUN, ASSUMPTIONS, NOT BUILT, AI LOG, TIME SPENT. ASSUMPTIONS includes the brief's five decisions, one line each:

| Decision | Answer |
|---|---|
| Unsupported question | It is dropped before publishing; a bank with fewer than 6 valid questions is not published |
| Passed | 70% weighted score; informational; front desk staff see each guest's score and missed rules through the staff API |
| Retakes | Only after failing, up to 3 attempts per rules version; each attempt is stored separately and earlier ones never change |
| Immutable | Questions, options, correct answers and weights from the moment an attempt is created; answers and score once submitted |
| Most-missed list | Clarify those rules before arrival; reword rules still missed after a retake |

It also states what is still a proof of concept: identity by link, one shared staff key, a single SQLite server, and LLM checks that reduce errors without eliminating them.

## 15. Left to the builder

File layout, prompt wording, exact SQL, logging fields and naming.
