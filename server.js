'use strict';
const WebSocket = require('ws');
const http = require('http');
const crypto = require('crypto');
const net = require('net');

// ───────────── Configuração (variáveis de ambiente) ─────────────
const env = (k, d) => (process.env[k] !== undefined ? process.env[k] : d);
const num = (k, d) => (Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : d);

const PORT = env('PORT', 8080);
const PROTOCOL_VERSION = 4;
const MAX_USERS = 6;
const MAX_ROOMS = num('MAX_ROOMS', 300);
const MAX_TOTAL_CONN = num('MAX_TOTAL_CONN', 2000);
const MAX_CONN_PER_IP = num('MAX_CONN_PER_IP', 12);
const CONNECTS_PER_MIN = num('CONNECTS_PER_MIN', 40);
const MAX_PAYLOAD = 2048;
const MIN_AUDIO_FRAME = 26;
const MAX_AUDIO_FRAME = 1024;
const AUDIO_BACKPRESSURE = 12 * 1024;
const LIST_BACKPRESSURE = 64 * 1024;
const HARD_BACKPRESSURE = 1024 * 1024;
const AUTH_TIMEOUT_MS = 8000;
const IP_BAN_MS = 5 * 60 * 1000;
const EMPTY_ROOM_GRACE_MS = 10000;
const CREATE_ROOM_COOLDOWN = 10000;
const NOTIFY_PER_OWNER_MS = 5 * 60 * 1000;
const NOTIFY_GLOBAL_MS = 15000;
const NAME_TTL_MS = num('NAME_TTL_DAYS', 30) * 86400000;
const MAX_NAMES = 50000;
const NAMES_PER_KEY = 3;
const MAX_REPORTS = 500;
const CLIENT_IP_HEADER = String(env('CLIENT_IP_HEADER', '')).toLowerCase();
const BLOCK_ORIGIN = String(env('BLOCK_ORIGIN', '0')) === '1';

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_ID_REGEX = /^[A-Z0-9]{6}$/;
// sem controles, caracteres invisíveis ou inversores de texto (\p{C})
const NAME_REGEX = /^[^\p{C}\p{Zl}\p{Zp}<>]{1,30}$/u;
const B64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
const AVATAR_MAX = 300;
// Só aceita fotos hospedadas no Postimages (i.postimg.cc). Para liberar outros sites: AVATAR_HOSTS=postimg.cc,outro.com ; para liberar qualquer site https: AVATAR_HOSTS=
const AVATAR_HOSTS = String(env('AVATAR_HOSTS', 'postimg.cc')).toLowerCase().split(',').map((h) => h.trim()).filter(Boolean);

// ───────────── Utilidades ─────────────
const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : '');
const b64 = (v, min, max) => (typeof v === 'string' && v.length >= min && v.length <= max && B64_REGEX.test(v) ? v : '');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const canon = (name) => name.normalize('NFKC').toLowerCase();
/**
 * Avatar = link https público de imagem. O servidor NUNCA abre o link (sem SSRF);
 * só confere o formato. Devolve '' se for inválido (ou vazio = sem avatar).
 */
