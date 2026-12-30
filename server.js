'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const ROOM_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const LIMITS = { nick: 30, chat: 500, notes: 20000, url: 2000, playlist: 50, users: 30, history: 100 };
const DEFAULT_TIMER_MS = 25 * 60 * 1000;
const MAX_MEDIA_TIME_S = 60 * 60 * 24 * 10;
const REACTIONS = new Set(['❤️', '😂', '🍿', '💡', '🔥']);
const RATE = { capacity: 40, perSecond: 5 }; // token bucket per socket
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const NOT_IN_ROOM = 'لازم تدخل الصالة الأول.';

// Control characters and bidi overrides/isolates (keeps tab, LF, CR)
const CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/g;

function sanitizeRoomId(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  return ROOM_RE.test(id) ? id : null;
}

// Single-line text: strips control chars, collapses whitespace, trims, caps length. Returns '' if empty.
function cleanLine(raw, max) {
  if (typeof raw !== 'string') return '';
  return raw.replace(CTRL_RE, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Multi-line text for notes. Returns null when not a string or too long.
function cleanNotes(raw) {
  if (typeof raw !== 'string' || raw.length > LIMITS.notes) return null;
  return raw.replace(CTRL_RE, '');
}

// Only http(s) URLs without credentials. Returns the normalized href or null.
function validUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > LIMITS.url) return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
  return u.href;
}

function validTime(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_MEDIA_TIME_S) return null;
  return Math.round(v * 1000) / 1000;
}

function defaultNick() {
  return `ضيف ${100 + Math.floor(Math.random() * 900)}`;
}

