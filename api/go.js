import crypto from 'node:crypto';

const memStore = (globalThis.__kayaMemStore ??= new Map());
let pgPool = globalThis.__kayaPgPool ?? null;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, max-age=0' }
  });
}

async function getPool() {
  if (!process.env.DATABASE_URL) return null;
  if (!pgPool) {
    const { default: pg } = await import('pg');
    pgPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 8, idleTimeoutMillis: 30000 });
    globalThis.__kayaPgPool = pgPool;
  }
  if (!globalThis.__kayaPgTableReady) {
    await pgPool.query(`CREATE TABLE IF NOT EXISTS kaya_store (k TEXT PRIMARY KEY, v JSONB NOT NULL, updated_at BIGINT NOT NULL)`);
    globalThis.__kayaPgTableReady = true;
  }
  return pgPool;
}

async function storeGet(key) {
  const pool = await getPool();
  if (pool) {
    const res = await pool.query('SELECT v FROM kaya_store WHERE k = $1', [key]);
    return res.rows[0]?.v ?? null;
  }
  const entry = memStore.get(key);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > 24 * 60 * 60 * 1000 && !key.startsWith('user:')) { memStore.delete(key); return null; }
  return entry.v;
}

async function storeSet(key, value) {
  const now = Date.now();
  const pool = await getPool();
  if (pool) {
    await pgPool.query(
      `INSERT INTO kaya_store (k, v, updated_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at`,
      [key, JSON.stringify(value), now]
    );
    return;
  }
  memStore.set(key, { v: value, updatedAt: now });
}

async function listUsers(limit = 25) {
  const pool = await getPool();
  if (pool) {
    const res = await pool.query(`SELECT v FROM kaya_store WHERE k LIKE 'user:%' ORDER BY COALESCE((v->>'gor')::int, 920) DESC LIMIT $1`, [limit]);
    return res.rows.map(r => sanitizeUser(r.v));
  }
  const users = [];
  for (const [k, entry] of memStore.entries()) if (k.startsWith('user:')) users.push(sanitizeUser(entry.v));
  return users.sort((a, b) => (b.gor || 0) - (a.gor || 0)).slice(0, limit);
}

async function updateActiveIndex(room) {
  const idx = (await storeGet('active_rooms_idx')) || [];
  const filtered = idx.filter(r => r.roomId !== room.roomId && Date.now() - r.updatedAt < 45 * 60 * 1000);
  if (room.phase !== 'finished') {
    filtered.unshift({
      roomId: room.roomId,
      status: room.status,
      size: room.size,
      movesCount: room.moves.length,
      p1: room.players[1]?.name || 'Host',
      p2: room.players[2]?.name || 'Waiting...',
      p1User: room.players[1]?.username || '',
      p2User: room.players[2]?.username || '',
      updatedAt: Date.now()
    });
  }
  await storeSet('active_rooms_idx', filtered.slice(0, 25));
}