function cleanAvatar(v) {
  if (typeof v !== 'string' || v.length === 0 || v.length > AVATAR_MAX) return '';
  if (/[\u0000-\u0020\u007F-\u009F<>"'`\\]/.test(v)) return '';
  let u;
  try { u = new URL(v); } catch (e) { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return '';
  const host = u.hostname.toLowerCase();
  if (net.isIP(host) || host.startsWith('[') || !host.includes('.')) return '';
  if (/(^|\.)(localhost|local|internal|lan|home|corp|invalid|test|example)$/.test(host)) return '';
  if (AVATAR_HOSTS.length && !AVATAR_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return '';
  return u.href.length <= AVATAR_MAX ? u.href : '';
}
const maskIp = (ip) => String(ip).replace(/(\d+\.\d+\.\d+)\.\d+$/, '$1.x').replace(/(:[0-9a-f]*){3}$/i, ':x');

function log(event, extra) {
  console.log(JSON.stringify(Object.assign({ t: new Date().toISOString(), e: event }, extra || {})));
}

/** Balde de fichas: rate = fichas por segundo, burst = capacidade. */
function take(map, key, rate, burst) {
  const now = Date.now();
  let b = map.get(key);
  if (!b) {
    b = { tokens: burst, last: now, rate, burst };
    map.set(key, b);
  }
  b.tokens = Math.min(burst, b.tokens + ((now - b.last) / 1000) * rate);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// ───────────── IP real (à prova de X-Forwarded-For falsificado) ─────────────
function isPrivate(ip) {
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);
}
function cleanIp(ip) {
  return String(ip || '').trim().replace(/^::ffff:/i, '');
}
function groupIp(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = tail === undefined ? h : h.concat(Array(Math.max(0, 8 - h.length - t.length)).fill('0'), t);
  return full.slice(0, 4).join(':') + '::/64';
}
function getIp(req) {
  if (CLIENT_IP_HEADER && req.headers[CLIENT_IP_HEADER]) return groupIp(cleanIp(req.headers[CLIENT_IP_HEADER]));
  const remote = cleanIp(req.socket.remoteAddress) || 'unknown';
  // só confia no cabeçalho se a conexão veio de um proxy interno
  if (!isPrivate(remote)) return groupIp(remote);
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(cleanIp).filter(Boolean);
  // o proxy acrescenta à DIREITA; o que o cliente inventa fica à esquerda
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isPrivate(chain[i])) return groupIp(chain[i]);
  }
  return groupIp(chain[0] || remote);
}

// ───────────── Estado ─────────────
const users = new Map();      // nome canônico -> ws autenticado
const rooms = new Map();
const ipCount = new Map();
const ipBans = new Map();
const buckets = new Map();
const lastCreate = new Map();
const lastNotify = new Map();
let lastGlobalNotify = 0;
const names = new Map();       // nome canônico -> { fp, seen }  (só na memória)
const reports = [];           // últimas denúncias (só na memória)

function banIp(ip, why) {
  ipBans.set(ip, Date.now() + IP_BAN_MS);
  log('ip_ban', { ip: maskIp(ip), why });
}

// ───────────── Servidor HTTP ─────────────
const server = http.createServer((req, res) => {
  if (!take(buckets, 'http:' + getIp(req), 1, 30)) {
    res.writeHead(429);
    return res.end();
  }
  res.writeHead(200, {
    'Content-Type': 'text/plain',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Strict-Transport-Security': 'max-age=31536000'
  });
  res.end('OK');
});
server.headersTimeout = 10000;   // anti-slowloris
server.requestTimeout = 10000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 40;
server.maxConnections = MAX_TOTAL_CONN + 200;
server.on('connection', (socket) => socket.setNoDelay(true));

const wss = new WebSocket.Server({
  server,
  perMessageDeflate: false,
  maxPayload: MAX_PAYLOAD,
  verifyClient: (info, done) => {
    // recusa antes de abrir o WebSocket: mais barato sob ataque
    if (BLOCK_ORIGIN && info.req.headers['origin']) return done(false, 403);
    const ip = getIp(info.req);
    if ((ipBans.get(ip) || 0) > Date.now()) return done(false, 429);
    if (wss.clients.size >= MAX_TOTAL_CONN) return done(false, 503);
    if (!take(buckets, 'conn:' + ip, CONNECTS_PER_MIN / 60, CONNECTS_PER_MIN)) return done(false, 429);
    if ((ipCount.get(ip) || 0) >= MAX_CONN_PER_IP) return done(false, 429);
    done(true);
  }
});

// ───────────── Envio ─────────────
function sendRaw(ws, text) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > HARD_BACKPRESSURE) return ws.terminate(); // cliente que não lê: corta
  ws.send(text);
}
const send = (ws, obj) => sendRaw(ws, JSON.stringify(obj));

