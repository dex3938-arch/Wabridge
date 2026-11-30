// Unit tests for the keyword matching and the AI answer parser. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// db.js opens a database on import; keep it away from the real data folder.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wabridge-test-'));
const { normalizeText, exactKeyword, containsKeyword } = await import('../services/text.js');
const { parseAiReply, SAFE_FALLBACK, resolveGeminiModel, resolveGroqModel, detectProvider } = await import('../services/ai.js');

const OPT_OUT = 'STOP, UNSUBSCRIBE, CANCEL, BAND KARO';

test('normalizeText folds case, width and punctuation but keeps Hindi intact', () => {
  assert.equal(normalizeText('  STOP!! '), 'stop');
  assert.equal(normalizeText('ＳＴＯＰ'), 'stop');
  assert.equal(normalizeText('रुकें'), 'रुकें');
  assert.equal(normalizeText('बंद करो!'), 'बंद करो');
});

test('opt-out words must be the whole message', () => {
  for (const t of ['STOP', 'stop', 'Stop!', ' stop. ', 'Band karo', 'BAND KARO!!', 'unsubscribe']) {
    assert.ok(exactKeyword(t, OPT_OUT), t);
  }
  for (const t of ['Can I stop by tomorrow?', 'non stop sale', 'stopwatch price', 'band', '', '   ']) {
    assert.equal(exactKeyword(t, OPT_OUT), null, t);
  }
});

test('hand-off words match whole words and phrases only', () => {
  const list = 'agent, human, insaan, talk to person';
  assert.equal(containsKeyword('I want to talk to an AGENT please', list), 'agent');
  assert.equal(containsKeyword('mujhe insaan se baat karni hai', list), 'insaan');
  assert.equal(containsKeyword('can I talk to person?', list), 'talk to person');
  assert.equal(containsKeyword('agents of change', list), null);
  assert.equal(containsKeyword('humanity first', list), null);
  assert.equal(containsKeyword('', list), null);
});

test('a valid AI answer is accepted from an object, JSON text or fenced JSON', () => {
  const good = { reply: 'Open 10 to 7.', needs_human: false, confidence: 'high' };
  assert.deepEqual(parseAiReply(good), good);
  assert.deepEqual(parseAiReply(JSON.stringify(good)), good);
  assert.deepEqual(parseAiReply('```json\n' + JSON.stringify(good) + '\n```'), good);
  assert.deepEqual(parseAiReply({ reply: '', needs_human: true, confidence: 'low' }), { reply: '', needs_human: true, confidence: 'low' });
});

test('anything malformed becomes a hand-off that sends nothing', () => {
  for (const bad of [
    'plain text answer',
    '{"reply": "hi", "needs_human": false,',
    null,
    42,
    [],
    { reply: 'hi', needs_human: false },
    { reply: 'hi', needs_human: 'false', confidence: 'high' },
    { reply: 'hi', needs_human: false, confidence: 'very high' },
    { reply: '   ', needs_human: false, confidence: 'high' },
  ]) {
    assert.deepEqual(parseAiReply(bad), SAFE_FALLBACK, JSON.stringify(bad));
  }
  assert.deepEqual(SAFE_FALLBACK, { reply: '', needs_human: true, confidence: 'low' });
});

test('multi-provider AI detection and deprecated Gemini model mapping', () => {
  assert.equal(detectProvider({ apiKey: 'AIzaSyTestKey123' }), 'gemini');
  assert.equal(detectProvider({ apiKey: 'gsk_testkey123' }), 'groq');
  assert.equal(detectProvider({ apiKey: 'sk-ant-test123' }), 'anthropic');
  assert.equal(detectProvider({ provider: 'groq', model: 'llama-3.3-70b-versatile' }), 'groq');
  assert.equal(resolveGeminiModel('gemini-2.5-flash'), 'gemini-3.8-flash');
  assert.equal(resolveGeminiModel('gemini-2.0-flash'), 'gemini-3.8-flash');
  assert.equal(resolveGeminiModel('gemini-1.5-pro'), 'gemini-4-neon');
  assert.equal(resolveGeminiModel('gemini-4-hydrogen'), 'gemini-4-hydrogen');
  assert.equal(resolveGroqModel('gemini-3.8-flash'), 'llama-3.3-70b-versatile');
  assert.equal(resolveGroqModel('openai/gpt-oss-120b'), 'openai/gpt-oss-120b');
});
