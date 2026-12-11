import { setTimeout as delay } from 'node:timers/promises';
import { isPermanentReplyError, TelegramError } from './telegram.js';
import { AgentStoreError } from './agent-store.js';

// The bot itself is misconfigured: stop instead of retrying.
export const FATAL_CODES = [401, 404, 409];

// The caller owns the store lifetime. Only acknowledge updates after delivery.
export async function runPolling({ call, respond, agents, allowedUserIds, signal, wait = delay, log = console }) {
  let offset = agents.offset();
  // A reply that was built but not yet delivered. If sending fails and the
  // batch is retried, the same reply is reused, so a retry never repeats a
  // paid API request or a provider lookup for the same update.
  let pending = null;
  while (!signal.aborted) {
    try {
      const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, signal);
      if (!Array.isArray(updates)) throw new TelegramError('INVALID_RESPONSE');
      for (const update of updates) {
        if (signal.aborted) return;
        if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) throw new TelegramError('INVALID_RESPONSE');
        if (update.update_id < offset) continue;
        if (pending?.updateId !== update.update_id) {
          pending = { updateId: update.update_id, reply: await safeRespond(respond, update, allowedUserIds, signal, log) };
        }
        if (signal.aborted) return;
        const reply = pending.reply;
        if (reply) {
          const { callbackQueryId, callbackNotice, ...message } = reply;
          if (callbackQueryId) {
            try { await call('answerCallbackQuery', { callback_query_id: callbackQueryId, text: callbackNotice }, signal); }
            catch (error) {
              // Old callback acknowledgements expire. Still send the saved reply.
              if (!(error instanceof TelegramError) || ![400, 403].includes(error.code)) throw error;
            }
          }
          if (message.text) {
            try { await call('sendMessage', message, signal); }
            catch (error) {
              if (!isPermanentReplyError(error)) throw error;
              // e.g. the user blocked the bot (403) or the chat is gone (400).
              // Retrying would repeat forever and block every later update.
              log.warn(`Telegram rejected a reply (${error.code}); the update was skipped.`);
            }
          }
        }
        if (signal.aborted) return;
        agents.acknowledge(update.update_id);
        pending = null;
        offset = update.update_id + 1;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof AgentStoreError) throw error;
      if (error instanceof TelegramError && FATAL_CODES.includes(error.code)) throw error;
      log.warn(error instanceof TelegramError ? error.message : 'Polling failed; retrying without logging request data.');
      const seconds = error instanceof TelegramError ? error.retryAfter : 5;
      await wait(seconds * 1000, undefined, { signal }).catch(() => {});
    }
  }
}

// An unexpected error while handling one update skips that update rather than
// retrying it forever, which would stop every later message from being answered.
// Storage and Telegram errors still propagate: those stop or retry the batch.
async function safeRespond(respond, update, allowedUserIds, signal, log) {
  try {
    return await respond(update, allowedUserIds, signal);
  } catch (error) {
    if (signal.aborted || error instanceof AgentStoreError || error instanceof TelegramError) throw error;
    log.warn('An update could not be processed and was skipped.');
    return null;
  }
}