// ───────────── Salas ─────────────
function genId() {
  let id;
  do {
    id = '';
    for (let i = 0; i < 6; i++) id += ALPHA[crypto.randomInt(ALPHA.length)];
  } while (rooms.has(id));
  return id;
}
function freeSlot(room) {
  const used = new Set([...room.members.values()]);
  for (let i = 0; i < MAX_USERS; i++) if (!used.has(i)) return i;
  return -1;
}
function memberAvatar(key) {
  const w = users.get(key);
  return w ? w.avatar : '';
}
function memberName(room, key) {
  const w = users.get(key);
  return w ? w.name : key;
}
/** forMember=false esconde as chaves de quem só está consultando. */
function usersOf(room, forMember) {
  const arr = [];
  for (const [key, slot] of room.members) {
    const u = { uid: memberName(room, key), slot, owner: key === room.owner, avatar: memberAvatar(key) };
    if (forMember) {
      const w = users.get(key);
      const eph = room.eph.get(key);
      u.key = w ? w.idKey : '';
      u.pub = eph ? eph.pub : '';
      u.sig = eph ? eph.sig : '';
    }
    arr.push(u);
  }
  return arr;
}
function roomsList() {
  const arr = [];
  for (const [id, room] of rooms) {
    if (room.hidden || room.closed || room.members.size === 0) continue;
    arr.push({ roomId: id, count: room.members.size, max: MAX_USERS, owner: memberName(room, room.owner), avatar: memberAvatar(room.owner), locked: !!room.pwdHash });
  }
  return arr;
}

// junta várias mudanças em um único envio: rápido e sem amplificação
let listTimer = null;
function broadcastRooms() {
  if (listTimer) return;
  listTimer = setTimeout(() => {
    listTimer = null;
    const payload = JSON.stringify({ type: 'rooms_list', rooms: roomsList() });
    for (const w of users.values()) {
      if (w.watchRooms && w.bufferedAmount < LIST_BACKPRESSURE) sendRaw(w, payload);
    }
  }, 150);
}
function broadcastRoomUsers(id) {
  const room = rooms.get(id);
  if (!room) return;
  const payload = JSON.stringify({ type: 'room_users', roomId: id, users: usersOf(room, true) });
  for (const key of room.members.keys()) sendRaw(users.get(key), payload);
}
function notifyNewRoom(id, ws, locked) {
  const now = Date.now();
  if (now - lastGlobalNotify < NOTIFY_GLOBAL_MS) return;
  if (now - (lastNotify.get(ws.key) || 0) < NOTIFY_PER_OWNER_MS) return;
  lastGlobalNotify = now;
  lastNotify.set(ws.key, now);
  const payload = JSON.stringify({ type: 'new_room', roomId: id, owner: ws.name, avatar: ws.avatar, locked });
  for (const [key, w] of users) {
    if (key === ws.key || w.roomId || w.bufferedAmount >= LIST_BACKPRESSURE) continue;
    sendRaw(w, payload);
  }
}

function leaveRoom(ws, byDisconnect) {
  const id = ws.roomId;
  if (!id) return;
  ws.roomId = null;
  const room = rooms.get(id);
  if (!room) return;
  const slot = room.members.get(ws.key);
  if (slot === undefined) return;
  room.members.delete(ws.key);
  room.eph.delete(ws.key);
  if (room.members.size === 0) {
    clearTimeout(room.expire);
    if (byDisconnect) {
      // tolerância para queda de rede: a sala espera o dono voltar
      room.expire = setTimeout(() => {
        if (rooms.get(id) === room && room.members.size === 0) rooms.delete(id);
      }, EMPTY_ROOM_GRACE_MS);
    } else {
      rooms.delete(id);
    }
    broadcastRooms();
    return;
  }
  if (room.owner === ws.key) room.owner = room.members.keys().next().value;
  for (const key of room.members.keys()) {
    send(users.get(key), { type: 'user_left', roomId: id, uid: ws.name, slot });
  }
  broadcastRoomUsers(id);
  broadcastRooms();
}

