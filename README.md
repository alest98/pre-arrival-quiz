# Pre-arrival quiz

Guests take a short quiz generated from their building's house rules. The front desk learns which rules they misunderstand before they arrive.

```
STAFF   rules URL -> fetch -> split into passages -> LLM questions -> code checks -> second LLM check -> question bank
                                                       \-- LLM missing, failing or too few --> rule-based fallback --/

GUEST   private link -> frozen questions -> submit -> score and the rules behind each miss

STAFF   guest results, most-missed questions
```

The LLM runs only when staff build a bank. Guests never wait for it, and an outage never stops a quiz.

## HOW TO RUN

Needs Node 24 or later (tested on 24 and 26). There is nothing else to install: the database is Node's built-in SQLite.

```sh
npm install
npm test
```

Copy `.env.example` to `.env` and set `STAFF_API_KEY=dev`. Then, in two terminals:

```sh
npm run rules   # serves the two house-rules files locally on port 4000
npm start       # the API on port 3000
```

Run the calls in [quiz.http](quiz.http) from top to bottom, for example with the REST Client extension for VS Code. They cover both buildings, and each states the status to expect.

**To take the quiz in a browser,** run the calls up to "start a guest's quiz" and open the `quizUrl` it returns. The page shows the questions, the result with the rules behind each miss, and a "Try again" button after failing.

To use published rules, set a building's `rulesUrl` to the **raw** file, such as `https://raw.githubusercontent.com/alest98/pre-arrival-quiz/main/docs/house-rules-pine-court.md`.

**With an LLM.** The app runs without one, using simpler fallback questions. To turn it on, set these in `.env` for any OpenAI-compatible API:

| Provider | `LLM_BASE_URL` | `LLM_API_KEY` |
|---|---|---|
| Groq | `https://api.groq.com/openai/v1` | needed |
| OpenRouter | `https://openrouter.ai/api/v1` | needed |
| Ollama (local) | `http://localhost:11434/v1` | leave empty |

Set `LLM_MODEL` to a model that can reply in JSON, and restart. `LLM_VERIFIER_MODEL` can name a different model for the second check. It was tested on Groq with `openai/gpt-oss-120b` writing, `openai/gpt-oss-20b` checking and `LLM_REASONING_EFFORT=low`. Without that last setting, the first model spent its whole reply reasoning and returned no questions. If a bank already exists for the same rules, rebuild it by sending `{ "force": true }`; this works until its first attempt.

### API

| Endpoint | Who | Purpose |
|---|---|---|
| `PUT /v1/buildings/:id` | Staff | Set a building's name and rules URL |
| `POST /v1/buildings/:id/banks` | Staff | Build the question bank |
| `POST /v1/attempts` | Staff | Start a guest's quiz |
| `GET /quiz/:id` | Guest | The quiz page |
| `GET /v1/attempts/:id` | Guest | Open or reload the quiz, or see the result |
| `POST /v1/attempts/:id/submit` | Guest | Submit answers |
| `POST /v1/attempts/:id/retake` | Guest | Try again after failing |
| `GET /v1/buildings/:id/attempts` | Staff | Each guest's result and missed questions |
| `GET /v1/buildings/:id/most-missed` | Staff | Which rules guests misunderstand |

Staff routes need the `X-Staff-Key` header. Request and response examples, the data model and the reasoning are in the [design spec](docs/superpowers/specs/2026-12-22-pre-arrival-quiz-design.md).

## ASSUMPTIONS

**The brief's five decisions**

- **Unsupported question:** it is dropped before the bank is published. With fewer than 6 valid questions, no bank is published and staff get an error saying what to fix.
- **Passed:** a weighted score of 70% (2.8 out of 4). It is informational and never blocks check-in. Front desk staff see each guest's score and missed rules through the staff API.
- **Retakes:** only after failing, up to 3 attempts per version of the rules. Each attempt is stored separately, and earlier ones never change.
- **Immutable:** questions, options, correct answers and weights are frozen when an attempt is created; answers and score when it is submitted. Database triggers enforce this.
- **Most-missed list:** clarify those rules in pre-arrival messages, and reword the ones still missed after a retake.

**Scoring**

- Multiple-answer questions score `4 × max(0, correct picked ÷ all correct − wrong picked ÷ all wrong)`. With no wrong picks, this is the brief's proportional rule. The penalty is our addition: without it, ticking all four options earns full marks.
- An empty answer means "don't know". It scores 0 and counts as missed.
- Questions follow the order of the rules document, so we make no claim about which rules matter most. A side effect of the brief's growing weights is that later sections count for more.

**Question banks and retakes**

