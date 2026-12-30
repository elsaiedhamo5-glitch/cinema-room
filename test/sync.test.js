'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const {
  createApp,
  sanitizeRoomId,
  cleanLine,
  cleanNotes,
  validUrl,
  validTime,
} = require('../server.js');

let app;
let base;
const sockets = [];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client() {
  const s = connect(base, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}

// Resolves with the next event payload for `event` that matches `pred` (optional).
function next(s, event, pred = () => true, ms = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.off(event, handler);
      reject(new Error(`timed out waiting for ${event}`));
    }, ms);
    function handler(data) {
      if (!pred(data)) return;
      clearTimeout(timer);
      s.off(event, handler);
      resolve(data);
    }
    s.on(event, handler);
  });
}

// Waits for `ms` and reports whether `event` arrived in that time.
function receivedWithin(s, event, ms) {
  return new Promise((resolve) => {
    let got = false;
    const handler = () => { got = true; };
    s.on(event, handler);
    setTimeout(() => {
      s.off(event, handler);
      resolve(got);
    }, ms);
  });
}

function join(s, room, nickname) {
  const p = next(s, 'room-state');
  s.emit('join-room', { room, nickname });
  return p;
}

before(async () => {
  app = createApp();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  for (const s of sockets) s.disconnect();
  for (const room of app.rooms.values()) clearTimeout(room.timerHandle);
  await new Promise((resolve) => app.io.close(resolve));
});

// ---------- input helpers ----------

test('room ids are sanitized to letters, digits, dash and underscore', () => {
  assert.equal(sanitizeRoomId('love-cinema_1'), 'love-cinema_1');
  assert.equal(sanitizeRoomId('../../etc passwd'), 'etcpasswd');
  assert.equal(sanitizeRoomId('x'.repeat(60)).length, 40);
  assert.equal(sanitizeRoomId('!!!'), null);
  assert.equal(sanitizeRoomId(42), null);
});

test('only http and https URLs without credentials are accepted', () => {
  assert.equal(validUrl('https://example.com/a.mp4'), 'https://example.com/a.mp4');
  assert.equal(validUrl('http://example.com'), 'http://example.com/');
  assert.equal(validUrl('javascript:alert(1)'), null);
  assert.equal(validUrl('data:text/html,hi'), null);
  assert.equal(validUrl('https://user:pass@example.com/'), null);
  assert.equal(validUrl(`https://example.com/${'a'.repeat(2000)}`), null);
  assert.equal(validUrl(null), null);
});

test('text helpers strip control and bidi characters and cap length', () => {
  assert.equal(cleanLine('  hi ‮ there\u0007 ', 50), 'hi there');
  assert.equal(cleanLine('abcdef', 3), 'abc');
  assert.equal(cleanLine(undefined, 3), '');
  assert.equal(cleanNotes('a\tb\nc'), 'a\tb\nc');
  assert.equal(cleanNotes('x'.repeat(20001)), null);
  assert.equal(validTime(10.5), 10.5);
  assert.equal(validTime(-1), null);
  assert.equal(validTime(Infinity), null);
  assert.equal(validTime('10'), null);
});

// ---------- two clients and a late joiner ----------

