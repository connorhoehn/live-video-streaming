'use strict';

// Post-recording AI summary worker. Generates a one-paragraph summary (≤500
// words) from the session transcript and stores it on the session record.
//
// Backend env: SUMMARY_BACKEND=none|claude|openai
// Fields added to session: aiSummary, aiSummaryStatus (pending|done|error)

const BACKEND = process.env.SUMMARY_BACKEND || 'none';
const MAX_WORDS = 500;
const MAX_TRANSCRIPT_CHARS = 40_000;
const log = require('../log').child({ subsystem: 'post-summarize' });

const SYSTEM_PROMPT = `You are a concise video summarizer. Write ONE paragraph (under ${MAX_WORDS} words)
summarizing the key points and topics covered. Plain prose, no markdown.`;

async function summarizeClaude(transcript) {
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const truncated = transcript.slice(0, MAX_TRANSCRIPT_CHARS);
  const msg = await client.messages.create({
    model: process.env.SUMMARY_MODEL || 'claude-haiku-4-5-20251001',
    max_tokens: 700,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: truncated }],
  });
  return msg.content[0] && msg.content[0].type === 'text' ? msg.content[0].text.trim() : '';
}

async function summarizeOpenAI(transcript) {
  const { OpenAI } = require('openai');
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const resp = await client.chat.completions.create({
    model: process.env.SUMMARY_MODEL || 'gpt-4o-mini',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: transcript.slice(0, MAX_TRANSCRIPT_CHARS) },
    ],
    max_tokens: 700,
  });
  return resp.choices[0].message.content.trim();
}

async function generateSummary(transcript) {
  if (!transcript || BACKEND === 'none') return null;
  switch (BACKEND) {
    case 'claude': return summarizeClaude(transcript);
    case 'openai': return summarizeOpenAI(transcript);
    default: return null;
  }
}

async function runSummarization({ sessionId, transcript, redis }) {
  if (BACKEND === 'none') {
    log.info({ sessionId }, 'summarization disabled (SUMMARY_BACKEND=none)');
    return;
  }

  // Mark pending
  if (redis) {
    await redis.hSet(`session:${sessionId}`, { aiSummaryStatus: 'pending' }).catch(() => {});
  }

  try {
    log.info({ sessionId, backend: BACKEND }, 'generating AI summary');
    const summary = await generateSummary(transcript);
    if (!summary) return;

    if (redis) {
      await redis.hSet(`session:${sessionId}`, {
        aiSummary: summary,
        aiSummaryStatus: 'done',
      }).catch(() => {});
    }
    log.info({ sessionId, words: summary.split(/\s+/).length }, 'summary stored');
  } catch (err) {
    log.warn({ sessionId, err: err.message }, 'summarization failed');
    if (redis) {
      await redis.hSet(`session:${sessionId}`, { aiSummaryStatus: 'error' }).catch(() => {});
    }
  }
}

module.exports = { runSummarization, generateSummary, BACKEND };
