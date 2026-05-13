// src/applications/pipeline/LLMClient.ts
//
// Abstract token-streaming client for pipeline "llm" node execution.
//
// This library ships the interface only. Concrete implementations
// (Anthropic, Bedrock, OpenAI, mock/fixture, record-replay, etc.)
// live in the consuming project — distributed-core stays infrastructure,
// free of vendor SDK dependencies.
//
// A caller instantiates their chosen client and passes it into
// `PipelineModule` via config. The executor treats every client the
// same way: start a stream, yield token chunks, receive a single
// `done` sentinel with the full response and token counts.
//
// All streams must honour an `AbortSignal` for cancellation.

export type LLMChunk =
  | { done: false; token: string }
  | { done: true; response: string; tokensIn: number; tokensOut: number };

export interface LLMStreamOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LLMClient {
  /**
   * Stream a completion. Yields token chunks; the final chunk has `done: true`
   * with the assembled full response and token counts.
   *
   * Throws if `signal` is already aborted before the stream starts.
   * Stops iterating and throws `AbortError` if `signal` fires mid-stream.
   *
   * DC-13 audit (2026-04-27): distributed-core ships only the interface here;
   * no concrete Bedrock / Anthropic / OpenAI client lives in this repo.
   * Concrete implementations are responsible for tearing down their own
   * underlying transports (HTTPS sockets, gRPC streams, etc.) on abort —
   * the executor's contract is "the `for await` loop must terminate", which
   * AbortSignal propagation handles at this layer. If a concrete client
   * leaks a socket on abort, that is an implementation-side bug surfaced
   * via the consuming project's audit (and tracked there as DC-13a / similar).
   */
  stream(
    model: string,
    systemPrompt: string,
    userPrompt: string,
    opts?: LLMStreamOptions,
  ): AsyncIterable<LLMChunk>;
}

// ---------------------------------------------------------------------------
// Test / development fixture
// ---------------------------------------------------------------------------

/**
 * Deterministic token-streaming client for tests. Takes an array of
 * pre-scripted responses; the Nth `stream()` call returns the Nth entry
 * as a sequence of single-character tokens followed by a `done` chunk.
 *
 * Respects `AbortSignal` — mid-stream abort throws `AbortError`.
 *
 * Intended for unit and integration tests only. Real integrations should
 * supply their own `LLMClient` implementation.
 */
export class FixtureLLMClient implements LLMClient {
  private callIndex = 0;
  private readonly responses: string[];
  private readonly tokensInPerCall: number[];

  constructor(responses: string[] | string[][], tokensInPerCall: number[] = []) {
    this.responses = (responses as string[]).map(r => (Array.isArray(r) ? r.join('') : r));
    this.tokensInPerCall = tokensInPerCall;
  }

  reset(): void {
    this.callIndex = 0;
  }

  stream(
    _model: string,
    _systemPrompt: string,
    _userPrompt: string,
    opts: LLMStreamOptions = {},
  ): AsyncIterable<LLMChunk> {
    const { signal } = opts;
    const response = this.responses[this.callIndex] ?? '';
    const tokensIn = this.tokensInPerCall[this.callIndex] ?? Math.max(1, Math.round(_userPrompt.length / 4));
    this.callIndex++;

    return {
      [Symbol.asyncIterator]: async function* () {
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        let fullResponse = '';
        for (const char of response) {
          if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          fullResponse += char;
          yield { done: false, token: char };
        }

        yield {
          done: true,
          response: fullResponse,
          tokensIn,
          tokensOut: Math.max(1, Math.round(fullResponse.length / 4)),
        };
      },
    };
  }
}