test('two clients share playback, chat, notes, timer and playlist; late joiner gets full state', async () => {
  const ROOM = 'test-room';
  const a = await client();
  const b = await client();

  const aState = await join(a, ROOM, 'Ali');
  assert.equal(aState.you, a.id);
  assert.equal(aState.video, null);

  const joinNotice = next(a, 'chat-message', (m) => m.kind === 'system' && m.text.includes('Sara'));
  const bState = await join(b, ROOM, 'Sara');
  assert.equal(bState.users.length, 2);
  assert.equal((await joinNotice).kind, 'system');

  // Video load reaches both, including the sender.
  const videoA = next(a, 'video-loaded');
  const videoB = next(b, 'video-loaded');
  a.emit('load-video', { url: 'https://example.com/movie.mp4' });
  assert.equal((await videoB).url, 'https://example.com/movie.mp4');
  assert.equal((await videoA).url, 'https://example.com/movie.mp4');

  // Play at 10s reaches B only (sender is not echoed).
  const playB = next(b, 'play');
  a.emit('play', { time: 10 });
  const play = await playB;
  assert.equal(play.time, 10);
  assert.equal(play.playing, true);
  assert.equal(await receivedWithin(a, 'play', 150), false, 'sender must not get its own event back');

  // Pause at 12.5s.
  const pauseB = next(b, 'pause');
  a.emit('pause', { time: 12.5 });
  const pause = await pauseB;
  assert.equal(pause.time, 12.5);
  assert.equal(pause.playing, false);

  // Seek from B while paused keeps paused state.
  const seekA = next(a, 'seek');
  b.emit('seek', { time: 30, playing: false });
  assert.equal((await seekA).time, 30);

  // Chat reaches both, with nickname.
  const chatB = next(b, 'chat-message', (m) => m.kind === 'chat');
  a.emit('chat-message', { text: 'مرحبا  يا  جماعة' });
  const chat = await chatB;
  assert.equal(chat.text, 'مرحبا يا جماعة');
  assert.equal(chat.nick, 'Ali');

  // Notes reach the other client intact (including the newline).
  const notesB = next(b, 'notes-update');
  a.emit('notes-update', { text: 'سطر 1\nسطر 2' });
  assert.equal((await notesB).text, 'سطر 1\nسطر 2');

  // Timer start reaches both with an end timestamp.
  const timerB = next(b, 'timer-state', (t) => t.running === true);
  a.emit('timer-action', { action: 'start' });
  const timer = await timerB;
  assert.ok(timer.endAt > Date.now());
  assert.ok(timer.remainingMs > 24 * 60 * 1000);

  // Playlist add.
  const listB = next(b, 'playlist', (l) => l.length === 1);
  a.emit('playlist-add', { url: 'https://example.com/next.webm' });
  assert.equal((await listB)[0].url, 'https://example.com/next.webm');

  // Late joiner: state, timer, notes, chat, video, playback and playlist.
  const c = await client();
  const late = await join(c, ROOM, 'Omar');
  assert.equal(late.video.url, 'https://example.com/movie.mp4');
  assert.equal(late.playback.playing, false);
  assert.equal(late.playback.time, 30);
  assert.equal(late.notes, 'سطر 1\nسطر 2');
  assert.ok(late.chat.some((m) => m.text === 'مرحبا يا جماعة'));
  assert.equal(late.timer.running, true);
  assert.equal(late.timer.endAt, timer.endAt);
  assert.equal(late.playlist.length, 1);
  assert.equal(late.users.length, 3);
  assert.ok(Math.abs(late.serverNow - Date.now()) < 5000);

  // Timer pause keeps the remaining time, reset restores full time.
  const pausedB = next(b, 'timer-state', (t) => t.running === false);
  a.emit('timer-action', { action: 'pause' });
  const paused = await pausedB;
  assert.ok(paused.remainingMs > 0 && paused.remainingMs <= 25 * 60 * 1000);
  const resetB = next(b, 'timer-state', (t) => t.running === false && t.remainingMs === 25 * 60 * 1000);
  a.emit('timer-action', { action: 'reset' });
  await resetB;

  // Disconnect sends a leave notice to the rest of the room.
  const leaveA = next(a, 'chat-message', (m) => m.kind === 'system' && m.text.includes('Sara'));
  b.disconnect();
  assert.equal((await leaveA).kind, 'system');
});

test('invalid input is rejected and not broadcast', async () => {
  const a = await client();
  const b = await client();
  await join(a, 'guard-room', 'Ali');
  await join(b, 'guard-room', 'Sara');

  const errA = next(a, 'app-error');
  const noVideoB = receivedWithin(b, 'video-loaded', 300);
  a.emit('load-video', { url: 'javascript:alert(1)' });
  assert.ok((await errA).message);
  assert.equal(await noVideoB, false);

  const fresh = await client();
  const badRoom = next(fresh, 'app-error');
  fresh.emit('join-room', { room: '!!!', nickname: 'X' });
  assert.ok((await badRoom).message);
});

test('actions outside a room are refused with a message', async () => {
  const s = await client();
  const err = next(s, 'app-error');
  s.emit('chat-message', { text: 'hello' });
  assert.ok((await err).message);
});

test('rate limit drops bursts and tells the sender to slow down', async () => {
  const s = await client();
  await join(s, 'rate-room', 'Speedy');

  let chats = 0;
  s.on('chat-message', (m) => { if (m.kind === 'chat') chats += 1; });
  const err = next(s, 'app-error', (e) => e.message.includes('بطّي'));
  for (let i = 0; i < 80; i += 1) s.emit('chat-message', { text: `m${i}` });
  await err;
  await wait(400);
  assert.ok(chats >= 30 && chats < 80, `got ${chats} chat messages`);
});
