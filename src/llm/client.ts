import { z } from 'zod';
import type { Log } from '../banks/build.ts';
import type { LlmConfig } from '../config.ts';

const MAX_TRIES = 2;

export class LlmError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'LlmError';
    this.retryable = retryable;
  }
}

export interface LlmClient {
  /** Asks for JSON and checks it against the schema. Throws LlmError after the retry. */
  json<T>(input: {
    model: string;
    system: string;
    user: string;
    schema: z.ZodType<T>;
  }): Promise<T>;
}

const Completion = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
});

const ProviderError = z.object({ error: z.object({ code: z.string() }) });

/** Client for any OpenAI-compatible chat API. */
export function createLlmClient(
  config: Pick<LlmConfig, 'baseUrl' | 'apiKey' | 'timeoutMs' | 'reasoningEffort'>,
  log: Log,
): LlmClient {
  async function askOnce<T>(input: Parameters<LlmClient['json']>[0] & { schema: z.ZodType<T> }) {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.apiKey && { authorization: `Bearer ${config.apiKey}` }),
      },
      body: JSON.stringify({
        model: input.model,
        temperature: 0.2,
        ...(config.reasoningEffort && { reasoning_effort: config.reasoningEffort }),
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: input.system },
          { role: 'user', content: input.user },
        ],
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!response.ok) throw await rejection(response);
    const { choices } = Completion.parse(await response.json());
    return input.schema.parse(extractJson(choices[0]!.message.content));
  }

  return {
    async json(input) {
      for (let attempt = 1; ; attempt++) {
        const startedAt = performance.now();
        const details = () => ({
          model: input.model,
          attempt,
          durationMs: Math.round(performance.now() - startedAt),
        });
        try {
          const result = await askOnce(input);
          log.info(details(), 'LLM call succeeded');
          return result;
        } catch (cause) {
          const error = toLlmError(cause);
          log.warn({ ...details(), reason: error.message }, 'LLM call failed');
          if (!error.retryable || attempt === MAX_TRIES) throw error;
        }
      }
    },
  };
}

/** Reports the provider's error code but not its message, which may repeat part of the key. */
async function rejection(response: Response): Promise<LlmError> {
  const body = ProviderError.safeParse(await response.json().catch(() => undefined));
  const code = body.success ? body.data.error.code : undefined;
  const retryable =
    response.status === 429 || response.status >= 500 || code === 'json_validate_failed';
  const suffix = code ? ` (${code})` : '';
  return new LlmError(`LLM answered with status ${response.status}${suffix}`, retryable);
}

/** Models often wrap JSON in a Markdown fence or add a sentence around it. */
function extractJson(content: string): unknown {
  return JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
}

function toLlmError(cause: unknown): LlmError {
  if (cause instanceof LlmError) return cause;
  if (cause instanceof z.ZodError) return new LlmError('LLM reply has an unexpected shape', true);
  if (cause instanceof SyntaxError) return new LlmError('LLM reply is not valid JSON', true);
  if (cause instanceof Error && cause.name === 'TimeoutError') {
    return new LlmError('LLM call timed out', true);
  }
  return new LlmError('LLM could not be reached', true);
}