function joinedMessage(type, id, room, slot) {
  return { type, roomId: id, slot, locked: !!room.pwdHash, hidden: room.hidden, closed: room.closed, salt: room.salt, users: usersOf(room, true) };
}

function enterRoom(ws, id, room) {
  if (room.members.has(ws.key)) {
    ws.roomId = id;
    return send(ws, joinedMessage('room_joined', id, room, room.members.get(ws.key)));
  }
  if (room.members.size >= MAX_USERS) return send(ws, { type: 'join_failed', reason: 'full', roomId: id });
  if (ws.roomId && ws.roomId !== id) leaveRoom(ws, false);
  clearTimeout(room.expire);
  const slot = freeSlot(room);
  room.members.set(ws.key, slot);
  room.known.add(ws.fp);
  ws.roomId = id;
  if (room.ownerFp === ws.fp || !room.members.has(room.owner)) room.owner = ws.key;
  send(ws, joinedMessage('room_joined', id, room, slot));
  for (const key of room.members.keys()) {
    if (key !== ws.key) send(users.get(key), { type: 'user_joined', roomId: id, uid: ws.name, avatar: ws.avatar, slot });
  }
  broadcastRoomUsers(id);
  broadcastRooms();
}

// ───────────── Autenticação por chave (sem senha/token reutilizável) ─────────────
function register(ws, msg) {
  const fail = (reason) => {
    send(ws, { type: 'auth_failed', reason });
    ws.close(4001, reason);
  };
  if (msg.ver !== PROTOCOL_VERSION && msg.ver !== String(PROTOCOL_VERSION)) return fail('update_required');

  const name = str(msg.uid, 64).trim();
  if (!NAME_REGEX.test(name)) return fail('invalid_name');
  const idKey = b64(msg.key, 80, 200);
  const sig = b64(msg.sig, 60, 120);
  if (!idKey || !sig) return fail('invalid_key');

  try {
    const pub = crypto.createPublicKey({ key: Buffer.from(idKey, 'base64'), format: 'der', type: 'spki' });
    const details = pub.asymmetricKeyDetails || {};
    if (pub.asymmetricKeyType !== 'ec' || (details.namedCurve && details.namedCurve !== 'prime256v1')) return fail('invalid_key');
    const data = Buffer.from('azus-auth|4|' + ws.nonce + '|' + name, 'utf8');
    if (!crypto.verify('sha256', data, pub, Buffer.from(sig, 'base64'))) return fail('bad_signature');
  } catch (e) {
    return fail('invalid_key');
  }

  const key = canon(name);
  const fp = sha256(idKey);
  const owner = names.get(key);
  const expired = owner && Date.now() - owner.seen > NAME_TTL_MS && !users.has(key);

  if (owner && !expired && owner.fp !== fp) return fail('name_in_use');
  if (!owner || expired) {
    let mine = 0;
    for (const v of names.values()) if (v.fp === fp) mine++;
    if (mine >= NAMES_PER_KEY || names.size >= MAX_NAMES) return fail('name_limit');
    if (!take(buckets, 'newname:' + ws.ip, 20 / 3600, 20)) return fail('rate_limited');
  }
  names.set(key, { fp, seen: Date.now() });

  ws.name = name;
  ws.key = key;
  ws.fp = fp;
  ws.idKey = idKey;
  ws.avatar = cleanAvatar(msg.avatar); // avatar inválido é ignorado: não derruba o login
  ws.watchRooms = true;
  clearTimeout(ws.authTimer);

  const old = users.get(key);
  users.set(key, ws);
  if (old && old !== ws) {
    ws.roomId = old.roomId || null; // mesma chave: é o mesmo aparelho reconectando
    old.roomId = null;
    old.close(4000, 'replaced');
  }
  send(ws, { type: 'welcome', uid: name });
  send(ws, { type: 'rooms_list', rooms: roomsList() });
}

