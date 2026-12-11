import test from 'node:test';
import assert from 'node:assert/strict';
import { runPolling } from '../src/polling.js';
import { TelegramError } from '../src/telegram.js';
import { AgentStoreError } from '../src/agent-store.js';

const silent = { warn() {} };
const allowedUserIds = new Set([111, 222]);
const message = (update_id, chat = 111) => ({ update_id, message: { text: '/start', from: { id: chat, is_bot: false }, chat: { id: chat, type: 'private' } } });

// Minimal stand-in for the agent store's durable update offset.
function fakeAgents() {
  let next = 0;
  const acknowledged = [];
  return { offset: () => next, acknowledge: (id) => { acknowledged.push(id); next = id + 1; }, acknowledged };
}

// Fake Telegram: serves `updates` until all are confirmed, then stops polling.
// `send` decides what each sendMessage call does.
function fakeTelegram(updates, send = () => ({ message_id: 1 })) {
  const controller = new AbortController();
  const sent = [];
  const offsets = [];
  const call = async (method, body) => {
    if (method === 'getUpdates') {
      offsets.push(body.offset);
      const pending = updates.filter((u) => u.update_id >= body.offset);
      if (pending.length === 0 || offsets.length > 20) controller.abort();
      return pending;
    }
    if (method === 'sendMessage') {
      sent.push(body.chat_id);
      const result = send(body, sent.length);
      if (result instanceof Error) throw result;
      return result;
    }
    throw new Error(`unexpected ${method}`);
  };
  return { call, signal: controller.signal, sent, offsets, agents: fakeAgents(), allowedUserIds };
}
const noWait = async () => {};
const reply = (update) => ({ chat_id: update.message.chat.id, text: 'hi' });

test('a reply Telegram permanently rejects is skipped and later updates are answered', async () => {
  const telegram = fakeTelegram([message(1, 111), message(2, 222)], (body) => (body.chat_id === 111 ? new TelegramError(400) : {}));
  await runPolling({ ...telegram, respond: reply, log: silent, wait: noWait });
  assert.deepEqual(telegram.sent, [111, 222]);
  assert.deepEqual(telegram.agents.acknowledged, [1, 2]);
  assert.equal(telegram.offsets.at(-1), 3);
});

test('retrying after a failed send reuses the reply instead of handling the update again', async () => {
  let handled = 0;
  const telegram = fakeTelegram([message(1)], (_body, n) => (n === 1 ? new TelegramError(500) : {}));
  await runPolling({ ...telegram, respond: (u) => { handled += 1; return reply(u); }, log: silent, wait: noWait });
  assert.equal(handled, 1); // one (possibly paid) interpretation or provider lookup
  assert.deepEqual(telegram.sent, [111, 111]); // delivered on the retry
  assert.deepEqual(telegram.agents.acknowledged, [1]);
});

test('rate limits wait for Telegram retry_after before retrying', async () => {
  const waits = [];
  const telegram = fakeTelegram([message(1)], (_body, n) => (n === 1 ? new TelegramError(429, 7) : {}));
  await runPolling({ ...telegram, respond: reply, log: silent, wait: async (ms) => { waits.push(ms); } });
  assert.deepEqual(waits, [7000]);
  assert.deepEqual(telegram.sent, [111, 111]);
});

test('an unexpected error handling one update skips it instead of stalling polling', async () => {
  const logs = [];
  const telegram = fakeTelegram([message(1, 111), message(2, 222)]);
  const respond = (u) => { if (u.update_id === 1) throw new Error('secret detail'); return reply(u); };
  await runPolling({ ...telegram, respond, log: { warn: (m) => logs.push(m) }, wait: noWait });
  assert.deepEqual(telegram.sent, [222]);
  assert.equal(telegram.offsets.at(-1), 3);
  assert.deepEqual(logs, ['An update could not be processed and was skipped.']);
});

test('storage errors while handling an update stop polling instead of skipping it', async () => {
  const telegram = fakeTelegram([message(1)]);
  const respond = () => { throw new AgentStoreError('STORAGE'); };
  await assert.rejects(runPolling({ ...telegram, respond, log: silent, wait: noWait }), AgentStoreError);
  assert.deepEqual(telegram.agents.acknowledged, []);
});

test('misconfiguration stops polling instead of retrying', async () => {
  for (const code of [401, 404, 409]) {
    const call = async () => { throw new TelegramError(code); };
    await assert.rejects(
      runPolling({ call, agents: fakeAgents(), allowedUserIds, signal: new AbortController().signal, respond: reply, log: silent, wait: noWait }),
      (error) => error.code === code,
    );
  }
});

test('shutdown during a retry wait ends polling cleanly', async () => {
  const controller = new AbortController();
  const call = async () => { throw new TelegramError(500); };
  const wait = async () => { controller.abort(); throw new Error('AbortError'); };
  await runPolling({ call, agents: fakeAgents(), allowedUserIds, signal: controller.signal, respond: reply, log: silent, wait });
});