- Each version of the rules gets its own bank: 14 questions is the target, 16 the most, 6 the least.
- A quiz has 6 questions. A retake asks missed questions first, never repeats one the guest got fully right, and may have 5.
- A small bank can run out: 9 questions guarantee one retake, and 13 guarantee two. When too few are left, the API says so and suggests going over the missed rules with the guest.
- When the rules change, a guest who is mid-quiz finishes on the same questions. New attempts wait for a bank built from the new rules.

**Most-missed figures**

- First attempts give the miss rate. Retakes repeat missed questions on purpose, so they are counted separately.

## NOT BUILT

- **Staff pages:** guests have a small web page, but staff use the API. A staff page would need a login.
- **Saving answers as the guest goes:** reloading keeps the questions, but answers not yet submitted are lost.
- **Guest accounts:** a booking reference identifies the guest.
- **Sending the quiz:** staff get the link, and delivering it is left to existing guest messages.
- **Job queue:** building a bank holds the request open while the LLM works.
- **Automatic checks for changed rules:** staff trigger each rebuild.
- **A choice of question-generation strategies** (by section, by risk, by past mistakes): there is one, which covers as many sections as possible. Only retakes use past mistakes, by asking missed questions first.
- **LLM tracing (Langfuse):** calls are logged with model, duration and outcome.
- **Fallback questions about restrictions** such as "no pets": their wrong options would have to be invented.
- **Staff review of questions:** nobody approves a bank before guests see it. This is what I would build next, because the LLM checks still let some bad questions through (see below).
- **Fallback questions in every format:** it reads 12-hour times and prices in $, € and £. Rules with 24-hour times or other currencies need the LLM.

**Still a proof of concept**

- Anyone with a guest's link can answer, and links do not expire. A mistyped booking reference counts as a new guest, and results are per booking, not per person.
- All staff share one key. There are no roles, rate limits or audit log.
- SQLite means a single server.
- The second LLM check reduces unsupported questions but cannot guarantee there are none. In the last real run, each building got 16 LLM questions in about 3 seconds. Compared with the rules, 31 of the 32 were right. The wrong one asks which vehicles can't use the garage and marks "taller than 2.5 m" as incorrect, although the limit is 2.0 m. In an earlier run, the check did catch a wrong answer about the day Pine Court's pool closes.
- The LLM writes few multiple-answer questions: one of those 32, and some LLM banks have none. Banks built without an LLM get up to three, but only if that doesn't cost guests a guaranteed attempt: Harbor Lofts gets one and Pine Court three. A first attempt always includes one if the bank has any.
- Some Markdown, such as tables, is not cleaned up in question text.
- The quiz page has no automated tests in this repository beyond being served. It was checked in a real browser with a one-off script.
- Automated tests use simulated LLM replies, including malformed ones, timeouts and disagreements between the two checks. Real output was checked in a few runs on one provider.

## AI LOG

Built with Claude Code (Claude Opus 5.6), in this order: design discussion, written [spec](docs/superpowers/specs/2026-12-22-pre-arrival-quiz-design.md), [plan](docs/superpowers/plans/2026-12-22-pre-arrival-quiz.md), then test-first code. The AI wrote the documents, code and tests; the decisions below were made in review.

**AI suggestions that were changed**

- It wanted money and end-of-stay rules placed last, where weights are highest. Rejected as an unsupported assumption, in favor of document order.
- It limited each rule sentence to one question. Changed so that a question can cite several passages.

**Mistakes found along the way**

- An early estimate said both files had enough facts for 14 fallback questions. A prototype showed 14 for Harbor Lofts and 12 for Pine Court.
- Fallback questions could give away each other's answers when a sentence held two values. The other value is now hidden.
- `$1,000` was read as `$1`. Found on re-reading, then fixed with a test.
- The most-missed ranking was sorted wrongly because of an ambiguous SQL name. A test caught it.
- A separate AI review of the finished code found no critical problems. It did find that the fallback could ask identical questions with different answers when a section repeats a sentence, and could repeat a fact the LLM had already covered. Both were fixed with tests, along with four smaller problems.
- The first real LLM run failed, and the log did not say why. The app now logs the provider's error code and retries rejected JSON.
- The second LLM check first rejected 16 of 18 mostly good questions, because its prompt did not say that a different price or time counts as contradicted.
- Vitest failed in VS Code terminals on Windows because of a lowercase drive letter. The first fix did not work; `scripts/test.ts` does.

**Who checked what**

- I reviewed the design before any code was written, asked for changes to it, and approved the spec and the plan.
- I took the quiz in the browser myself.
- The AI ran the tests, the documented HTTP calls and the quiz page in a browser, and compared the 32 LLM questions from the last run with the house rules.

## TIME SPENT

About 3.5 hours.
