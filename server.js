const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

class GoEngine {
  constructor(size = 19, komi = 6.5) {
    this.size = size;
    this.komi = komi;
    this.board = new Array(size * size).fill(0);
    this.turn = 1;
    this.captures = { 1: 0, 2: 0 };
    this.koPoint = -1;
    this.consecutivePasses = 0;
    this.moves = [];
    this.phase = 'play';
    this.deadStones = new Set();
    this.scoringAccepted = { 1: false, 2: false };
  }

  neighbors(idx) {
    const x = idx % this.size;
    const y = Math.floor(idx / this.size);
    const res = [];
    if (x > 0) res.push(idx - 1);
    if (x < this.size - 1) res.push(idx + 1);
    if (y > 0) res.push(idx - this.size);
    if (y < this.size - 1) res.push(idx + this.size);
    return res;
  }

  getGroup(idx, board = this.board) {
    const color = board[idx];
    if (!color) return { stones: [], liberties: new Set() };
    const visited = new Set([idx]);
    const queue = [idx];
    const stones = [];
    const liberties = new Set();

    while (queue.length) {
      const curr = queue.pop();
      stones.push(curr);
      for (const n of this.neighbors(curr)) {
        if (board[n] === 0) {
          liberties.add(n);
        } else if (board[n] === color && !visited.has(n)) {
          visited.add(n);
          queue.push(n);
        }
      }
    }
    return { stones, liberties };
  }

  playMove(idx, color) {
    if (this.phase !== 'play' || color !== this.turn) return { ok: false, reason: 'Not your turn' };
    if (idx < 0 || idx >= this.size * this.size) return { ok: false, reason: 'Out of bounds' };
    if (this.board[idx] !== 0) return { ok: false, reason: 'Occupied' };
    if (idx === this.koPoint) return { ok: false, reason: 'Ko violation' };

    const enemy = color === 1 ? 2 : 1;
    const testBoard = [...this.board];
    testBoard[idx] = color;

    let captured = [];
    for (const n of this.neighbors(idx)) {
      if (testBoard[n] === enemy) {
        const g = this.getGroup(n, testBoard);
        if (g.liberties.size === 0) {
          for (const s of g.stones) {
            testBoard[s] = 0;
            captured.push(s);
          }
        }
      }
    }

    const ownGroup = this.getGroup(idx, testBoard);
    if (ownGroup.liberties.size === 0) {
      return { ok: false, reason: 'Suicide is illegal in Japanese rules' };
    }

    this.board = testBoard;
    this.captures[color] += captured.length;
    this.koPoint = (captured.length === 1 && ownGroup.stones.length === 1 && ownGroup.liberties.size === 1)
      ? captured[0]
      : -1;
    this.consecutivePasses = 0;
    this.turn = enemy;
    this.moves.push({ idx, color, captured });
    return { ok: true, captured };
  }

  pass(color) {
    if (this.phase !== 'play' || color !== this.turn) return { ok: false };
    this.consecutivePasses++;
    this.koPoint = -1;
    this.moves.push({ idx: -1, color, captured: [] });
    this.turn = color === 1 ? 2 : 1;
    if (this.consecutivePasses >= 2) {
      this.phase = 'scoring';
      this.scoringAccepted = { 1: false, 2: false };
    }
    return { ok: true, phase: this.phase };
  }

  toggleDeadGroup(idx) {
    if (this.phase !== 'scoring' || this.board[idx] === 0) return;
    const g = this.getGroup(idx);
    const shouldMarkDead = !this.deadStones.has(idx);
    for (const s of g.stones) {
      if (shouldMarkDead) this.deadStones.add(s);
      else this.deadStones.delete(s);
    }
    this.scoringAccepted = { 1: false, 2: false };
  }

