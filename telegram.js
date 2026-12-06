'use strict';
/* Telegram Bot API: sending messages and files, and reading updates by long polling (no webhook to set up).
   The bot token never leaves the server: file links that contain it are downloaded here, never shown to anyone. */
const TG_API = (process.env.TG_API || 'https://api.telegram.org').replace(/\/+$/, '');
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const state = {name: '', running: false};

const call = async (method, params) => {
  if (!BOT_TOKEN) throw Object.assign(new Error('BOT_TOKEN is not set'), {code: 0});
  const r = await fetch(TG_API + '/bot' + BOT_TOKEN + '/' + method, {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(params || {}), signal: AbortSignal.timeout(75e3)});
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw Object.assign(new Error(method + ': ' + (j.description || 'HTTP ' + r.status)), {code: j.error_code || r.status});
  return j.result;
};

const callForm = async (method, form) => {
  const r = await fetch(TG_API + '/bot' + BOT_TOKEN + '/' + method, {method: 'POST', body: form, signal: AbortSignal.timeout(120e3)});
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw Object.assign(new Error(method + ': ' + (j.description || 'HTTP ' + r.status)), {code: j.error_code || r.status});
  return j.result;
};

/* downloads a file the bot can see (by file_id) */
const download = async (fileId, maxBytes = 50e6) => {
  const f = await call('getFile', {file_id: fileId});
  const r = await fetch(TG_API + '/file/bot' + BOT_TOKEN + '/' + f.file_path, {signal: AbortSignal.timeout(120e3)});
  if (!r.ok) throw new Error('download: HTTP ' + r.status);
  const b = Buffer.from(await r.arrayBuffer());
  if (b.length > maxBytes) throw new Error('download: file too big');
  return b;
};

const say = (chat, text, markup) => call('sendMessage', {chat_id: chat, text, link_preview_options: {is_disabled: true}, ...(markup ? {reply_markup: markup} : {})})
  .catch(e => { console.error('sendMessage failed: ' + e.message); return null; });

/* long polling; every update goes to the handler, one at a time */
const run = async handler => {
  if (!BOT_TOKEN) { console.warn('BOT_TOKEN is not set: Telegram sign-up and admin codes are off'); return; }
  for (let wait = 5e3; ; wait = Math.min(wait * 2, 5 * 6e4)) {
    try { state.name = (await call('getMe')).username; break; }
    catch (e) { console.error('Telegram bot is not ready (' + e.message + '), trying again'); await sleep(wait); }
  }
  await call('deleteWebhook').catch(() => {});
  call('setMyCommands', {commands: [{command: 'start', description: 'FRENZY-MARKET'}]}).catch(() => {});
  console.log('Telegram bot @' + state.name + ' is ready');
  state.running = true;
  let offset = 0;
  for (;;) {
    try {
      const ups = await call('getUpdates', {offset, timeout: 50, allowed_updates: ['message', 'callback_query']});
      for (const u of ups) { offset = u.update_id + 1; await handler(u).catch(e => console.error('update failed:', e)); }
    } catch (e) { console.error('getUpdates: ' + e.message); await sleep(e.code === 409 ? 15e3 : 3e3); }
  }
};

module.exports = {call, callForm, download, say, run, state, enabled: !!BOT_TOKEN, TG_API};