// ───────────── Comandos ─────────────
function createRoom(ws, msg) {
  const now = Date.now();
  if (now - (lastCreate.get(ws.fp) || 0) < CREATE_ROOM_COOLDOWN || !take(buckets, 'create:' + ws.ip, 10 / 60, 10)) {
    return send(ws, { type: 'error', reason: 'rate_limited' });
  }
  if (rooms.size >= MAX_ROOMS) return send(ws, { type: 'error', reason: 'server_full' });

  let pwdHash = null;
  let salt = '';
  if (msg.password !== undefined && msg.password !== '') {
    // "password" é um verificador derivado no aparelho; a senha em si nunca chega aqui
    const verifier = b64(msg.password, 43, 44);
    salt = b64(msg.salt, 22, 24);
    if (!verifier || !salt) return send(ws, { type: 'error', reason: 'invalid_password' });
    pwdHash = crypto.createHash('sha256').update(verifier).digest();
  }
  lastCreate.set(ws.fp, now);
  leaveRoom(ws, false);
  const id = genId();
  const room = {
    owner: ws.key, ownerFp: ws.fp,
    members: new Map(), eph: new Map(),
    known: new Set([ws.fp]), banned: new Set(),
    hidden: msg.hidden === true || msg.hidden === '1',
    closed: false, salt, pwdHash, expire: null
  };
  rooms.set(id, room);
  room.members.set(ws.key, 0);
  ws.roomId = id;
  send(ws, joinedMessage('room_created', id, room, 0));
  broadcastRooms();
  if (!room.hidden) notifyNewRoom(id, ws, !!pwdHash);
}

function joinRoom(ws, msg) {
  const id = str(msg.roomId, 16).trim().toUpperCase();
  const room = ROOM_ID_REGEX.test(id) ? rooms.get(id) : null;
  const deny = (reason, extra) => send(ws, Object.assign({ type: 'join_failed', reason, roomId: id }, extra));

  if (!room) {
    // trava quem tenta adivinhar IDs
    if (!take(buckets, 'badjoin:' + ws.ip, 10 / 60, 10)) {
      deny('blocked');
      banIp(ws.ip, 'room_scan');
      return ws.close(4002, 'blocked');
    }
    return deny('not_found');
  }
  if (room.banned.has(ws.fp) || room.banned.has(ws.key)) return deny('banned');
  if (room.members.has(ws.key)) return enterRoom(ws, id, room);
  if (room.closed && !room.known.has(ws.fp)) return deny('room_locked');
  if (room.members.size >= MAX_USERS) return deny('full');
  if (!room.pwdHash) return enterRoom(ws, id, room);

  const verifier = b64(msg.password, 43, 44);
  if (!verifier) return deny('password_required', { salt: room.salt });
  // bloqueia só quem erra, sem trancar a sala para os outros
  const tries = take(buckets, 'pwd:' + ws.ip + ':' + id, 1 / 30, 5) &&
    take(buckets, 'pwdip:' + ws.ip, 8 / 60, 16);
  if (!tries) return deny('blocked');
  const hash = crypto.createHash('sha256').update(verifier).digest();
  if (!crypto.timingSafeEqual(hash, room.pwdHash)) return deny('wrong_password', { salt: room.salt });
  enterRoom(ws, id, room);
}

function moderate(ws, msg) {
  const room = ws.roomId && rooms.get(ws.roomId);
  if (!room || room.owner !== ws.key) return send(ws, { type: 'error', reason: 'not_owner' });
  const id = ws.roomId;

  if (msg.type === 'set_closed') {
    room.closed = msg.closed === true || msg.closed === '1';
    for (const key of room.members.keys()) send(users.get(key), { type: 'room_state', roomId: id, closed: room.closed });
    return broadcastRooms();
  }
  const targetKey = canon(str(msg.uid, 64));
  const target = users.get(targetKey);
  if (targetKey === ws.key || !room.members.has(targetKey) || !target) return;
  room.known.delete(target.fp);
  const ban = msg.type === 'ban';
  if (ban && room.banned.size < 200) {
    room.banned.add(target.fp);
    room.banned.add(targetKey);
  }
  send(target, { type: 'kicked', roomId: id, banned: ban });
  leaveRoom(target, false);
}

