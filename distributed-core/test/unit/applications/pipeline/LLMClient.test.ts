// test/unit/applications/pipeline/LLMClient.test.ts
//
// Unit tests for FixtureLLMClient — deterministic token-streaming test fixture.

import { FixtureLLMClient } from '../../../../src/applications/pipeline/LLMClient';

describe('FixtureLLMClient', () => {
  describe('basic streaming', () => {
    it('yields single-character token chunks followed by done chunk', async () => {
      const client = new FixtureLLMClient(['hello']);
      const chunks = [];

      for await (const chunk of client.stream('test-model', 'sys', 'user')) {
        chunks.push(chunk);
      }

      expect(chunks).toHaveLength(6); // 5 chars + 1 done
      expect(chunks[0]).toEqual({ done: false, token: 'h' });
      expect(chunks[1]).toEqual({ done: false, token: 'e' });
      expect(chunks[2]).toEqual({ done: false, token: 'l' });
      expect(chunks[3]).toEqual({ done: false, token: 'l' });
      expect(chunks[4]).toEqual({ done: false, token: 'o' });
      expect(chunks[5]).toMatchObject({
        done: true,
        response: 'hello',
        tokensOut: expect.any(Number),
      });
    });

    it('handles empty response', async () => {
      const client = new FixtureLLMClient(['']);
      const chunks = [];

      for await (const chunk of client.stream('test-model', 'sys', 'user')) {
        chunks.push(chunk);
      }

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatchObject({
        done: true,
        response: '',
        tokensIn: expect.any(Number),
        tokensOut: expect.any(Number),
      });
    });

    it('handles multi-line responses', async () => {
      const client = new FixtureLLMClient(['line1\nline2']);
      const chunks = [];

      for await (const chunk of client.stream('test-model', 'sys', 'user')) {
        chunks.push(chunk);
      }

      expect(chunks).toHaveLength(12); // 11 chars + 1 done
      expect(chunks[5]).toEqual({ done: false, token: '\n' });
      expect(chunks[11]).toMatchObject({
        done: true,
        response: 'line1\nline2',
      });
    });
  });

  describe('token counting', () => {
    it('uses explicit tokensIn from constructor array', async () => {
      const client = new FixtureLLMClient(['response1'], [42]);
      const chunks = [];

      for await (const chunk of client.stream('test-model', 'sys', 'user')) {
        chunks.push(chunk);
      }

      const doneChunk = chunks[chunks.length - 1];
      expect(doneChunk).toMatchObject({
        done: true,
        tokensIn: 42,
      });
    });

    it('falls back to prompt-length estimate when tokensIn not provided', async () => {
      const client = new FixtureLLMClient(['response1']);
      const chunks = [];
      const userPrompt = 'this is a test prompt with some length';

      for await (const chunk of client.stream('test-model', 'sys', userPrompt)) {
        chunks.push(chunk);
      }

      const doneChunk = chunks[chunks.length - 1];
      expect(doneChunk).toMatchObject({
        done: true,
        tokensIn: Math.max(1, Math.round(userPrompt.length / 4)),
      });
    });

    it('computes tokensOut from response length', async () => {
      const client = new FixtureLLMClient(['test response']);
      const chunks = [];

      for await (const chunk of client.stream('test-model', 'sys', 'user')) {
        chunks.push(chunk);
      }

      const doneChunk = chunks[chunks.length - 1];
      const expectedTokensOut = Math.max(1, Math.round('test response'.length / 4));
      expect(doneChunk).toMatchObject({
        done: true,
        tokensOut: expectedTokensOut,
      });
    });
  });

  describe('multi-call state', () => {
    it('increments callIndex and returns correct response for each call', async () => {
      const client = new FixtureLLMClient(['first', 'second', 'third'], [10, 20, 30]);

      // First call
      const chunks1 = [];
      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks1.push(chunk);
      }
      expect(chunks1[chunks1.length - 1]).toMatchObject({
        done: true,
        response: 'first',
        tokensIn: 10,
      });

      // Second call
      const chunks2 = [];
      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks2.push(chunk);
      }
      expect(chunks2[chunks2.length - 1]).toMatchObject({
        done: true,
        response: 'second',
        tokensIn: 20,
      });

      // Third call
      const chunks3 = [];
      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks3.push(chunk);
      }
      expect(chunks3[chunks3.length - 1]).toMatchObject({
        done: true,
        response: 'third',
        tokensIn: 30,
      });
    });

    it('returns empty string when callIndex exceeds responses array', async () => {
      const client = new FixtureLLMClient(['only-response']);

      // First call returns the response
      const chunks1 = [];
      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks1.push(chunk);
      }
      expect(chunks1[chunks1.length - 1]).toMatchObject({
        done: true,
        response: 'only-response',
      });

      // Second call returns empty
      const chunks2 = [];
      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks2.push(chunk);
      }
      expect(chunks2).toHaveLength(1);
      expect(chunks2[0]).toMatchObject({
        done: true,
        response: '',
      });
    });
  });

  describe('reset()', () => {
    it('resets callIndex to 0', async () => {
      const client = new FixtureLLMClient(['first', 'second']);

      // First call
      const chunks1 = [];
      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks1.push(chunk);
      }
      expect(chunks1[chunks1.length - 1]).toMatchObject({
        response: 'first',
      });

      // Reset
      client.reset();

      // Should return first response again
      const chunks2 = [];
      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks2.push(chunk);
      }
      expect(chunks2[chunks2.length - 1]).toMatchObject({
        response: 'first',
      });
    });
  });

  describe('AbortSignal handling', () => {
    it('throws AbortError when signal is already aborted before streaming', async () => {
      const client = new FixtureLLMClient(['response']);
      const abortController = new AbortController();
      abortController.abort();

      const stream = client.stream('model', 'sys', 'user', {
        signal: abortController.signal,
      });

      await expect(async () => {
        for await (const _chunk of stream) {
          // Should not reach here
        }
      }).rejects.toThrow('Aborted');
    });

    it('throws AbortError when signal aborts mid-stream', async () => {
      const client = new FixtureLLMClient(['hello world']);
      const abortController = new AbortController();

      const stream = client.stream('model', 'sys', 'user', {
        signal: abortController.signal,
      });

      let chunkCount = 0;
      await expect(async () => {
        for await (const _chunk of stream) {
          chunkCount++;
          if (chunkCount === 3) {
            abortController.abort();
          }
        }
      }).rejects.toThrow('Aborted');

      expect(chunkCount).toBe(3); // Should have yielded 3 tokens before abort
    });

    it('completes normally when signal is provided but never aborted', async () => {
      const client = new FixtureLLMClient(['test']);
      const abortController = new AbortController();

      const chunks = [];
      for await (const chunk of client.stream('model', 'sys', 'user', {
        signal: abortController.signal,
      })) {
        chunks.push(chunk);
      }

      expect(chunks).toHaveLength(5); // 4 chars + 1 done
      expect(chunks[4]).toMatchObject({
        done: true,
        response: 'test',
      });
    });
  });

  describe('constructor array flattening', () => {
    it('flattens nested string arrays in responses parameter', async () => {
      // The constructor type allows string[][] for convenience
      const client = new FixtureLLMClient([['hello', ' ', 'world']] as any);
      const chunks = [];

      for await (const chunk of client.stream('model', 'sys', 'user')) {
        chunks.push(chunk);
      }

      expect(chunks[chunks.length - 1]).toMatchObject({
        done: true,
        response: 'hello world',
      });
    });
  });
});