function createApp() {
  const rooms = new Map();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: '1h' }));
  app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 200 * 1024, pingInterval: 25000, pingTimeout: 20000 });

  function getRoom(id) {
    let room = rooms.get(id);
    if (!room) {
      const now = Date.now();
      room = {
        id,
        users: new Map(), // socketId -> { nick }
        seq: 0,
        video: null, // { url, by, at }
        playback: { playing: false, time: 0, at: now }, // time is the position at `at`
        timer: { running: false, remainingMs: DEFAULT_TIMER_MS, endAt: 0 },
        timerHandle: null,
        notes: '',
        chat: [], // last LIMITS.history messages (chat and system notices)
        playlist: [], // { id, url, by }
        cleanup: null,
      };
      rooms.set(id, room);
    }
    clearTimeout(room.cleanup);
    room.cleanup = null;
    return room;
  }

  function scheduleCleanup(room) {
    clearTimeout(room.cleanup);
    room.cleanup = setTimeout(() => {
      if (room.users.size === 0) {
        clearTimeout(room.timerHandle);
        rooms.delete(room.id);
      }
    }, EMPTY_ROOM_TTL_MS);
    room.cleanup.unref();
  }

  function pushHistory(room, msg) {
    room.chat.push(msg);
    if (room.chat.length > LIMITS.history) room.chat.splice(0, room.chat.length - LIMITS.history);
  }

  function usersOf(room) {
    return [...room.users].map(([id, u]) => ({ id, nick: u.nick }));
  }

  function broadcastUsers(room) {
    io.to(room.id).emit('users', { users: usersOf(room) });
  }

  function notify(room, text, exceptSocket) {
    const msg = { id: ++room.seq, kind: 'system', text, at: Date.now() };
    pushHistory(room, msg);
    (exceptSocket ? exceptSocket.to(room.id) : io.to(room.id)).emit('chat-message', msg);
  }

  function timerPayload(room, extra = {}) {
    const t = room.timer;
    return {
      running: t.running,
      remainingMs: t.running ? Math.max(0, t.endAt - Date.now()) : t.remainingMs,
      endAt: t.endAt,
      duration: DEFAULT_TIMER_MS,
      at: Date.now(),
      ...extra,
    };
  }

  function snapshot(room, sid) {
    const pb = room.playback;
    return {
      room: room.id,
      you: sid,
      serverNow: Date.now(),
      users: usersOf(room),
      video: room.video ? { url: room.video.url, by: room.video.by } : null,
      playback: { playing: pb.playing, time: pb.time, at: pb.at },
      timer: timerPayload(room),
      notes: room.notes,
      chat: room.chat,
      playlist: room.playlist,
    };
  }

  function timerAction(room, action) {
    const t = room.timer;
    const now = Date.now();
    clearTimeout(room.timerHandle);
    room.timerHandle = null;

    if (action === 'start') {
      if (t.running) return;
      if (t.remainingMs <= 0) t.remainingMs = DEFAULT_TIMER_MS;
      t.running = true;
      t.endAt = now + t.remainingMs;
      room.timerHandle = setTimeout(() => {
        room.timer = { running: false, remainingMs: 0, endAt: 0 };
        room.timerHandle = null;
        io.to(room.id).emit('timer-state', timerPayload(room, { finished: true }));
      }, t.remainingMs);
    } else if (action === 'pause') {
      if (!t.running) return;
      t.remainingMs = Math.max(0, t.endAt - now);
      t.running = false;
      t.endAt = 0;
    } else if (action === 'reset') {
      t.running = false;
      t.endAt = 0;
      t.remainingMs = DEFAULT_TIMER_MS;
    } else {
      return;
    }
    io.to(room.id).emit('timer-state', timerPayload(room));
  }

  io.on('connection', (socket) => {
    const bucket = { tokens: RATE.capacity, last: Date.now(), warnedAt: 0 };
    socket.data.roomId = null;

    const fail = (message) => socket.emit('app-error', { message });

    // Per-socket rate limit: packets over the budget are dropped.
    socket.use((_packet, next) => {
      const now = Date.now();
      bucket.tokens = Math.min(RATE.capacity, bucket.tokens + ((now - bucket.last) / 1000) * RATE.perSecond);
      bucket.last = now;
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return next();
      }
      if (now - bucket.warnedAt > 2000) {
        bucket.warnedAt = now;
        fail('بطّي شوية، الرسايل كتير في وقت قصير.');
      }
      return undefined;
    });

    function currentRoom() {
      const room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
      return room && room.users.has(socket.id) ? room : null;
    }

    function myNick(room) {
      const u = room.users.get(socket.id);
      return u ? u.nick : '';
    }

    function leaveRoom() {
      const id = socket.data.roomId;
      if (!id) return;
      socket.data.roomId = null;
      socket.leave(id);
      const room = rooms.get(id);
      if (!room) return;
      const user = room.users.get(socket.id);
      room.users.delete(socket.id);
      if (user) {
        notify(room, `غادر ${user.nick}`);
        broadcastUsers(room);
      }
      if (room.users.size === 0) scheduleCleanup(room);
    }

    function setNick(room, nick) {
      const u = room.users.get(socket.id);
      if (!u || u.nick === nick) return;
      const old = u.nick;
      u.nick = nick;
      notify(room, `${old} غيّر اسمه إلى ${nick}`);
      broadcastUsers(room);
    }

    socket.on('join-room', (payload) => {
      const p = payload && typeof payload === 'object' ? payload : {};
      const roomId = sanitizeRoomId(p.room);
      if (!roomId) return fail('اسم الغرفة لازم يكون حروف إنجليزي وأرقام و - أو _ بس.');
      const nick = cleanLine(p.nickname, LIMITS.nick) || defaultNick();

      const current = currentRoom();
      if (current && current.id === roomId) {
        setNick(current, nick);
        return socket.emit('room-state', snapshot(current, socket.id));
      }

      leaveRoom();
      const room = getRoom(roomId);
      if (room.users.size >= LIMITS.users) return fail('الغرفة مليانة دلوقتي. جرّب بعد شوية.');

      socket.join(room.id);
      socket.data.roomId = room.id;
      room.users.set(socket.id, { nick });
      socket.emit('room-state', snapshot(room, socket.id));
      notify(room, `انضم ${nick}`, socket);
      broadcastUsers(room);
      return undefined;
    });

    socket.on('set-nickname', (payload) => {
      const room = currentRoom();
      if (!room) return fail(NOT_IN_ROOM);
      const nick = cleanLine(payload && payload.nickname, LIMITS.nick);
      if (!nick) return fail('اكتب اسم الأول.');
      return setNick(room, nick);
    });

    socket.on('load-video', (payload) => {
      const room = currentRoom();
      if (!room) return fail(NOT_IN_ROOM);
      const url = validUrl(payload && payload.url);
      if (!url) return fail('الرابط لازم يبدأ بـ http:// أو https://');
      const now = Date.now();
      room.video = { url, by: myNick(room), at: now };
      room.playback = { playing: false, time: 0, at: now };
      io.to(room.id).emit('video-loaded', { url, by: myNick(room), sid: socket.id, at: now });
      return undefined;
    });

    function playbackHandler(action) {
      return (payload) => {
        const room = currentRoom();
        if (!room) return fail(NOT_IN_ROOM);
        const p = payload && typeof payload === 'object' ? payload : {};
        const time = validTime(p.time);
        if (time === null) return undefined;
        if (!room.video) return fail('لسه ما فيش فيديو مفتوح في الصالة.');
        const now = Date.now();
        const pb = room.playback;
        pb.time = time;
        pb.at = now;
        if (action === 'play') pb.playing = true;
        else if (action === 'pause') pb.playing = false;
        else pb.playing = p.playing === true; // seek keeps the sender's play state
        socket.to(room.id).emit(action, { time, playing: pb.playing, at: now, by: myNick(room) });
        return undefined;
      };
    }
    socket.on('play', playbackHandler('play'));
    socket.on('pause', playbackHandler('pause'));
    socket.on('seek', playbackHandler('seek'));

    socket.on('chat-message', (payload) => {
      const room = currentRoom();
      if (!room) return fail(NOT_IN_ROOM);
      const raw = payload && payload.text;
      if (typeof raw !== 'string') return undefined;
      if (raw.length > LIMITS.chat) return fail('الرسالة طويلة. أقصى حاجة 500 حرف.');
      const text = cleanLine(raw, LIMITS.chat);
      if (!text) return undefined;
      const msg = { id: ++room.seq, kind: 'chat', sid: socket.id, nick: myNick(room), text, at: Date.now() };
      pushHistory(room, msg);
      io.to(room.id).emit('chat-message', msg);
      return undefined;
    });

    socket.on('notes-update', (payload) => {
      const room = currentRoom();
      if (!room) return fail(NOT_IN_ROOM);
      const text = cleanNotes(payload && payload.text);
      if (text === null) return fail('الملاحظات مش مقبولة. أقصى حاجة 20 ألف حرف.');
      room.notes = text;
      socket.to(room.id).emit('notes-update', { text, by: myNick(room) });
      return undefined;
    });

    socket.on('timer-action', (payload) => {
      const room = currentRoom();
      if (!room) return fail(NOT_IN_ROOM);
      timerAction(room, payload && payload.action);
      return undefined;
    });

    socket.on('reaction', (payload) => {
      const room = currentRoom();
      if (!room) return undefined;
      const emoji = payload && payload.emoji;
      if (typeof emoji !== 'string' || !REACTIONS.has(emoji)) return undefined;
      io.to(room.id).emit('reaction', { emoji, by: myNick(room) });
      return undefined;
    });

    socket.on('playlist-add', (payload) => {
      const room = currentRoom();
      if (!room) return fail(NOT_IN_ROOM);
      const url = validUrl(payload && payload.url);
      if (!url) return fail('الرابط لازم يبدأ بـ http:// أو https://');
      if (room.playlist.length >= LIMITS.playlist) return fail('القائمة وصلت للحد الأقصى (50 رابط).');
      room.playlist.push({ id: ++room.seq, url, by: myNick(room) });
      io.to(room.id).emit('playlist', room.playlist);
      return undefined;
    });

    socket.on('playlist-remove', (payload) => {
      const room = currentRoom();
      if (!room) return fail(NOT_IN_ROOM);
      const id = payload && payload.id;
      const idx = room.playlist.findIndex((item) => item.id === id);
      if (idx < 0) return undefined;
      room.playlist.splice(idx, 1);
      io.to(room.id).emit('playlist', room.playlist);
      return undefined;
    });

    socket.on('disconnect', () => leaveRoom());
  });

  return { server, io, rooms };
}

module.exports = { createApp, sanitizeRoomId, cleanLine, cleanNotes, validUrl, validTime };

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const { server } = createApp();
  server.listen(PORT, () => {
    console.log(`Cinema room listening on http://localhost:${PORT}`);
  });
}