function hashPassword(pw, salt = crypto.randomBytes(8).toString('hex')) {
  return `${salt}:${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [salt, orig] = String(stored || '').split(':');
  if (!salt || !orig) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(String(pw), salt, 32), Buffer.from(orig, 'hex'));
}
function sanitizeUser(u) { if (!u) return null; const { passwordHash, ...pub } = u; return pub; }

function getHandicapPoints(size, handicap) {
  if (!handicap || handicap < 2) return [];
  const pts = size === 9 ? [[6,2],[2,6],[6,6],[2,2],[4,4],[2,4],[6,4],[4,2],[4,6]]
    : size === 13 ? [[9,3],[3,9],[9,9],[3,3],[6,6],[3,6],[9,6],[6,3],[6,9]]
    : [[15,3],[3,15],[15,15],[3,3],[9,9],[3,9],[15,9],[9,3],[9,15]];
  const map = { 2:[0,1],3:[0,1,2],4:[0,1,2,3],5:[0,1,2,3,4],6:[0,1,2,3,5,6],7:[0,1,2,3,4,5,6],8:[0,1,2,3,5,6,7,8],9:[0,1,2,3,4,5,6,7,8] };
  return (map[Math.min(9, handicap)] || []).map(i => pts[i][1] * size + pts[i][0]);
}

function neighbors(idx, size) {
  const x = idx % size, y = Math.floor(idx / size), res = [];
  if (x > 0) res.push(idx - 1); if (x < size - 1) res.push(idx + 1);
  if (y > 0) res.push(idx - size); if (y < size - 1) res.push(idx + size);
  return res;
}

function getGroup(board, size, idx) {
  const color = board[idx]; if (!color) return { stones: [], liberties: [] };
  const visited = new Set([idx]), libSet = new Set(), queue = [idx], stones = [];
  while (queue.length) {
    const curr = queue.pop(); stones.push(curr);
    for (const n of neighbors(curr, size)) {
      if (board[n] === 0) libSet.add(n);
      else if (board[n] === color && !visited.has(n)) { visited.add(n); queue.push(n); }
    }
  }
  return { stones, liberties: Array.from(libSet) };
}

function computeJapaneseScore(room) {
  const clean = [...room.board], deadSet = new Set(room.deadStones || []);
  let deadB = 0, deadW = 0;
  for (const s of deadSet) { if (clean[s] === 1) deadB++; if (clean[s] === 2) deadW++; clean[s] = 0; }
  const visited = new Set(); let terrB = 0, terrW = 0;
  for (let i = 0; i < clean.length; i++) if (clean[i] === 0 && !visited.has(i)) {
    const q = [i], region = []; visited.add(i); let tb = false, tw = false;
    while (q.length) {
      const c = q.pop(); region.push(c);
      for (const n of neighbors(c, room.size)) {
        if (clean[n] === 1) tb = true; else if (clean[n] === 2) tw = true;
        else if (!visited.has(n)) { visited.add(n); q.push(n); }
      }
    }
    if (tb && !tw) terrB += region.length; else if (tw && !tb) terrW += region.length;
  }
  const blackTotal = terrB + room.captures[1] + deadW, whiteTotal = terrW + room.captures[2] + deadB + room.komi;
  return { terrB, terrW, blackTotal, whiteTotal, winner: blackTotal > whiteTotal ? 1 : 2, margin: Math.abs(blackTotal - whiteTotal) };
}

function calcGoRDelta(rA, rB, scoreA) {
  const k = rA < 1200 ? 45 : rA < 2000 ? 32 : 20;
  return Math.round(k * (scoreA - 1 / (1 + Math.pow(10, (rB - rA) / 400))));
}

function finishRoom(room, winner, reason) {
  if (room.phase === 'finished') return;
  room.phase = 'finished'; room.resultReason = reason; room.winner = winner;
  const s1 = winner === 1 ? 1 : 0;
  room.ratingDelta = { 1: calcGoRDelta(room.players[1].gor, room.players[2].gor, s1), 2: calcGoRDelta(room.players[2].gor, room.players[1].gor, 1 - s1) };
  room.version++;
}

function advanceClock(room) {
  if (room.phase !== 'play') { room.lastTick = Date.now(); return false; }
  const now = Date.now(), dt = Math.max(0, now - room.lastTick); room.lastTick = now;
  const c = room.clocks[room.turn]; if (!c) return false;
  if (c.mainMs > 0) {
    if (dt <= c.mainMs) c.mainMs -= dt;
    else { const ov = dt - c.mainMs; c.mainMs = 0; c.byoCurrentMs = c.byoSec * 1000 - ov; }
  } else c.byoCurrentMs = (c.byoCurrentMs ?? c.byoSec * 1000) - dt;
  while (c.mainMs === 0 && c.byoCurrentMs <= 0 && c.byoPeriods > 0) { c.byoPeriods--; if (c.byoPeriods > 0) c.byoCurrentMs += c.byoSec * 1000; }
  if (c.mainMs === 0 && c.byoPeriods <= 0) { const w = room.turn === 1 ? 2 : 1; finishRoom(room, w, `${w === 1 ? 'B' : 'W'}+Time`); return true; }
  return false;
}

function createRoomObject(roomId, size, minutes, byoSec, p1, p2, status = 'active', handicap = 0, fixedOrder = false) {
  const randomize = fixedOrder ? false : Math.random() < 0.5;
  const black = randomize ? p1 : p2, white = randomize ? p2 : p1;
  const ms = minutes * 60 * 1000, hc = Number(handicap) || 0, board = new Array(size * size).fill(0);
  if (hc >= 2) for (const pt of getHandicapPoints(size, hc)) board[pt] = 1;
  return {
    roomId, status, size, handicap: hc, komi: hc >= 2 ? 0.5 : 6.5, board, turn: hc >= 2 ? 2 : 1,
    captures: { 1: 0, 2: 0 }, koPoint: -1, consecutivePasses: 0, phase: status === 'waiting' ? 'waiting' : 'play',
    moves: [], deadStones: [], scoringAccepted: { 1: false, 2: false },
    players: { 1: { ...black, color: 1 }, 2: white ? { ...white, color: 2 } : null },
    clocks: { 1: { mainMs: ms, byoPeriods: 3, byoSec }, 2: { mainMs: ms, byoPeriods: 3, byoSec } },
    minutes, byoSec, chat: [], lastTick: Date.now(), version: 1, winner: null, resultReason: '', ratingDelta: null, rematchRoomId: ''
  };
}

function getPlayerColor(room, playerId) {
  if (room.players[1]?.playerId === playerId) return 1;
  if (room.players[2]?.playerId === playerId) return 2;
  return 0;
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || 'health';

    if (action === 'health') {
      return jsonResponse({ ok: true, storage: process.env.DATABASE_URL ? 'postgres' : 'memory', googleClientId: process.env.GOOGLE_CLIENT_ID || '' });
    }

    if (action === 'active_games') {
      const idx = (await storeGet('active_rooms_idx')) || [];
      return jsonResponse({ games: idx.filter(r => Date.now() - r.updatedAt < 35 * 60 * 1000) });
    }

    if (action === 'leaderboard') {
      const [users, idx] = await Promise.all([listUsers(25), storeGet('active_rooms_idx')]);
      return jsonResponse({ users, activeGames: (idx || []).filter(r => Date.now() - r.updatedAt < 35 * 60 * 1000) });
    }

    if (action === 'friends') {
      const uid = String(searchParams.get('uid') || '');
      if (!uid) return jsonResponse({ friends: [] });
      const [me, idx] = await Promise.all([storeGet(`user:${uid}`), storeGet('active_rooms_idx')]);
      const activeList = idx || [];
      const list = Array.isArray(me?.friends) ? me.friends : [];
      const resolved = [];
      for (const fName of list) {
        const u = await storeGet(`user:local:${fName}`);
        const live = activeList.find(g => g.p1User === fName || g.p2User === fName || (u && (g.p1 === u.name || g.p2 === u.name)));
        resolved.push({
          username: fName,
          name: u?.name || fName,
          gor: u?.gor || 920,
          country: u?.country || '🇰🇬',
          wins: u?.wins || 0,
          losses: u?.losses || 0,
          liveRoomId: live?.roomId || ''
        });
      }
      return jsonResponse({ friends: resolved });
    }

    if (action === 'poll_challenges') {
      const uname = String(searchParams.get('username') || '').trim().toLowerCase();
      const pid = String(searchParams.get('playerId') || '');
      const incoming = uname ? await storeGet(`ch_in:${uname}`) : null;
      const acceptedRoomId = pid ? await storeGet(`ch_go:${pid}`) : null;
      let acceptedRoom = null;
      if (acceptedRoomId) {
        acceptedRoom = await storeGet(`room:${acceptedRoomId}`);
        await storeSet(`ch_go:${pid}`, null);
      }
      const validIncoming = (incoming && Date.now() - incoming.ts < 5 * 60 * 1000) ? incoming : null;
      return jsonResponse({ incoming: validIncoming, acceptedRoom });
    }

    if (action === 'state') {
      const roomId = (searchParams.get('roomId') || '').trim().toUpperCase();
      const since = Number(searchParams.get('since') || 0);
      const room = await storeGet(`room:${roomId}`);
      if (!room) return jsonResponse({ error: 'Room not found' }, 404);
      const timedOut = advanceClock(room);
      if (timedOut) { await storeSet(`room:${roomId}`, room); await updateActiveIndex(room); return jsonResponse({ room }); }
      if (since > 0 && room.version === since) return jsonResponse({ unchanged: true, clocks: room.clocks, phase: room.phase, status: room.status });
      return jsonResponse({ room });
    }

    return jsonResponse({ error: 'Unknown action' }, 400);
  } catch (err) {
    return jsonResponse({ error: err.message || 'Server error' }, 500);
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const { action } = body;

    if (action === 'auth_register') {
      const username = String(body.username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 20);
      const password = String(body.password || '');
      if (username.length < 3 || password.length < 4) return jsonResponse({ error: 'Username (3+) and password (4+) required.' }, 400);
      if (await storeGet(`user:local:${username}`)) return jsonResponse({ error: 'Username already taken.' }, 409);
      const user = {
        uid: `local:${username}`, provider: 'local', name: String(body.displayName || username).trim().slice(0, 18),
        username, email: '', avatarUrl: '', country: String(body.country || '🇰🇬').slice(0, 8),
        gor: Number(body.gor) || 920, wins: Number(body.wins) || 0, losses: Number(body.losses) || 0,
        solvedIds: Array.isArray(body.solvedIds) ? body.solvedIds : [], solvedCount: Number(body.solvedCount) || 0,
        streak: Number(body.streak) || 0, friends: [], history: Array.isArray(body.history) ? body.history.slice(0, 15) : [],
        passwordHash: hashPassword(password), createdAt: Date.now()
      };
      await storeSet(`user:local:${username}`, user);
      return jsonResponse({ user: sanitizeUser(user) });
    }

    if (action === 'auth_login') {
      const username = String(body.username || '').trim().toLowerCase();
      const user = await storeGet(`user:local:${username}`);
      if (!user || !verifyPassword(body.password, user.passwordHash)) return jsonResponse({ error: 'Invalid credentials.' }, 401);
      return jsonResponse({ user: sanitizeUser(user) });
    }

    if (action === 'auth_google') {
      const credential = String(body.credential || '');
      const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
      if (!verifyRes.ok) return jsonResponse({ error: 'Google verification failed' }, 401);
      const info = await verifyRes.json();
      if (process.env.GOOGLE_CLIENT_ID && info.aud !== process.env.GOOGLE_CLIENT_ID) return jsonResponse({ error: 'Client ID mismatch' }, 401);
      const key = `user:google:${info.sub}`;
      let user = await storeGet(key);
      if (!user) {
        user = {
          uid: `google:${info.sub}`, provider: 'google', name: String(info.name || info.given_name || 'Google Player').slice(0, 18),
          username: String(info.email || '').split('@')[0].toLowerCase(), email: info.email || '', avatarUrl: info.picture || '',
          country: '🇰🇬', gor: 920, wins: 0, losses: 0, solvedIds: [], solvedCount: 0, streak: 0, friends: [], history: [], createdAt: Date.now()
        };
      } else user.avatarUrl = info.picture || user.avatarUrl;
      await storeSet(key, user);
      return jsonResponse({ user: sanitizeUser(user) });
    }

    if (action === 'profile_sync') {
      const uid = String(body.uid || '');
      if (!uid.startsWith('local:') && !uid.startsWith('google:')) return jsonResponse({ ok: true });
      const user = await storeGet(`user:${uid}`);
      if (!user) return jsonResponse({ error: 'Account not found' }, 404);
      user.name = String(body.name || user.name).trim().slice(0, 18);
      user.country = String(body.country || user.country).slice(0, 8);
      if (typeof body.gor === 'number') user.gor = Math.max(100, body.gor);
      if (typeof body.wins === 'number') user.wins = body.wins;
      if (typeof body.losses === 'number') user.losses = body.losses;
      if (Array.isArray(body.solvedIds)) user.solvedIds = body.solvedIds;
      if (typeof body.solvedCount === 'number') user.solvedCount = body.solvedCount;
      if (typeof body.streak === 'number') user.streak = body.streak;
      if (Array.isArray(body.history)) user.history = body.history.slice(0, 15);
      await storeSet(`user:${uid}`, user);
      return jsonResponse({ user: sanitizeUser(user) });
    }

    if (action === 'friend_add') {
      const uid = String(body.uid || ''), friendName = String(body.friendUsername || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 20);
      if (!uid || !friendName) return jsonResponse({ error: 'Sign in and enter username.' }, 400);
      const me = await storeGet(`user:${uid}`);
      if (!me) return jsonResponse({ error: 'Sign in first.' }, 401);
      me.friends = Array.isArray(me.friends) ? me.friends : [];
      if (!me.friends.includes(friendName)) me.friends.push(friendName);
      await storeSet(`user:${uid}`, me);
      return jsonResponse({ friends: me.friends });
    }

    if (action === 'send_challenge') {
      const target = String(body.targetUsername || '').trim().toLowerCase();
      if (!target) return jsonResponse({ error: 'Target username required.' }, 400);
      const ch = {
        id: 'ch_' + Math.random().toString(36).slice(2, 8),
        fromPid: body.playerId,
        fromName: String(body.name || 'Player').slice(0, 18),
        fromUsername: String(body.username || '').toLowerCase(),
        fromGor: Number(body.gor) || 920,
        size: Number(body.size) || 9,
        minutes: Number(body.minutes) || 5,
        byoSec: Number(body.byoSec) || 20,
        handicap: Number(body.handicap) || 0,
        ts: Date.now()
      };
      await storeSet(`ch_in:${target}`, ch);
      return jsonResponse({ ok: true, challengeId: ch.id });
    }

    if (action === 'respond_challenge') {
      const uname = String(body.username || '').trim().toLowerCase();
      const ch = uname ? await storeGet(`ch_in:${uname}`) : null;
      if (uname) await storeSet(`ch_in:${uname}`, null);
      if (!body.accept || !ch) return jsonResponse({ ok: true });

      const roomId = Math.random().toString(36).slice(2, 8).toUpperCase();
      const room = createRoomObject(
        roomId, ch.size, ch.minutes, ch.byoSec,
        { playerId: ch.fromPid, name: ch.fromName, username: ch.fromUsername, gor: ch.fromGor },
        { playerId: body.playerId, name: String(body.name || 'Player').slice(0, 18), username: uname, gor: Number(body.gor) || 920 },
        'active', ch.handicap, false
      );
      await storeSet(`room:${roomId}`, room);
      await updateActiveIndex(room);
      await storeSet(`ch_go:${ch.fromPid}`, roomId);
      return jsonResponse({ room });
    }

    if (action === 'create') {
      const { playerId, name, username = '', gor, size = 9, minutes = 10, byoSec = 20, handicap = 0 } = body;
      const roomId = Math.random().toString(36).slice(2, 8).toUpperCase();
      const room = createRoomObject(
        roomId, Number(size), Number(minutes), Number(byoSec),
        { playerId, name: (name || 'Host').slice(0, 18), username: String(username).toLowerCase(), gor: Number(gor) || 1000 },
        null, 'waiting', Number(handicap) || 0, true
      );
      await storeSet(`room:${roomId}`, room);
      await updateActiveIndex(room);
      return jsonResponse({ roomId, room });
    }

    if (action === 'join') {
      const roomId = (body.roomId || '').trim().toUpperCase();
      const room = await storeGet(`room:${roomId}`);
      if (!room) return jsonResponse({ error: 'Room not found' }, 404);
      if (room.status !== 'waiting') {
        if (getPlayerColor(room, body.playerId)) return jsonResponse({ room });
        return jsonResponse({ error: 'Room already started' }, 400);
      }
      if (room.players[1].playerId === body.playerId) return jsonResponse({ room });
      const host = room.players[1];
      const guest = { playerId: body.playerId, name: (body.name || 'Guest').slice(0, 18), username: String(body.username || '').toLowerCase(), gor: Number(body.gor) || 1000 };
      const randomize = room.handicap >= 2 ? false : Math.random() < 0.5;
      room.players[1] = { ...(randomize ? host : guest), color: 1 };
      room.players[2] = { ...(randomize ? guest : host), color: 2 };
      room.status = 'active'; room.phase = 'play'; room.lastTick = Date.now(); room.version++;
      await storeSet(`room:${roomId}`, room);
      await updateActiveIndex(room);
      return jsonResponse({ room });
    }

    const roomId = (body.roomId || '').trim().toUpperCase();
    const room = await storeGet(`room:${roomId}`);
    if (!room) return jsonResponse({ error: 'Room not found' }, 404);
    const color = getPlayerColor(room, body.playerId);
    if (!color) return jsonResponse({ error: 'Not a player in this room' }, 403);

    if (action === 'rematch') {
      if (room.rematchRoomId) {
        const ex = await storeGet(`room:${room.rematchRoomId}`);
        if (ex) return jsonResponse({ room: ex });
      }
      const newRoomId = Math.random().toString(36).slice(2, 8).toUpperCase();
      const newRoom = createRoomObject(newRoomId, room.size, room.minutes || 5, room.byoSec || 20, room.players[2], room.players[1], 'active', room.handicap || 0, true);
      await storeSet(`room:${newRoomId}`, newRoom);
      await updateActiveIndex(newRoom);
      room.rematchRoomId = newRoomId; room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room: newRoom });
    }

    advanceClock(room);

    if (action === 'move') {
      if (room.phase !== 'play' || room.turn !== color) return jsonResponse({ error: 'Not your turn', room }, 400);
      const idx = Number(body.idx);
      if (idx < 0 || idx >= room.size * room.size || room.board[idx] !== 0) return jsonResponse({ error: 'Occupied', room }, 400);
      if (idx === room.koPoint) return jsonResponse({ error: 'Ko rule violation', room }, 400);
      const enemy = color === 1 ? 2 : 1, test = [...room.board]; test[idx] = color; const captured = [];
      for (const n of neighbors(idx, room.size)) if (test[n] === enemy) {
        const g = getGroup(test, room.size, n);
        if (g.liberties.length === 0) for (const s of g.stones) { test[s] = 0; captured.push(s); }
      }
      const own = getGroup(test, room.size, idx);
      if (own.liberties.length === 0) return jsonResponse({ error: 'Suicide is illegal', room }, 400);
      room.board = test; room.captures[color] += captured.length;
      room.koPoint = (captured.length === 1 && own.stones.length === 1 && own.liberties.length === 1) ? captured[0] : -1;
      room.consecutivePasses = 0; room.turn = enemy; room.moves.push({ idx, color, captured });
      if (room.clocks[color].mainMs <= 0) room.clocks[color].byoCurrentMs = room.clocks[color].byoSec * 1000;
      room.lastTick = Date.now(); room.version++;
      await storeSet(`room:${roomId}`, room);
      await updateActiveIndex(room);
      return jsonResponse({ room });
    }

    if (action === 'pass') {
      if (room.phase !== 'play' || room.turn !== color) return jsonResponse({ error: 'Not your turn', room }, 400);
      room.consecutivePasses++; room.koPoint = -1; room.moves.push({ idx: -1, color, captured: [] });
      room.turn = color === 1 ? 2 : 1;
      if (room.consecutivePasses >= 2) { room.phase = 'scoring'; room.scoringAccepted = { 1: false, 2: false }; }
      room.lastTick = Date.now(); room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    if (action === 'toggle_dead') {
      if (room.phase !== 'scoring') return jsonResponse({ room });
      const idx = Number(body.idx); if (room.board[idx] === 0) return jsonResponse({ room });
      const g = getGroup(room.board, room.size, idx), deadSet = new Set(room.deadStones || []), mark = !deadSet.has(idx);
      for (const s of g.stones) { if (mark) deadSet.add(s); else deadSet.delete(s); }
      room.deadStones = Array.from(deadSet); room.scoringAccepted = { 1: false, 2: false }; room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    if (action === 'accept_score') {
      if (room.phase !== 'scoring') return jsonResponse({ room });
      room.scoringAccepted[color] = true;
      if (room.scoringAccepted[1] && room.scoringAccepted[2]) {
        const sc = computeJapaneseScore(room);
        finishRoom(room, sc.winner, `${sc.winner === 1 ? 'B' : 'W'}+${sc.margin.toFixed(1)}`);
        await updateActiveIndex(room);
      } else room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    if (action === 'resign') {
      if (room.phase !== 'finished') {
        const w = color === 1 ? 2 : 1;
        finishRoom(room, w, `${w === 1 ? 'B' : 'W'}+Resign`);
        await storeSet(`room:${roomId}`, room);
        await updateActiveIndex(room);
      }
      return jsonResponse({ room });
    }

    if (action === 'chat') {
      const text = String(body.text || '').trim().slice(0, 180);
      if (text) {
        room.chat.push({ sender: room.players[color].name, text });
        if (room.chat.length > 40) room.chat.shift();
        room.version++;
        await storeSet(`room:${roomId}`, room);
      }
      return jsonResponse({ room });
    }

    return jsonResponse({ error: 'Unknown action' }, 400);
  } catch (err) {
    return jsonResponse({ error: err.message || 'Server error' }, 500);
  }
}