  computeJapaneseScore() {
    const clean = [...this.board];
    let deadBlack = 0;
    let deadWhite = 0;
    for (const s of this.deadStones) {
      if (clean[s] === 1) deadBlack++;
      if (clean[s] === 2) deadWhite++;
      clean[s] = 0;
    }

    const visited = new Set();
    let terrBlack = 0;
    let terrWhite = 0;

    for (let i = 0; i < clean.length; i++) {
      if (clean[i] === 0 && !visited.has(i)) {
        const queue = [i];
        visited.add(i);
        const region = [];
        let touchB = false;
        let touchW = false;
        while (queue.length) {
          const curr = queue.pop();
          region.push(curr);
          for (const n of this.neighbors(curr)) {
            if (clean[n] === 1) touchB = true;
            else if (clean[n] === 2) touchW = true;
            else if (!visited.has(n)) {
              visited.add(n);
              queue.push(n);
            }
          }
        }
        if (touchB && !touchW) terrBlack += region.length;
        else if (touchW && !touchB) terrWhite += region.length;
      }
    }

    const blackTotal = terrBlack + this.captures[1] + deadWhite;
    const whiteTotal = terrWhite + this.captures[2] + deadBlack + this.komi;
    const winner = blackTotal > whiteTotal ? 1 : 2;
    const margin = Math.abs(blackTotal - whiteTotal);
    return { terrBlack, terrWhite, blackTotal, whiteTotal, winner, margin };
  }
}

function calculateGoRChange(ratingA, ratingB, scoreA) {
  const k = ratingA < 1200 ? 45 : ratingA < 2000 ? 32 : 20;
  const expectedA = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
  return Math.round(k * (scoreA - expectedA));
}

const queues = new Map();
const games = new Map();
const players = new Map();

function createRoom(roomId, size, minutes, byoYomiSec, p1, p2) {
  const randomize = Math.random() < 0.5;
  const black = randomize ? p1 : p2;
  const white = randomize ? p2 : p1;
  const ms = minutes * 60 * 1000;

  const room = {
    id: roomId,
    engine: new GoEngine(size, 6.5),
    players: {
      1: { ...black, color: 1 },
      2: { ...white, color: 2 }
    },
    clocks: {
      1: { mainMs: ms, byoPeriods: 3, byoSec: byoYomiSec },
      2: { mainMs: ms, byoPeriods: 3, byoSec: byoYomiSec }
    },
    lastTick: Date.now(),
    interval: null
  };

  room.interval = setInterval(() => tickRoom(room), 250);
  games.set(roomId, room);

  io.to(black.socketId).socketsJoin(roomId);
  io.to(white.socketId).socketsJoin(roomId);

  io.to(roomId).emit('game_start', serializeRoom(room));
}

function tickRoom(room) {
  if (room.engine.phase !== 'play') {
    room.lastTick = Date.now();
    return;
  }
  const now = Date.now();
  const dt = now - room.lastTick;
  room.lastTick = now;

  const turn = room.engine.turn;
  const c = room.clocks[turn];

  if (c.mainMs > 0) {
    c.mainMs = Math.max(0, c.mainMs - dt);
  } else {
    c.byoCurrentMs = (c.byoCurrentMs ?? c.byoSec * 1000) - dt;
    if (c.byoCurrentMs <= 0) {
      c.byoPeriods--;
      if (c.byoPeriods <= 0) {
        const winner = turn === 1 ? 2 : 1;
        finishGame(room, winner, 'Time');
        return;
      }
      c.byoCurrentMs = c.byoSec * 1000;
    }
  }
  io.to(room.id).emit('clock_sync', { clocks: room.clocks, turn });
}

function finishGame(room, winner, reason) {
  if (room.engine.phase === 'finished') return;
  room.engine.phase = 'finished';
  clearInterval(room.interval);

  const p1 = room.players[1];
  const p2 = room.players[2];
  const score1 = winner === 1 ? 1 : 0;
  const d1 = calculateGoRChange(p1.gor, p2.gor, score1);
  const d2 = calculateGoRChange(p2.gor, p1.gor, 1 - score1);

  io.to(room.id).emit('game_over', {
    winner,
    reason,
    ratingDelta: { 1: d1, 2: d2 },
    score: reason !== 'Resign' && reason !== 'Time'
      ? room.engine.computeJapaneseScore()
      : null
  });
}

function serializeRoom(room) {
  return {
    roomId: room.id,
    size: room.engine.size,
    komi: room.engine.komi,
    board: room.engine.board,
    turn: room.engine.turn,
    captures: room.engine.captures,
    koPoint: room.engine.koPoint,
    phase: room.engine.phase,
    moves: room.engine.moves,
    deadStones: Array.from(room.engine.deadStones),
    players: room.players,
    clocks: room.clocks
  };
}