function report(ws, msg) {
  if (!take(buckets, 'report:' + ws.fp, 1 / 120, 5)) return send(ws, { type: 'error', reason: 'rate_limited' });
  const target = str(msg.uid, 64);
  if (!target) return;
  const entry = JSON.stringify({
    t: new Date().toISOString(), from: ws.name, against: target,
    against_fp: (users.get(canon(target)) || {}).fp || '',
    room: ws.roomId || '', reason: str(msg.reason, 200)
  });
  reports.push(entry);
  if (reports.length > MAX_REPORTS) reports.shift();
  console.log('REPORT ' + entry); // fica no log do provedor; nada é gravado em arquivo
  log('report', { against: target });
  send(ws, { type: 'report_received' });
}

const handlers = {
  create_room: createRoom,
  join_room: joinRoom,
  kick: moderate,
  ban: moderate,
  set_closed: moderate,
  report,
  set_avatar(ws, msg) {
    if (!take(ws.limits, 'avatar', 1 / 10, 3)) return send(ws, { type: 'error', reason: 'rate_limited' });
    const raw = msg.avatar === undefined || msg.avatar === '' ? '' : msg.avatar;
    const url = cleanAvatar(raw);
    if (raw !== '' && !url) return send(ws, { type: 'error', reason: 'invalid_avatar' });
    ws.avatar = url;
    send(ws, { type: 'avatar_set', avatar: url });
    if (ws.roomId) broadcastRoomUsers(ws.roomId);
    broadcastRooms();
  },
  e2e_pub(ws, msg) {
    const room = ws.roomId && rooms.get(ws.roomId);
    if (!room || !room.members.has(ws.key)) return;
    const pub = b64(msg.pub, 100, 200);
    const sig = b64(msg.sig, 60, 120);
    if (!pub || !sig) return strike(ws);
    const prev = room.eph.get(ws.key);
    if (prev && prev.pub === pub) return;
    if (!take(ws.limits, 'eph', 1, 5)) return;
    room.eph.set(ws.key, { pub, sig });
    broadcastRoomUsers(ws.roomId);
  },
  e2e_key(ws, msg) {
    const room = ws.roomId && rooms.get(ws.roomId);
    if (!room || !room.members.has(ws.key)) return;
    const to = canon(str(msg.to, 64));
    const data = b64(msg.data, 20, 200);
    if (to === ws.key || !room.members.has(to) || !data) return;
    send(users.get(to), { type: 'e2e_key', from: ws.name, data });
  },
  leave_room(ws) {
    leaveRoom(ws, false);
    send(ws, { type: 'left' });
  },
  list_rooms(ws) {
    ws.watchRooms = true;
    if (take(ws.limits, 'list', 2, 5)) send(ws, { type: 'rooms_list', rooms: roomsList() });
  },
  unwatch_rooms(ws) {
    ws.watchRooms = false;
  },
  room_users(ws, msg) {
    if (!take(ws.limits, 'ru', 3, 10)) return;
    const id = str(msg.roomId, 16).trim().toUpperCase();
    let room = ROOM_ID_REGEX.test(id) ? rooms.get(id) : null;
    const member = !!room && room.members.has(ws.key);
    if (room && room.hidden && !member) room = null;
    send(ws, { type: 'room_users', roomId: id, users: room ? usersOf(room, member) : [] });
  },
  heartbeat() { }
};
handlers.hangup = handlers.leave_room;

function strike(ws) {
  if (++ws.strikes >= 20) {
    banIp(ws.ip, 'abuse');
    ws.close(4002, 'abuse');
  }
}

