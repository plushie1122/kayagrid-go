const memStore = (globalThis.__kayaMemStore ??= new Map());
let pgPool = globalThis.__kayaPgPool ?? null;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0'
    }
  });
}

async function getPool() {
  if (!process.env.DATABASE_URL) return null;
  if (!pgPool) {
    const { default: pg } = await import('pg');
    pgPool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 8,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 4000
    });
    globalThis.__kayaPgPool = pgPool;
  }
  if (!globalThis.__kayaPgTableReady) {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS kaya_store (
        k TEXT PRIMARY KEY,
        v JSONB NOT NULL,
        updated_at BIGINT NOT NULL
      )
    `);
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
  if (Date.now() - entry.updatedAt > 24 * 60 * 60 * 1000 && !key.startsWith('user:')) {
    memStore.delete(key);
    return null;
  }
  return entry.v;
}

async function storeSet(key, value) {
  const now = Date.now();
  const pool = await getPool();
  if (pool) {
    await pgPool.query(
      `INSERT INTO kaya_store (k, v, updated_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at`,
      [key, JSON.stringify(value), now]
    );
    return;
  }
  memStore.set(key, { v: value, updatedAt: now });
}

async function storeDelete(key) {
  const pool = await getPool();
  if (pool) {
    await pgPool.query('DELETE FROM kaya_store WHERE k = $1', [key]);
    return;
  }
  memStore.delete(key);
}

function hashPassword(pw, salt = crypto.randomBytes(8).toString('hex')) {
  const hash = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(pw, stored) {
  const [salt, orig] = String(stored || '').split(':');
  if (!salt || !orig) return false;
  const hash = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(orig, 'hex'));
}

function sanitizeUser(u) {
  if (!u) return null;
  const { passwordHash, ...pub } = u;
  return pub;
}

function neighbors(idx, size) {
  const x = idx % size;
  const y = Math.floor(idx / size);
  const res = [];
  if (x > 0) res.push(idx - 1);
  if (x < size - 1) res.push(idx + 1);
  if (y > 0) res.push(idx - size);
  if (y < size - 1) res.push(idx + size);
  return res;
}

function getGroup(board, size, idx) {
  const color = board[idx];
  if (!color) return { stones: [], liberties: [] };
  const visited = new Set([idx]);
  const libSet = new Set();
  const queue = [idx];
  const stones = [];

  while (queue.length) {
    const curr = queue.pop();
    stones.push(curr);
    for (const n of neighbors(curr, size)) {
      if (board[n] === 0) libSet.add(n);
      else if (board[n] === color && !visited.has(n)) {
        visited.add(n);
        queue.push(n);
      }
    }
  }
  return { stones, liberties: Array.from(libSet) };
}

function computeJapaneseScore(room) {
  const clean = [...room.board];
  const deadSet = new Set(room.deadStones || []);
  let deadB = 0;
  let deadW = 0;
  for (const s of deadSet) {
    if (clean[s] === 1) deadB++;
    if (clean[s] === 2) deadW++;
    clean[s] = 0;
  }

  const visited = new Set();
  let terrB = 0;
  let terrW = 0;

  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === 0 && !visited.has(i)) {
      const q = [i];
      visited.add(i);
      const region = [];
      let tb = false;
      let tw = false;
      while (q.length) {
        const c = q.pop();
        region.push(c);
        for (const n of neighbors(c, room.size)) {
          if (clean[n] === 1) tb = true;
          else if (clean[n] === 2) tw = true;
          else if (!visited.has(n)) {
            visited.add(n);
            q.push(n);
          }
        }
      }
      if (tb && !tw) terrB += region.length;
      else if (tw && !tb) terrW += region.length;
    }
  }

  const blackTotal = terrB + room.captures[1] + deadW;
  const whiteTotal = terrW + room.captures[2] + deadB + room.komi;
  return {
    terrB,
    terrW,
    blackTotal,
    whiteTotal,
    winner: blackTotal > whiteTotal ? 1 : 2,
    margin: Math.abs(blackTotal - whiteTotal)
  };
}

function calcGoRDelta(rA, rB, scoreA) {
  const k = rA < 1200 ? 45 : rA < 2000 ? 32 : 20;
  const exp = 1 / (1 + Math.pow(10, (rB - rA) / 400));
  return Math.round(k * (scoreA - exp));
}

function finishRoom(room, winner, reason) {
  if (room.phase === 'finished') return;
  room.phase = 'finished';
  room.resultReason = reason;
  room.winner = winner;
  const p1 = room.players[1];
  const p2 = room.players[2];
  const s1 = winner === 1 ? 1 : 0;
  room.ratingDelta = {
    1: calcGoRDelta(p1.gor, p2.gor, s1),
    2: calcGoRDelta(p2.gor, p1.gor, 1 - s1)
  };
  room.version++;
}

function advanceClock(room) {
  if (room.phase !== 'play') {
    room.lastTick = Date.now();
    return false;
  }
  const now = Date.now();
  const dt = Math.max(0, now - room.lastTick);
  room.lastTick = now;
  const c = room.clocks[room.turn];
  if (!c) return false;

  if (c.mainMs > 0) {
    if (dt <= c.mainMs) c.mainMs -= dt;
    else {
      const overflow = dt - c.mainMs;
      c.mainMs = 0;
      c.byoCurrentMs = c.byoSec * 1000 - overflow;
    }
  } else {
    c.byoCurrentMs = (c.byoCurrentMs ?? c.byoSec * 1000) - dt;
  }

  while (c.mainMs === 0 && c.byoCurrentMs <= 0 && c.byoPeriods > 0) {
    c.byoPeriods--;
    if (c.byoPeriods > 0) c.byoCurrentMs += c.byoSec * 1000;
  }

  if (c.mainMs === 0 && c.byoPeriods <= 0) {
    const winner = room.turn === 1 ? 2 : 1;
    finishRoom(room, winner, `${winner === 1 ? 'B' : 'W'}+Time`);
    return true;
  }
  return false;
}

function createRoomObject(roomId, size, minutes, byoSec, p1, p2, status = 'active') {
  const randomize = Math.random() < 0.5;
  const black = randomize ? p1 : p2;
  const white = randomize ? p2 : p1;
  const ms = minutes * 60 * 1000;

  return {
    roomId,
    status,
    size,
    komi: 6.5,
    board: new Array(size * size).fill(0),
    turn: 1,
    captures: { 1: 0, 2: 0 },
    koPoint: -1,
    consecutivePasses: 0,
    phase: status === 'waiting' ? 'waiting' : 'play',
    moves: [],
    deadStones: [],
    scoringAccepted: { 1: false, 2: false },
    players: {
      1: { ...black, color: 1 },
      2: white ? { ...white, color: 2 } : null
    },
    clocks: {
      1: { mainMs: ms, byoPeriods: 3, byoSec },
      2: { mainMs: ms, byoPeriods: 3, byoSec }
    },
    chat: [],
    lastTick: Date.now(),
    version: 1,
    winner: null,
    resultReason: '',
    ratingDelta: null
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
      return jsonResponse({
        ok: true,
        storage: process.env.DATABASE_URL ? 'postgres' : 'memory',
        googleClientId: process.env.GOOGLE_CLIENT_ID || ''
      });
    }

    if (action === 'poll_match') {
      const playerId = searchParams.get('playerId');
      if (!playerId) return jsonResponse({ error: 'Missing playerId' }, 400);
      const matchedRoomId = await storeGet(`matched:${playerId}`);
      if (matchedRoomId) {
        await storeDelete(`matched:${playerId}`);
        const room = await storeGet(`room:${matchedRoomId}`);
        if (room) return jsonResponse({ matched: true, room });
      }
      return jsonResponse({ matched: false });
    }

    if (action === 'state') {
      const roomId = (searchParams.get('roomId') || '').trim().toUpperCase();
      const since = Number(searchParams.get('since') || 0);
      const room = await storeGet(`room:${roomId}`);
      if (!room) return jsonResponse({ error: 'Room not found' }, 404);
      const timedOut = advanceClock(room);
      if (timedOut) {
        await storeSet(`room:${roomId}`, room);
        return jsonResponse({ room });
      }
      if (since > 0 && room.version === since) {
        return jsonResponse({ unchanged: true, clocks: room.clocks, phase: room.phase, status: room.status });
      }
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

    // --- Account & Google Sign-In ---
    if (action === 'auth_register') {
      const username = String(body.username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 20);
      const password = String(body.password || '');
      if (username.length < 3 || password.length < 4) {
        return jsonResponse({ error: 'Username (3+ chars) and password (4+ chars) required.' }, 400);
      }
      const existing = await storeGet(`user:local:${username}`);
      if (existing) return jsonResponse({ error: 'Username already taken.' }, 409);

      const user = {
        uid: `local:${username}`,
        provider: 'local',
        name: String(body.displayName || username).trim().slice(0, 18),
        username,
        email: '',
        avatarUrl: '',
        country: String(body.country || '🇰🇬').slice(0, 8),
        bio: 'Go enthusiast on KayaGrid',
        gor: Number(body.gor) || 920,
        wins: Number(body.wins) || 0,
        losses: Number(body.losses) || 0,
        solvedIds: Array.isArray(body.solvedIds) ? body.solvedIds : [],
        streak: Number(body.streak) || 0,
        history: Array.isArray(body.history) ? body.history.slice(0, 20) : [],
        passwordHash: hashPassword(password),
        createdAt: Date.now()
      };
      await storeSet(`user:local:${username}`, user);
      return jsonResponse({ user: sanitizeUser(user) });
    }

    if (action === 'auth_login') {
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const user = await storeGet(`user:local:${username}`);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return jsonResponse({ error: 'Invalid username or password.' }, 401);
      }
      return jsonResponse({ user: sanitizeUser(user) });
    }

    if (action === 'auth_google') {
      const credential = String(body.credential || '');
      if (!credential) return jsonResponse({ error: 'Missing Google credential' }, 400);
      const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
      if (!verifyRes.ok) return jsonResponse({ error: 'Google token verification failed' }, 401);
      const info = await verifyRes.json();
      if (process.env.GOOGLE_CLIENT_ID && info.aud !== process.env.GOOGLE_CLIENT_ID) {
        return jsonResponse({ error: 'Google Client ID mismatch' }, 401);
      }

      const key = `user:google:${info.sub}`;
      let user = await storeGet(key);
      if (!user) {
        user = {
          uid: `google:${info.sub}`,
          provider: 'google',
          name: String(info.name || info.given_name || 'Google Player').slice(0, 18),
          username: String(info.email || '').split('@')[0],
          email: info.email || '',
          avatarUrl: info.picture || '',
          country: '🇰🇬',
          bio: 'Playing Go with Google Account',
          gor: 920,
          wins: 0,
          losses: 0,
          solvedIds: [],
          streak: 0,
          history: [],
          createdAt: Date.now()
        };
        await storeSet(key, user);
      } else {
        user.avatarUrl = info.picture || user.avatarUrl;
        await storeSet(key, user);
      }
      return jsonResponse({ user: sanitizeUser(user) });
    }

    if (action === 'profile_sync') {
      const uid = String(body.uid || '');
      if (!uid.startsWith('local:') && !uid.startsWith('google:')) return jsonResponse({ ok: true });
      const key = `user:${uid}`;
      const user = await storeGet(key);
      if (!user) return jsonResponse({ error: 'Account not found' }, 404);
      user.name = String(body.name || user.name).trim().slice(0, 18);
      user.country = String(body.country || user.country).slice(0, 8);
      user.bio = String(body.bio ?? user.bio).slice(0, 120);
      if (typeof body.gor === 'number') user.gor = Math.max(100, body.gor);
      if (typeof body.wins === 'number') user.wins = body.wins;
      if (typeof body.losses === 'number') user.losses = body.losses;
      if (Array.isArray(body.solvedIds)) user.solvedIds = body.solvedIds;
      if (typeof body.streak === 'number') user.streak = body.streak;
      if (Array.isArray(body.history)) user.history = body.history.slice(0, 20);
      await storeSet(key, user);
      return jsonResponse({ user: sanitizeUser(user) });
    }

    // --- Matchmaking & Rooms ---
    if (action === 'match') {
      const { playerId, name, gor, size = 9, minutes = 5, byoSec = 20 } = body;
      const qKey = `queue:${size}-${minutes}-${byoSec}`;
      const waiting = await storeGet(qKey);

      if (waiting && waiting.playerId !== playerId && Date.now() - waiting.ts < 35000) {
        await storeDelete(qKey);
        const roomId = 'M' + Math.random().toString(36).slice(2, 7).toUpperCase();
        const room = createRoomObject(
          roomId,
          Number(size),
          Number(minutes),
          Number(byoSec),
          { playerId: waiting.playerId, name: waiting.name, gor: waiting.gor },
          { playerId, name: (name || 'Player').slice(0, 18), gor: Number(gor) || 1000 },
          'active'
        );
        await storeSet(`room:${roomId}`, room);
        await storeSet(`matched:${waiting.playerId}`, roomId);
        return jsonResponse({ matched: true, room });
      }

      await storeSet(qKey, {
        playerId,
        name: (name || 'Player').slice(0, 18),
        gor: Number(gor) || 1000,
        ts: Date.now()
      });
      return jsonResponse({ matched: false });
    }

    if (action === 'cancel_match') {
      const { playerId, size = 9, minutes = 5, byoSec = 20 } = body;
      const qKey = `queue:${size}-${minutes}-${byoSec}`;
      const waiting = await storeGet(qKey);
      if (waiting && waiting.playerId === playerId) await storeDelete(qKey);
      return jsonResponse({ ok: true });
    }

    if (action === 'create') {
      const { playerId, name, gor, size = 9, minutes = 10, byoSec = 20 } = body;
      const roomId = Math.random().toString(36).slice(2, 8).toUpperCase();
      const room = createRoomObject(
        roomId,
        Number(size),
        Number(minutes),
        Number(byoSec),
        { playerId, name: (name || 'Host').slice(0, 18), gor: Number(gor) || 1000 },
        null,
        'waiting'
      );
      await storeSet(`room:${roomId}`, room);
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

      const host = { playerId: room.players[1].playerId, name: room.players[1].name, gor: room.players[1].gor };
      const guest = { playerId: body.playerId, name: (body.name || 'Guest').slice(0, 18), gor: Number(body.gor) || 1000 };
      const randomize = Math.random() < 0.5;
      room.players[1] = { ...(randomize ? host : guest), color: 1 };
      room.players[2] = { ...(randomize ? guest : host), color: 2 };
      room.status = 'active';
      room.phase = 'play';
      room.lastTick = Date.now();
      room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    const roomId = (body.roomId || '').trim().toUpperCase();
    const room = await storeGet(`room:${roomId}`);
    if (!room) return jsonResponse({ error: 'Room not found' }, 404);

    const color = getPlayerColor(room, body.playerId);
    if (!color) return jsonResponse({ error: 'Not a player in this room' }, 403);

    advanceClock(room);

    if (action === 'move') {
      if (room.phase !== 'play' || room.turn !== color) {
        return jsonResponse({ error: 'Not your turn', room }, 400);
      }
      const idx = Number(body.idx);
      if (idx < 0 || idx >= room.size * room.size || room.board[idx] !== 0) {
        return jsonResponse({ error: 'Intersection occupied or out of bounds', room }, 400);
      }
      if (idx === room.koPoint) {
        return jsonResponse({ error: 'Ko rule violation', room }, 400);
      }

      const enemy = color === 1 ? 2 : 1;
      const test = [...room.board];
      test[idx] = color;
      const captured = [];

      for (const n of neighbors(idx, room.size)) {
        if (test[n] === enemy) {
          const g = getGroup(test, room.size, n);
          if (g.liberties.length === 0) {
            for (const s of g.stones) {
              test[s] = 0;
              captured.push(s);
            }
          }
        }
      }

      const own = getGroup(test, room.size, idx);
      if (own.liberties.length === 0) {
        return jsonResponse({ error: 'Suicide is illegal in Japanese rules', room }, 400);
      }

      room.board = test;
      room.captures[color] += captured.length;
      room.koPoint = (captured.length === 1 && own.stones.length === 1 && own.liberties.length === 1)
        ? captured[0]
        : -1;
      room.consecutivePasses = 0;
      room.turn = enemy;
      room.moves.push({ idx, color, captured });
      if (room.clocks[color].mainMs <= 0) {
        room.clocks[color].byoCurrentMs = room.clocks[color].byoSec * 1000;
      }
      room.lastTick = Date.now();
      room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    if (action === 'pass') {
      if (room.phase !== 'play' || room.turn !== color) {
        return jsonResponse({ error: 'Not your turn', room }, 400);
      }
      room.consecutivePasses++;
      room.koPoint = -1;
      room.moves.push({ idx: -1, color, captured: [] });
      room.turn = color === 1 ? 2 : 1;
      if (room.consecutivePasses >= 2) {
        room.phase = 'scoring';
        room.scoringAccepted = { 1: false, 2: false };
      }
      room.lastTick = Date.now();
      room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    if (action === 'toggle_dead') {
      if (room.phase !== 'scoring') return jsonResponse({ room });
      const idx = Number(body.idx);
      if (room.board[idx] === 0) return jsonResponse({ room });
      const g = getGroup(room.board, room.size, idx);
      const deadSet = new Set(room.deadStones || []);
      const markDead = !deadSet.has(idx);
      for (const s of g.stones) {
        if (markDead) deadSet.add(s);
        else deadSet.delete(s);
      }
      room.deadStones = Array.from(deadSet);
      room.scoringAccepted = { 1: false, 2: false };
      room.version++;
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    if (action === 'accept_score') {
      if (room.phase !== 'scoring') return jsonResponse({ room });
      room.scoringAccepted[color] = true;
      if (room.scoringAccepted[1] && room.scoringAccepted[2]) {
        const sc = computeJapaneseScore(room);
        finishRoom(room, sc.winner, `${sc.winner === 1 ? 'B' : 'W'}+${sc.margin.toFixed(1)}`);
      } else {
        room.version++;
      }
      await storeSet(`room:${roomId}`, room);
      return jsonResponse({ room });
    }

    if (action === 'resign') {
      if (room.phase !== 'finished') {
        const winner = color === 1 ? 2 : 1;
        finishRoom(room, winner, `${winner === 1 ? 'B' : 'W'}+Resign`);
        await storeSet(`room:${roomId}`, room);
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