io.on('connection', (socket) => {
  players.set(socket.id, { socketId: socket.id, name: 'Guest', gor: 1000 });

  socket.on('register_profile', ({ name, gor }) => {
    players.set(socket.id, {
      socketId: socket.id,
      name: (name || 'Guest').slice(0, 18),
      gor: Number(gor) || 1000
    });
  });

  socket.on('find_match', ({ size, minutes, byoSec }) => {
    const profile = players.get(socket.id);
    const key = `${size}-${minutes}-${byoSec}`;
    if (!queues.has(key)) queues.set(key, []);
    const q = queues.get(key).filter(p => p.socketId !== socket.id);

    if (q.length > 0) {
      const opponent = q.shift();
      queues.set(key, q);
      const roomId = 'match_' + Math.random().toString(36).slice(2, 9);
      createRoom(roomId, size, minutes, byoSec, profile, opponent);
    } else {
      q.push(profile);
      queues.set(key, q);
      socket.emit('searching', { key });
    }
  });

  socket.on('cancel_search', () => {
    for (const [k, q] of queues.entries()) {
      queues.set(k, q.filter(p => p.socketId !== socket.id));
    }
  });

  socket.on('create_private_room', ({ size, minutes, byoSec }) => {
    const profile = players.get(socket.id);
    const roomId = Math.random().toString(36).slice(2, 8).toUpperCase();
    games.set(roomId, { pendingHost: profile, size, minutes, byoSec });
    socket.join(roomId);
    socket.emit('private_room_created', { roomId });
  });

  socket.on('join_private_room', ({ roomId }) => {
    const code = (roomId || '').trim().toUpperCase();
    const pending = games.get(code);
    if (!pending || !pending.pendingHost) {
      socket.emit('room_error', { message: 'Room not found or already started.' });
      return;
    }
    if (pending.pendingHost.socketId === socket.id) return;
    const guest = players.get(socket.id);
    createRoom(code, pending.size, pending.minutes, pending.byoSec, pending.pendingHost, guest);
  });

  socket.on('play_move', ({ roomId, idx }) => {
    const room = games.get(roomId);
    if (!room || !room.engine) return;
    const color = room.players[1].socketId === socket.id ? 1 : (room.players[2].socketId === socket.id ? 2 : 0);
    if (!color) return;

    const res = room.engine.playMove(idx, color);
    if (!res.ok) {
      socket.emit('illegal_move', { reason: res.reason });
      return;
    }
    if (room.clocks[color].mainMs <= 0) {
      room.clocks[color].byoCurrentMs = room.clocks[color].byoSec * 1000;
    }
    room.lastTick = Date.now();
    io.to(roomId).emit('board_update', serializeRoom(room));
  });

  socket.on('pass_turn', ({ roomId }) => {
    const room = games.get(roomId);
    if (!room || !room.engine) return;
    const color = room.players[1].socketId === socket.id ? 1 : 2;
    const res = room.engine.pass(color);
    if (res.ok) {
      io.to(roomId).emit('board_update', serializeRoom(room));
    }
  });

  socket.on('toggle_dead', ({ roomId, idx }) => {
    const room = games.get(roomId);
    if (!room || !room.engine) return;
    room.engine.toggleDeadGroup(idx);
    io.to(roomId).emit('board_update', serializeRoom(room));
  });

  socket.on('accept_score', ({ roomId }) => {
    const room = games.get(roomId);
    if (!room || !room.engine || room.engine.phase !== 'scoring') return;
    const color = room.players[1].socketId === socket.id ? 1 : 2;
    room.engine.scoringAccepted[color] = true;
    if (room.engine.scoringAccepted[1] && room.engine.scoringAccepted[2]) {
      const score = room.engine.computeJapaneseScore();
      finishGame(room, score.winner, `${score.winner === 1 ? 'B' : 'W'}+${score.margin.toFixed(1)}`);
    } else {
      io.to(roomId).emit('score_accepted_by', { color });
    }
  });

  socket.on('resign', ({ roomId }) => {
    const room = games.get(roomId);
    if (!room || !room.engine) return;
    const color = room.players[1].socketId === socket.id ? 1 : 2;
    finishGame(room, color === 1 ? 2 : 1, `${color === 1 ? 'W' : 'B'}+Resign`);
  });

  socket.on('chat_message', ({ roomId, text }) => {
    const p = players.get(socket.id);
    if (!p || !text) return;
    io.to(roomId).emit('chat_message', { sender: p.name, text: text.slice(0, 200) });
  });

  socket.on('disconnect', () => {
    players.delete(socket.id);
    for (const [k, q] of queues.entries()) {
      queues.set(k, q.filter(p => p.socketId !== socket.id));
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`KayaGrid Go server running at http://localhost:${PORT}`);
});