function relayAudio(ws, data) {
  if (!ws.roomId) return;
  if (data.length < MIN_AUDIO_FRAME || data.length > MAX_AUDIO_FRAME) return strike(ws);
  if (!take(ws.limits, 'audio', 55, 100)) return;
  const room = rooms.get(ws.roomId);
  if (!room) return;
  const slot = room.members.get(ws.key);
  if (slot === undefined) return;
  const frame = Buffer.allocUnsafe(data.length + 1);
  frame[0] = slot;
  data.copy(frame, 1);
  for (const key of room.members.keys()) {
    if (key === ws.key) continue;
    const t = users.get(key);
    // receptor lento perde quadros em vez de acumular atraso
    if (t && t.readyState === WebSocket.OPEN && t.bufferedAmount < AUDIO_BACKPRESSURE) {
      t.send(frame, { binary: true, compress: false });
    }
  }
}

// ───────────── Conexões ─────────────
let ipSamples = 0;
wss.on('connection', (ws, req) => {
  const ip = getIp(req);
  ipCount.set(ip, (ipCount.get(ip) || 0) + 1);
  if (ipSamples < 3) {
    ipSamples++;
    log('ip_check', { detected: maskIp(ip), hint: 'deve ser o IP do usuario; se for sempre o mesmo, configure CLIENT_IP_HEADER' });
  }
  Object.assign(ws, { ip, avatar: '', missed: 0, strikes: 0, limits: new Map(), roomId: null, key: null, watchRooms: false });
  ws.nonce = crypto.randomBytes(32).toString('base64');
  ws.authTimer = setTimeout(() => ws.close(4001, 'auth_timeout'), AUTH_TIMEOUT_MS);
  send(ws, { type: 'hello', ver: PROTOCOL_VERSION, nonce: ws.nonce });

  ws.on('pong', () => { ws.missed = 0; });
  ws.on('error', () => { });

  ws.on('message', (data, isBinary) => {
    try {
      ws.missed = 0;
      // socket substituído não age mais
      if (ws.key && users.get(ws.key) !== ws) return;
      if (isBinary) {
        if (ws.key) relayAudio(ws, data);
        else strike(ws);
        return;
      }
      if (!take(ws.limits, 'ctrl', 20, 60)) return ws.close(4002, 'rate_limited');
      let msg = null;
      try { msg = JSON.parse(data.toString()); } catch (e) { return strike(ws); }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return strike(ws);

      if (msg.type === 'register') {
        if (ws.key || ws.registerTried) return strike(ws);
        ws.registerTried = true;
        return register(ws, msg);
      }
      if (!ws.key) return strike(ws);
      if (!Object.prototype.hasOwnProperty.call(handlers, msg.type)) return strike(ws);
      handlers[msg.type](ws, msg);
    } catch (e) {
      log('handler_error', { msg: e.message });
      strike(ws);
    }
  });

  ws.on('close', () => {
    clearTimeout(ws.authTimer);
    const rest = (ipCount.get(ip) || 1) - 1;
    if (rest <= 0) ipCount.delete(ip);
    else ipCount.set(ip, rest);
    if (ws.key && users.get(ws.key) === ws) {
      leaveRoom(ws, true);
      users.delete(ws.key);
      const n = names.get(ws.key);
      if (n) n.seen = Date.now();
    }
  });
});

setInterval(() => {
  for (const w of wss.clients) {
    if (w.missed >= 2) { w.terminate(); continue; }
    w.missed++;
    try { w.ping(); } catch (e) { }
  }
}, 5000).unref();

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) {
    if (b.tokens + ((now - b.last) / 1000) * b.rate >= b.burst) buckets.delete(k);
  }
  for (const [k, t] of ipBans) if (t < now) ipBans.delete(k);
  for (const [k, t] of lastCreate) if (now - t > 60000) lastCreate.delete(k);
  for (const [k, t] of lastNotify) if (now - t > NOTIFY_PER_OWNER_MS) lastNotify.delete(k);
  for (const [k, v] of names) {
    if (now - v.seen > NAME_TTL_MS && !users.has(k)) names.delete(k);
  }
}, 60000).unref();

process.on('uncaughtException', (e) => log('uncaught', { msg: e.message }));
process.on('unhandledRejection', (e) => log('unhandled', { msg: String(e) }));

server.listen(PORT, () => log('listening', { port: PORT, protocol: PROTOCOL_VERSION }));
