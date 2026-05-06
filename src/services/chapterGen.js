'use strict';

// Chapter generation service. Feeds a transcript to an LLM and parses a
// structured chapter list.
//
// Backend env: CHAPTERS_BACKEND=none|claude|openai
// Default: none (returns empty list).

const BACKEND = process.env.CHAPTERS_BACKEND || 'none';
const MAX_TRANSCRIPT_CHARS = 40_000;

const SYSTEM_PROMPT = `You are a video chapter generator. Given a transcript with timestamps,
identify 3-10 key topic segments and return ONLY a JSON array like:
[{"startSec":0,"endSec":120,"title":"Introduction"},...]
No markdown, no explanation — raw JSON array only.`;

async function generateChaptersClaude(transcript, durationSec) {
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const truncated = transcript.slice(0, MAX_TRANSCRIPT_CHARS);
  const msg = await client.messages.create({
    model: process.env.CHAPTERS_MODEL || 'claude-haiku-4-5-20251001',
    max_tokens: 1024,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: `Transcript (video duration: ${durationSec}s):\n${truncated}` }],
  });
  const text = msg.content[0] && msg.content[0].type === 'text' ? msg.content[0].text : '[]';
  return JSON.parse(text.match(/\[[\s\S]*\]/)[0]);
}

async function generateChaptersOpenAI(transcript, durationSec) {
  const { OpenAI } = require('openai');
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const truncated = transcript.slice(0, MAX_TRANSCRIPT_CHARS);
  const resp = await client.chat.completions.create({
    model: process.env.CHAPTERS_MODEL || 'gpt-4o-mini',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `Transcript (video duration: ${durationSec}s):\n${truncated}` },
    ],
    max_tokens: 1024,
  });
  const text = resp.choices[0].message.content || '[]';
  return JSON.parse(text.match(/\[[\s\S]*\]/)[0]);
}

async function generateChapters(transcript, durationSec) {
  if (!transcript || BACKEND === 'none') return [];
  try {
    switch (BACKEND) {
      case 'claude': return await generateChaptersClaude(transcript, durationSec);
      case 'openai': return await generateChaptersOpenAI(transcript, durationSec);
      default: return [];
    }
  } catch (e) {
    const log = require('../log').child({ subsystem: 'chapter-gen' });
    log.warn({ err: e.message, backend: BACKEND }, 'chapter generation failed');
    return [];
  }
}

module.exports = { generateChapters, BACKEND };
