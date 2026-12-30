/* global io, YT */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const DEFAULT_MS = 25 * 60 * 1000;
  const SUPPRESS_MS = 1200; // local media events inside this window are echoes of remote changes
  const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const CTRL_RE = /[\u0000-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/g;

  const params = new URLSearchParams(location.search);
  const roomFromUrl = (params.get('room') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);

  const st = {
    socket: null,
    room: roomFromUrl || 'love-cinema',
    nick: localStorage.getItem('cinema-nick') || '',
    me: null,
    joined: false,
    wantJoin: false,
    joinSentAt: 0,
    clockOffset: 0,
    playlist: [],
    media: { kind: 'none', url: '', id: '' }, // kind: none | mp4 | yt | frame | local | screen
    sync: { playing: false, time: 0, at: 0 },
    suppressUntil: 0,
    yt: null,
    ytApi: null,
    ytPlayerReady: false,
    ytPoll: null,
    ytLast: { time: 0, wall: 0, playing: false },
    stream: null,
    objectUrl: null,
    timer: { running: false, endAt: 0, remainingMs: DEFAULT_MS },
    notesFocused: false,
    notesDirty: false,
    pendingNotes: null,
    notesTimer: null,
  };

  // ---------- helpers ----------

  const serverNow = () => Date.now() + st.clockOffset;
  const suppressed = () => Date.now() < st.suppressUntil;
  const suppressLocal = () => { st.suppressUntil = Date.now() + SUPPRESS_MS; };
  const send = (ev, data) => { if (st.socket && st.joined) st.socket.emit(ev, data); };
  const notesKey = () => `cinema-notes-${st.room}`;

  function cleanText(s, max) {
    return String(s || '').replace(CTRL_RE, '').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  // Accepts a bare domain or a full http(s) URL. Returns a normalized href or null.
  function normalizeUrl(raw) {
    let s = String(raw || '').trim();
    if (!s || s.length > 2000) return null;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
    let u;
    try { u = new URL(s); } catch { return null; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.href;
  }

  function classify(href) {
    const u = new URL(href);
    const host = u.hostname.replace(/^(www|m)\./, '');
    let id = null;
    if (host === 'youtu.be') {
      id = u.pathname.split('/')[1] || null;
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (u.pathname === '/watch') {
        id = u.searchParams.get('v');
      } else {
        const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
        if (m) id = m[1];
      }
    }
    if (id && YT_ID_RE.test(id)) return { kind: 'yt', id };
    if (/\.(mp4|webm|ogg)$/i.test(u.pathname)) return { kind: 'mp4', id: '' };
    return { kind: 'frame', id: '' };
  }

  function icon(name, cls = 'ic') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  let toastTimer = null;
  function toast(text) {
    const el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  }

  function notice(text, href) {
    $('noticeText').textContent = text;
    const link = $('noticeLink');
    if (href) {
      link.href = href;
      link.hidden = false;
    } else {
      link.removeAttribute('href');
      link.hidden = true;
    }
    $('notice').hidden = false;
  }

  function hideNotice() { $('notice').hidden = true; }

  function setConn(on, text) {
    $('connDot').className = `dot ${on ? 'dot-on' : 'dot-off'}`;
    $('connText').textContent = text;
  }

  // ---------- theme, nickname, invite ----------

  function applyTheme(name) {
    document.documentElement.dataset.theme = name;
    $('themeIcon').setAttribute('href', name === 'dark' ? '#i-sun' : '#i-moon');
  }

  function renderNick() {
    $('nickLabel').textContent = st.nick || 'اسمك';
  }

  function inviteUrl() {
    const u = new URL(location.href);
    u.search = '';
    u.hash = '';
    u.searchParams.set('room', st.room);
    return u.href;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
      return ok;
    }
  }

  function openJoin(allowCancel) {
    $('nickInput').value = st.nick;
    $('joinCancel').hidden = !allowCancel;
    const dlg = $('joinDialog');
    if (!dlg.open) dlg.showModal();
    $('nickInput').focus();
  }

  function joinRoom() {
    st.joinSentAt = Date.now();
    st.socket.emit('join-room', { room: st.room, nickname: st.nick });
  }

  // ---------- chat, users, playlist, timer ----------

  function addChat(m) {
    const log = $('chatLog');
    const item = document.createElement('div');
    if (m.kind === 'system') {
      item.className = 'msg system';
      item.textContent = m.text;
    } else {
      item.className = `msg${m.sid && m.sid === st.me ? ' mine' : ''}`;
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = m.nick || 'ضيف';
      const body = document.createElement('span');
      body.className = 'body';
      body.textContent = m.text;
      item.append(who, body);
    }
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.append(item);
    while (log.childElementCount > 200) log.firstElementChild.remove();
    if (nearBottom || (m.sid && m.sid === st.me)) log.scrollTop = log.scrollHeight;
  }

  function renderUsers(users) {
    const list = $('memberList');
    list.replaceChildren();
    for (const u of users) {
      const li = document.createElement('li');
      const av = document.createElement('span');
      av.className = 'avatar';
      av.textContent = (u.nick || '?').charAt(0);
      const name = document.createElement('span');
      name.textContent = u.nick || 'ضيف';
      li.append(av, name);
      if (u.id === st.me) {
        const tag = document.createElement('span');
        tag.className = 'you-tag';
        tag.textContent = '(أنت)';
        li.append(tag);
      }
      list.append(li);
    }
    $('onlineCount').textContent = String(users.length);
  }

  function renderQueue() {
    const list = $('queueList');
    list.replaceChildren();
    if (!st.playlist.length) {
      const li = document.createElement('li');
      li.className = 'hint-item';
      li.textContent = 'القائمة فاضية. ضيف أول فيديو من فوق.';
      list.append(li);
      return;
    }
    for (const item of st.playlist) {
      const li = document.createElement('li');
      if (item.url === st.media.url) li.classList.add('item-current');

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'play-item';
      const url = document.createElement('span');
      url.className = 'item-url';
      url.textContent = item.url;
      const by = document.createElement('span');
      by.className = 'item-by';
      by.textContent = `أضافه ${item.by || 'حد'}`;
      openBtn.append(url, by);
      openBtn.addEventListener('click', () => send('load-video', { url: item.url }));

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'icon-btn';
      rm.setAttribute('aria-label', 'امسح من القائمة');
      rm.append(icon('trash'));
      rm.addEventListener('click', () => send('playlist-remove', { id: item.id }));

      li.append(openBtn, rm);
      list.append(li);
    }
  }

  function timerLeft() {
    const t = st.timer;
    return t.running ? Math.max(0, t.endAt - serverNow()) : t.remainingMs;
  }

  function renderTimer() {
    const left = timerLeft();
    const total = Math.ceil(left / 1000);
    const mm = String(Math.floor(total / 60)).padStart(2, '0');
    const ss = String(total % 60).padStart(2, '0');
    $('timerDisplay').textContent = `${mm}:${ss}`;
    $('timerDisplay').classList.toggle('done', left === 0);
    $('timerToggleIcon').setAttribute('href', st.timer.running ? '#i-pause' : '#i-play');
    $('timerToggleText').textContent = st.timer.running ? 'وقّف' : 'ابدأ';
  }

  function setTimerState(t) {
    st.timer = {
      running: !!t.running,
      endAt: t.endAt || 0,
      remainingMs: typeof t.remainingMs === 'number' ? t.remainingMs : DEFAULT_MS,
    };
    renderTimer();
  }

  // ---------- notes ----------

  const notesEl = $('notesArea');
  notesEl.maxLength = 20000;

  function flushNotes() {
    clearTimeout(st.notesTimer);
    st.notesTimer = null;
    if (!st.notesDirty || !st.joined) return;
    st.notesDirty = false;
    send('notes-update', { text: notesEl.value });
    try { localStorage.removeItem(notesKey()); } catch { /* storage may be blocked */ }
  }

  function setNotes(text) {
    if (st.notesDirty) return; // never overwrite text the member has not sent yet
    if (st.notesFocused) {
      st.pendingNotes = text;
      return;
    }
    notesEl.value = text;
  }

  notesEl.addEventListener('focus', () => { st.notesFocused = true; });
  notesEl.addEventListener('blur', () => {
    const hadDirty = st.notesDirty;
    flushNotes();
    st.notesFocused = false;
    if (!hadDirty && st.pendingNotes !== null) notesEl.value = st.pendingNotes;
    st.pendingNotes = null;
  });
  notesEl.addEventListener('input', () => {
    st.notesDirty = true;
    try { localStorage.setItem(notesKey(), notesEl.value); } catch { /* storage may be blocked */ }
    clearTimeout(st.notesTimer);
    st.notesTimer = setTimeout(flushNotes, 300);
  });

  // ---------- media: mp4 / local file / screen ----------

  function showOnly(id) {
    for (const el of [$('videoPlayer'), $('ytWrap'), $('articleFrame')]) {
      el.hidden = el.id !== id;
    }
    $('emptyState').hidden = id !== null;
  }

  function teardownMedia() {
    st.media = { kind: 'none', url: '', id: '' };
    stopYt();
    const v = $('videoPlayer');
    v.pause();
    v.srcObject = null;
    v.removeAttribute('src');
    v.load();
    if (st.objectUrl) {
      URL.revokeObjectURL(st.objectUrl);
      st.objectUrl = null;
    }
    if (st.stream) {
      st.stream.getTracks().forEach((t) => t.stop());
      st.stream = null;
    }
    $('articleFrame').src = 'about:blank';
    $('stopShareBtn').hidden = true;
    $('shareBtn').hidden = false;
    hideNotice();
    showOnly(null);
  }

  function localDriven() {
    return st.joined && st.media.kind === 'mp4' && !suppressed();
  }

  const video = $('videoPlayer');
  video.addEventListener('play', () => {
    if (localDriven()) send('play', { time: video.currentTime });
  });
  video.addEventListener('pause', () => {
    if (localDriven() && !video.ended) send('pause', { time: video.currentTime });
  });
  video.addEventListener('seeked', () => {
    if (localDriven()) send('seek', { time: video.currentTime, playing: !video.paused });
  });

  function applyMp4() {
    if (video.readyState < 1) return; // metadata not ready; applied on loadedmetadata
    const target = targetTime();
    suppressLocal();
    if (Math.abs(video.currentTime - target) > 0.5) {
      try { video.currentTime = target; } catch { /* not seekable yet */ }
    }
    if (st.sync.playing) {
      video.play().catch(() => notice('المتصفح منع التشغيل التلقائي. اضغط تشغيل على الفيديو.'));
    } else {
      video.pause();
    }
  }

  // ---------- media: YouTube ----------

  function ensureYT() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (st.ytApi) return st.ytApi;
    st.ytApi = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 12000);
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        clearTimeout(timer);
        if (typeof prev === 'function') prev();
        resolve();
      };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.async = true;
      s.onerror = () => {
        clearTimeout(timer);
        reject(new Error('load'));
      };
      document.head.append(s);
    });
    st.ytApi.catch(() => { st.ytApi = null; });
    return st.ytApi;
  }

  function stopYt() {
    clearInterval(st.ytPoll);
    st.ytPoll = null;
    st.ytPlayerReady = false;
    if (st.yt) {
      try { st.yt.destroy(); } catch { /* already gone */ }
      st.yt = null;
    }
    $('ytWrap').replaceChildren();
  }

  function applyYt() {
    if (!st.yt || !st.ytPlayerReady) return;
    const target = targetTime();
    suppressLocal();
    if (Math.abs(st.yt.getCurrentTime() - target) > 0.5) st.yt.seekTo(target, true);
    if (st.sync.playing) st.yt.playVideo();
    else st.yt.pauseVideo();
  }

  function onYtState(e) {
    const S = YT.PlayerState;
    const t = st.yt.getCurrentTime();
    if (st.media.kind === 'yt' && !suppressed()) {
      if (e.data === S.PLAYING) send('play', { time: t });
      else if (e.data === S.PAUSED) send('pause', { time: t });
    }
    st.ytLast = { time: t, wall: Date.now(), playing: e.data === S.PLAYING };
  }

  function startYtPoll() {
    clearInterval(st.ytPoll);
    st.ytPoll = setInterval(() => {
      if (!st.yt || !st.ytPlayerReady) return;
      const state = st.yt.getPlayerState();
      const t = st.yt.getCurrentTime();
      const now = Date.now();
      const last = st.ytLast;
      // Seek detection only while playing or paused; buffering would look like a seek.
      if (state === 1 || state === 2) {
        const expected = last.time + (last.playing ? (now - last.wall) / 1000 : 0);
        if (Math.abs(t - expected) > 2 && !suppressed() && st.media.kind === 'yt') {
          send('seek', { time: t, playing: state === 1 });
        }
      }
      st.ytLast = { time: t, wall: now, playing: state === 1 };
    }, 1000);
  }

  async function loadYouTube(id, url) {
    showOnly('ytWrap');
    try {
      await ensureYT();
    } catch {
      if (st.media.url === url) notice('ما قدرناش نحمّل مشغّل يوتيوب دلوقتي. افتح الفيديو في تاب جديد.', url);
      return;
    }
    if (st.media.url !== url) return; // another video was opened meanwhile
    const wrap = $('ytWrap');
    wrap.replaceChildren();
    const holder = document.createElement('div');
    wrap.append(holder);
    st.yt = new YT.Player(holder, {
      width: '100%',
      height: '100%',
      videoId: id,
      playerVars: { rel: 0, playsinline: 1, origin: location.origin },
      events: {
        onReady: () => {
          st.ytPlayerReady = true;
          startYtPoll();
          applyYt();
        },
        onStateChange: onYtState,
        onError: () => notice('يوتيوب مش راضي يشغّل الفيديو ده.', url),
      },
    });
  }

  // ---------- media: pages, routing ----------

  function loadMedia(url) {
    teardownMedia();
    const info = classify(url);
    st.media = { kind: info.kind, url, id: info.id };
    if (info.kind === 'mp4') {
      showOnly('videoPlayer');
      video.addEventListener('loadedmetadata', () => applySync(), { once: true });
      video.src = url;
    } else if (info.kind === 'yt') {
      loadYouTube(info.id, url);
    } else {
      showOnly('articleFrame');
      $('articleFrame').src = url;
      notice('لو الصفحة مش بتظهر، الموقع ده بيمنع العرض جوه الصالة. افتحها في تاب جديد.', url);
    }
    renderQueue();
  }

  function targetTime() {
    const s = st.sync;
    return s.time + (s.playing ? (serverNow() - s.at) / 1000 : 0);
  }

  function applySync() {
    if (st.media.kind === 'mp4') applyMp4();
    else if (st.media.kind === 'yt') applyYt();
  }

  function onRemotePlayback(d) {
    st.sync = { playing: !!d.playing, time: Number(d.time) || 0, at: Number(d.at) || serverNow() };
    applySync();
  }

  // ---------- local file and screen share (never synced) ----------

  $('fileInput').addEventListener('change', () => {
    const file = $('fileInput').files[0];
    $('fileInput').value = '';
    if (!file) return;
    teardownMedia();
    st.objectUrl = URL.createObjectURL(file);
    st.media = { kind: 'local', url: '', id: '' };
    showOnly('videoPlayer');
    video.src = st.objectUrl;
    notice('الفيديو ده على جهازك بس. الناس التانية ما هيشوفوهوش.');
  });

  async function startShare() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      toast('المتصفح ده مش بيدعم شير الشاشة.');
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    } catch {
      toast('الشير اتلغى.');
      return;
    }
    teardownMedia();
    st.stream = stream;
    st.media = { kind: 'screen', url: '', id: '' };
    showOnly('videoPlayer');
    video.srcObject = stream;
    video.muted = true;
    video.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    if (track) track.addEventListener('ended', () => teardownMedia());
    $('shareBtn').hidden = true;
    $('stopShareBtn').hidden = false;
    notice('الشير ده على شاشتك بس. الناس التانية ما هيشوفوهوش.');
  }

  $('shareBtn').addEventListener('click', startShare);
  $('stopShareBtn').addEventListener('click', () => teardownMedia());

  // ---------- server events ----------

  function onRoomState(s) {
    const rejoin = st.joined; // same room, only the nickname changed
    const rtt = st.joinSentAt ? Date.now() - st.joinSentAt : 0;
    st.clockOffset = s.serverNow - (Date.now() - rtt / 2);
    st.joined = true;
    st.me = s.you;
    st.wantJoin = true;
    $('joinDialog').close();
    setConn(true, 'متصل');

    renderUsers(s.users);
    $('chatLog').replaceChildren();
    s.chat.forEach(addChat);
    st.playlist = s.playlist || [];
    setTimerState(s.timer);

    if (!rejoin) {
      // Unsent notes from a dropped connection go back up; otherwise take the room's notes.
      let backup = null;
      try { backup = localStorage.getItem(notesKey()); } catch { backup = null; }
      if (backup !== null) {
        notesEl.value = backup;
        st.notesDirty = true;
        flushNotes();
      } else {
        setNotes(s.notes);
      }
    } else {
      setNotes(s.notes);
    }

    st.sync = { playing: s.playback.playing, time: s.playback.time, at: s.playback.at };
    if (s.video) {
      if (!rejoin || st.media.url !== s.video.url) loadMedia(s.video.url);
      else applySync();
    } else if (!rejoin) {
      teardownMedia();
    }
    renderQueue();
  }

  function onConnect() {
    setConn(true, 'متصل');
    if (st.wantJoin && st.nick) joinRoom();
  }

  function bindSocket() {
    const sock = st.socket;
    sock.on('connect', onConnect);
    sock.on('disconnect', () => {
      st.joined = false;
      setConn(false, 'انقطع الاتصال، بنحاول نرجّعك...');
    });
    sock.on('connect_error', () => setConn(false, 'مش قادرين نوصل للصالة دلوقتي...'));
    sock.on('room-state', onRoomState);
    sock.on('app-error', (d) => toast((d && d.message) || 'حصلت مشكلة بسيطة.'));
    sock.on('users', (d) => renderUsers((d && d.users) || []));
    sock.on('chat-message', addChat);
    sock.on('video-loaded', (d) => {
      st.sync = { playing: false, time: 0, at: Number(d.at) || serverNow() };
      loadMedia(d.url);
      if (d.sid !== st.me) toast(`${d.by || 'حد'} فتح فيديو جديد`);
    });
    sock.on('play', onRemotePlayback);
    sock.on('pause', onRemotePlayback);
    sock.on('seek', onRemotePlayback);
    sock.on('notes-update', (d) => setNotes(String((d && d.text) || '')));
    sock.on('timer-state', (t) => {
      setTimerState(t);
      if (t.finished) toast('الوقت خلص! خد بريك.');
    });
    sock.on('playlist', (list) => {
      st.playlist = Array.isArray(list) ? list : [];
      renderQueue();
    });
    sock.on('reaction', (d) => floatEmoji(d.emoji));
  }

  function floatEmoji(emoji) {
    const el = document.createElement('span');
    el.className = 'float-emoji';
    el.textContent = emoji;
    el.style.setProperty('--x', `${10 + Math.random() * 75}%`);
    $('reactLayer').append(el);
    setTimeout(() => el.remove(), 2500);
  }

  // ---------- UI bindings ----------

  $('sourceForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = normalizeUrl($('urlInput').value);
    if (!url) {
      toast('الرابط مش مظبوط. اكتب رابط كامل زي https://...');
      return;
    }
    if (!st.joined) {
      toast('استنى لحد ما تدخل الصالة.');
      return;
    }
    send('load-video', { url });
    $('urlInput').value = '';
  });

  $('queueForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = normalizeUrl($('queueInput').value);
    if (!url) {
      toast('الرابط مش مظبوط.');
      return;
    }
    if (!st.joined) {
      toast('استنى لحد ما تدخل الصالة.');
      return;
    }
    send('playlist-add', { url });
    $('queueInput').value = '';
  });

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('msgInput');
    const text = cleanText(input.value, 500);
    if (!text) return;
    if (!st.joined) {
      toast('استنى لحد ما تدخل الصالة.');
      return;
    }
    send('chat-message', { text });
    input.value = '';
  });

  $('timerToggle').addEventListener('click', () => {
    send('timer-action', { action: st.timer.running ? 'pause' : 'start' });
  });
  $('timerReset').addEventListener('click', () => send('timer-action', { action: 'reset' }));

  document.querySelectorAll('.react-btn').forEach((btn) => {
    btn.addEventListener('click', () => send('reaction', { emoji: btn.dataset.emoji }));
  });

  $('copyInviteBtn').addEventListener('click', async () => {
    const link = inviteUrl();
    if (await copyText(link)) toast('اتنسخ رابط الدعوة');
    else notice('انسخ الرابط ده بإيدك:', link);
  });

  $('nickBtn').addEventListener('click', () => openJoin(st.joined));

  $('themeBtn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { localStorage.setItem('cinema-theme', next); } catch { /* storage may be blocked */ }
  });

  const joinDialog = $('joinDialog');
  joinDialog.addEventListener('cancel', (e) => {
    if (!st.joined) e.preventDefault(); // must pick a name before entering
  });
  $('joinCancel').addEventListener('click', () => joinDialog.close());
  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const nick = cleanText($('nickInput').value, 30);
    if (!nick) return;
    st.nick = nick;
    try { localStorage.setItem('cinema-nick', nick); } catch { /* storage may be blocked */ }
    renderNick();
    st.wantJoin = true;
    joinDialog.close();
    if (st.socket.connected) joinRoom();
  });

  // Tabs: arrow keys move between tabs (RTL: left arrow goes to the next tab).
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  function selectTab(tab) {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    }
    tab.focus();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (e) => {
      let next = null;
      if (e.key === 'ArrowLeft') next = (i + 1) % tabs.length;
      else if (e.key === 'ArrowRight') next = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      if (next !== null) {
        e.preventDefault();
        selectTab(tabs[next]);
      }
    });
  });

  // ---------- start ----------

  setInterval(renderTimer, 250);

  function init() {
    applyTheme(localStorage.getItem('cinema-theme') === 'light' ? 'light' : 'dark');
    $('roomChip').textContent = st.room;
    renderNick();
    renderQueue();
    renderTimer();
    st.socket = io({ reconnectionDelayMax: 5000 });
    bindSocket();
    if (st.nick) {
      st.wantJoin = true;
    } else {
      openJoin(false);
    }
  }

  init();
})();
