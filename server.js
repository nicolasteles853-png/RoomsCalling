const WebSocket = require('ws');
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const PROTOCOL_VERSION = 3;
const MAX_USERS = 6;
const MAX_ROOMS = 300;
const MAX_CONN_PER_IP = 10;
const MAX_PAYLOAD = 4096;
const MIN_AUDIO_FRAME = 29;
const MAX_AUDIO_FRAME = 1024;
const BACKPRESSURE_LIMIT = 6144;
const CREATE_ROOM_COOLDOWN = 10000;
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_ID_REGEX = /^[A-Z0-9]{6}$/;
const NAME_REGEX = /^[^\u0000-\u001F\u007F]{1,30}$/;
const PWD_REGEX = /^[^\u0000-\u001F\u007F]{4,32}$/;
const B64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
  res.end('Voice Group Server OK');
});

server.on('connection', (socket) => {
  socket.setNoDelay(true);
});

const wss = new WebSocket.Server({
  server,
  perMessageDeflate: false,
  maxPayload: MAX_PAYLOAD,
  verifyClient: (info) => !info.req.headers['origin']
});

const users = new Map();
const rooms = new Map();
const ipCount = new Map();
const ipLimits = new Map();
const lastCreate = new Map();

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function hashPassword(pwd, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(pwd, salt, 32, { N: 8192, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function getIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function allowKey(map, key, max, windowMs) {
  const now = Date.now();
  let b = map.get(key);
  if (!b || now - b.start > windowMs) {
    b = { start: now, count: 0 };
    map.set(key, b);
  }
  b.count++;
  return b.count <= max;
}

function enviar(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function genId() {
  let id;
  do {
    id = '';
    for (let i = 0; i < 6; i++) {
      id += ALPHA[crypto.randomInt(ALPHA.length)];
    }
  } while (rooms.has(id));
  return id;
}

function freeSlot(room) {
  const used = new Set(room.members.values());
  for (let i = 0; i < MAX_USERS; i++) {
    if (!used.has(i)) return i;
  }
  return -1;
}

function usersOf(room) {
  const arr = [];
  for (const [u, slot] of room.members) {
    arr.push({ uid: u, slot: slot, owner: u === room.owner, pub: room.pubs.get(u) || '' });
  }
  return arr;
}

function roomsList() {
  const arr = [];
  for (const [id, room] of rooms) {
    arr.push({ roomId: id, count: room.members.size, max: MAX_USERS, owner: room.owner, locked: !!room.pwdHash });
  }
  return arr;
}

function broadcastRooms() {
  const payload = JSON.stringify({ type: 'rooms_list', rooms: roomsList() });
  for (const w of users.values()) {
    if (w.watchRooms && w.readyState === WebSocket.OPEN) {
      w.send(payload);
    }
  }
}

function broadcastRoomUsers(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  const payload = JSON.stringify({ type: 'room_users', roomId: roomId, users: usersOf(room) });
  for (const [mUid] of room.members) {
    const w = users.get(mUid);
    if (w && w.readyState === WebSocket.OPEN) {
      w.send(payload);
    }
  }
}

function notifyNewRoom(roomId, owner, locked) {
  const payload = JSON.stringify({
    type: 'new_room',
    roomId: roomId,
    owner: owner,
    title: '🎙️ Novo grupo disponível!',
    body: '👥 ' + owner + ' criou um grupo' + (locked ? ' com senha 🔒' : '') + '. Junte-se às pessoas e converse! 💬'
  });
  for (const [u, w] of users) {
    if (u === owner || w.roomId) continue;
    if (w.readyState === WebSocket.OPEN) {
      w.send(payload);
    }
  }
}

function leaveRoom(ws) {
  const uid = ws.uid;
  const roomId = ws.roomId;
  if (!roomId) return;
  ws.roomId = null;
  const room = rooms.get(roomId);
  if (!room) return;
  const slot = room.members.get(uid);
  room.members.delete(uid);
  room.pubs.delete(uid);
  if (room.members.size === 0) {
    rooms.delete(roomId);
    broadcastRooms();
    return;
  }
  if (room.owner === uid) {
    room.owner = room.members.keys().next().value;
  }
  for (const [mUid] of room.members) {
    enviar(users.get(mUid), { type: 'user_left', roomId: roomId, uid: uid, slot: slot });
  }
  broadcastRoomUsers(roomId);
  broadcastRooms();
}

function criarSala(ws, uid, salt, hash) {
  if (ws.readyState !== WebSocket.OPEN || users.get(uid) !== ws) return;
  if (rooms.size >= MAX_ROOMS) {
    enviar(ws, { type: 'error', reason: 'server_full' });
    return;
  }
  leaveRoom(ws);
  const id = genId();
  const room = {
    owner: uid,
    members: new Map(),
    pubs: new Map(),
    pwdSalt: salt,
    pwdHash: hash,
    fails: 0,
    lockUntil: 0
  };
  rooms.set(id, room);
  const slot = freeSlot(room);
  room.members.set(uid, slot);
  ws.roomId = id;
  enviar(ws, { type: 'room_created', roomId: id, slot: slot, locked: !!hash, users: usersOf(room) });
  broadcastRooms();
  notifyNewRoom(id, uid, !!hash);
}

function entrarSala(ws, uid, id, room) {
  if (ws.readyState !== WebSocket.OPEN || users.get(uid) !== ws) return;
  if (rooms.get(id) !== room) {
    enviar(ws, { type: 'join_failed', reason: 'not_found', roomId: id });
    return;
  }

  if (room.members.has(uid)) {
    ws.roomId = id;
    enviar(ws, { type: 'room_joined', roomId: id, slot: room.members.get(uid), locked: !!room.pwdHash, users: usersOf(room) });
    return;
  }

  if (room.members.size >= MAX_USERS) {
    enviar(ws, { type: 'join_failed', reason: 'full', roomId: id });
    return;
  }

  if (ws.roomId && ws.roomId !== id) leaveRoom(ws);

  const slot = freeSlot(room);
  room.members.set(uid, slot);
  ws.roomId = id;

  enviar(ws, { type: 'room_joined', roomId: id, slot: slot, locked: !!room.pwdHash, users: usersOf(room) });
  for (const [mUid] of room.members) {
    if (mUid !== uid) {
      enviar(users.get(mUid), { type: 'user_joined', roomId: id, uid: uid, slot: slot });
    }
  }
  broadcastRoomUsers(id);
  broadcastRooms();
}

wss.on('connection', (ws, req) => {
  const ip = getIp(req);
  const total = (ipCount.get(ip) || 0) + 1;
  if (total > MAX_CONN_PER_IP) {
    ws.close(1013, 'too_many_connections');
    return;
  }
  ipCount.set(ip, total);

  let uid = null;
  ws.missed = 0;
  ws.limits = new Map();
  ws.roomId = null;
  ws.watchRooms = false;

  if (ws._socket && ws._socket.setNoDelay) ws._socket.setNoDelay(true);

  ws.on('pong', () => {
    ws.missed = 0;
  });

  ws.on('error', () => { });

  ws.on('message', (data, isBinary) => {
    ws.missed = 0;
    const binario = (typeof isBinary === 'boolean') ? isBinary : (typeof data !== 'string');

    if (binario) {
      if (!uid || !ws.roomId) return;
      if (!allowKey(ws.limits, 'audio', 120, 1000)) return;

      const room = rooms.get(ws.roomId);
      if (!room) return;
      const slot = room.members.get(uid);
      if (slot === undefined) return;

      const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (payload.length < MIN_AUDIO_FRAME || payload.length > MAX_AUDIO_FRAME) return;

      const frame = Buffer.allocUnsafe(payload.length + 1);
      frame[0] = slot;
      payload.copy(frame, 1);

      for (const [mUid] of room.members) {
        if (mUid === uid) continue;
        const t = users.get(mUid);
        if (t && t.readyState === WebSocket.OPEN && t.bufferedAmount < BACKPRESSURE_LIMIT) {
          t.send(frame, { binary: true, compress: false });
        }
      }
      return;
    }

    if (!allowKey(ws.limits, 'ctrl', 60, 1000)) {
      ws.close(4002, 'rate_limited');
      return;
    }

    let msg = null;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'register') {
      if (uid) return;

      if (String(msg.ver) !== String(PROTOCOL_VERSION)) {
        enviar(ws, { type: 'auth_failed', reason: 'update_required' });
        ws.close(4001, 'update_required');
        return;
      }

      const nome = String(msg.uid || '').trim();
      const token = String(msg.token || '');

      if (!NAME_REGEX.test(nome)) {
        enviar(ws, { type: 'auth_failed', reason: 'invalid_name' });
        ws.close(4001, 'invalid_name');
        return;
      }
      if (token.length < 16 || token.length > 128) {
        enviar(ws, { type: 'auth_failed', reason: 'invalid_token' });
        ws.close(4001, 'invalid_token');
        return;
      }

      const hash = sha256(token);
      const oldWs = users.get(nome);

      if (oldWs && oldWs !== ws && oldWs.readyState === WebSocket.OPEN && !safeEqual(oldWs.tokenHash, hash)) {
        enviar(ws, { type: 'auth_failed', reason: 'name_in_use' });
        ws.close(4001, 'name_in_use');
        return;
      }

      uid = nome;
      ws.roomId = null;
      if (oldWs && oldWs !== ws) {
        ws.roomId = oldWs.roomId || null;
        oldWs.roomId = null;
        try {
          if (oldWs.readyState === WebSocket.OPEN) oldWs.close(4000, 'replaced');
        } catch (e) { }
      }

      users.set(uid, ws);
      ws.uid = uid;
      ws.tokenHash = hash;
      ws.watchRooms = true;

      enviar(ws, { type: 'welcome', uid: uid });
      enviar(ws, { type: 'rooms_list', rooms: roomsList() });
      return;
    }

    if (!uid) return;

    if (msg.type === 'create_room') {
      const agora = Date.now();
      const ultimo = lastCreate.get(uid) || 0;
      if (agora - ultimo < CREATE_ROOM_COOLDOWN) {
        enviar(ws, { type: 'error', reason: 'rate_limited' });
        return;
      }
      if (rooms.size >= MAX_ROOMS) {
        enviar(ws, { type: 'error', reason: 'server_full' });
        return;
      }

      const pwd = msg.password;
      if (pwd === undefined || pwd === null || pwd === '') {
        lastCreate.set(uid, agora);
        criarSala(ws, uid, null, null);
        return;
      }

      if (typeof pwd !== 'string' || !PWD_REGEX.test(pwd)) {
        enviar(ws, { type: 'error', reason: 'invalid_password' });
        return;
      }

      lastCreate.set(uid, agora);
      const salt = crypto.randomBytes(16);
      hashPassword(pwd, salt).then((h) => {
        criarSala(ws, uid, salt, h);
      }).catch(() => {
        enviar(ws, { type: 'error', reason: 'server_error' });
      });
      return;
    }

    if (msg.type === 'join_room') {
      const id = String(msg.roomId || '').trim().toUpperCase();
      const room = ROOM_ID_REGEX.test(id) ? rooms.get(id) : null;

      if (!room) {
        if (!allowKey(ipLimits, ip + ':badjoin', 10, 60000)) {
          enviar(ws, { type: 'join_failed', reason: 'blocked', roomId: id });
          ws.close(4002, 'blocked');
          return;
        }
        enviar(ws, { type: 'join_failed', reason: 'not_found', roomId: id });
        return;
      }

      if (room.members.has(uid)) {
        entrarSala(ws, uid, id, room);
        return;
      }

      if (room.members.size >= MAX_USERS) {
        enviar(ws, { type: 'join_failed', reason: 'full', roomId: id });
        return;
      }

      if (!room.pwdHash) {
        entrarSala(ws, uid, id, room);
        return;
      }

      const pwd = msg.password;
      if (typeof pwd !== 'string' || pwd === '') {
        enviar(ws, { type: 'join_failed', reason: 'password_required', roomId: id });
        return;
      }

      const agora = Date.now();
      if (agora < room.lockUntil || !allowKey(ipLimits, ip + ':pwd', 8, 60000)) {
        enviar(ws, { type: 'join_failed', reason: 'blocked', roomId: id });
        return;
      }

      if (!PWD_REGEX.test(pwd)) {
        enviar(ws, { type: 'join_failed', reason: 'wrong_password', roomId: id });
        return;
      }

      hashPassword(pwd, room.pwdSalt).then((h) => {
        if (ws.readyState !== WebSocket.OPEN || users.get(uid) !== ws) return;
        if (rooms.get(id) !== room) {
          enviar(ws, { type: 'join_failed', reason: 'not_found', roomId: id });
          return;
        }
        if (crypto.timingSafeEqual(h, room.pwdHash)) {
          room.fails = 0;
          entrarSala(ws, uid, id, room);
        } else {
          room.fails++;
          if (room.fails >= 5) {
            room.fails = 0;
            room.lockUntil = Date.now() + 60000;
            enviar(ws, { type: 'join_failed', reason: 'blocked', roomId: id });
          } else {
            enviar(ws, { type: 'join_failed', reason: 'wrong_password', roomId: id });
          }
        }
      }).catch(() => {
        enviar(ws, { type: 'error', reason: 'server_error' });
      });
      return;
    }

    if (msg.type === 'e2e_pub') {
      if (!ws.roomId) return;
      const room = rooms.get(ws.roomId);
      if (!room || !room.members.has(uid)) return;
      const pub = String(msg.pub || '');
      if (pub.length < 100 || pub.length > 200 || !B64_REGEX.test(pub)) return;
      room.pubs.set(uid, pub);
      broadcastRoomUsers(ws.roomId);
      return;
    }

    if (msg.type === 'e2e_key') {
      if (!ws.roomId) return;
      const room = rooms.get(ws.roomId);
      if (!room || !room.members.has(uid)) return;
      const to = String(msg.to || '');
      const dados = String(msg.data || '');
      if (to === uid || !room.members.has(to)) return;
      if (dados.length < 20 || dados.length > 400 || !B64_REGEX.test(dados)) return;
      enviar(users.get(to), { type: 'e2e_key', from: uid, data: dados });
      return;
    }

    if (msg.type === 'leave_room' || msg.type === 'hangup') {
      leaveRoom(ws);
      enviar(ws, { type: 'left' });
      return;
    }

    if (msg.type === 'list_rooms') {
      ws.watchRooms = true;
      enviar(ws, { type: 'rooms_list', rooms: roomsList() });
      return;
    }

    if (msg.type === 'room_users') {
      const id = String(msg.roomId || '').trim().toUpperCase();
      const room = ROOM_ID_REGEX.test(id) ? rooms.get(id) : null;
      enviar(ws, { type: 'room_users', roomId: id, users: room ? usersOf(room) : [] });
      return;
    }

    if (msg.type === 'heartbeat') {
      return;
    }
  });

  ws.on('close', () => {
    const restante = (ipCount.get(ip) || 1) - 1;
    if (restante <= 0) ipCount.delete(ip);
    else ipCount.set(ip, restante);

    if (!uid) return;
    if (users.get(uid) === ws) {
      leaveRoom(ws);
      users.delete(uid);
    }
  });
});

setInterval(() => {
  for (const w of wss.clients) {
    if (w.missed >= 2) {
      w.terminate();
      continue;
    }
    w.missed++;
    try { w.ping(); } catch (e) { }
  }
}, 5000);

setInterval(() => {
  const agora = Date.now();
  for (const [k, b] of ipLimits) {
    if (agora - b.start > 120000) ipLimits.delete(k);
  }
  for (const [k, t] of lastCreate) {
    if (agora - t > 60000) lastCreate.delete(k);
  }
}, 60000);

server.listen(PORT, () => {
  console.log('Servidor rodando na porta ' + PORT);
});
