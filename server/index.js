import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';

// ============================================================================
// Configuration
// ============================================================================
const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR || path.resolve('./data');
const ROOM_PASSCODE = (process.env.ROOM_PASSCODE || 'dfg2027').trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const MOTD = process.env.MOTD || 'Welcome to DFG Zero Hour Online! Private multiplayer server powered by DFGaming.';
const TURN_HOST = (process.env.TURN_HOST || '').trim();
const TURN_PORT = parseInt(process.env.TURN_PORT || '3478', 10);
const TURN_SECRET = (process.env.TURN_SECRET || '').trim();
const STUN_SERVERS_OVERRIDE = (process.env.STUN_SERVERS || '').trim();
const TURN_SERVERS_OVERRIDE = (process.env.TURN_SERVERS || '').trim();
const SESSION_TTL_SEC = 24 * 60 * 60;       // 24 hours
const REFRESH_TTL_SEC = 30 * 24 * 60 * 60;  // 30 days

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadOrCreateSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  const keyPath = path.join(DATA_DIR, 'jwt.secret');
  if (fs.existsSync(keyPath)) {
    return fs.readFileSync(keyPath, 'utf8').trim();
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyPath, secret, { mode: 0o600 });
  return secret;
}

const JWT_SECRET = loadOrCreateSecret();

// ============================================================================
// Persistent User Store (JSON in DATA_DIR/users.json)
// ============================================================================
const USERS_PATH = path.join(DATA_DIR, 'users.json');
let userStore = { nextUserId: 1001, users: {} };

function loadUsers() {
  if (!fs.existsSync(USERS_PATH)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(USERS_PATH, 'utf8'));
    if (parsed && typeof parsed.nextUserId === 'number' && parsed.users) {
      userStore = parsed;
    }
  } catch (err) {
    console.error('[Store] Failed to load users.json, starting fresh:', err.message);
  }
}

function saveUsers() {
  const tmp = USERS_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(userStore, null, 2));
  fs.renameSync(tmp, USERS_PATH);
}

loadUsers();

function findOrCreateUser(nickname) {
  const clean = String(nickname || '').trim().replace(/[^\w \-\[\].]/g, '').slice(0, 24);
  if (clean.length < 2) return null;
  const key = clean.toLowerCase();
  let user = Object.values(userStore.users).find((u) => u.key === key);
  if (!user) {
    const id = userStore.nextUserId++;
    user = {
      user_id: id,
      key,
      display_name: clean,
      is_admin: id === 1001,
      created_at: new Date().toISOString(),
    };
    userStore.users[String(id)] = user;
    saveUsers();
    console.log(`[Auth] Created user #${id} (${clean})`);
  } else if (user.display_name !== clean) {
    user.display_name = clean;
    saveUsers();
  }
  return user;
}

function getUserById(id) {
  return userStore.users[String(id)] || null;
}

// ============================================================================
// Minimal HS256 JWT (matches C++ TokenExpirySeconds exp parsing)
// ============================================================================
function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signJwt(payload, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSec }));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ============================================================================
// STUN / TURN Helpers (standard coturn use-auth-secret REST credentials)
// ============================================================================
function getStunServers() {
  if (STUN_SERVERS_OVERRIDE) return STUN_SERVERS_OVERRIDE;
  const list = [];
  if (TURN_HOST) list.push(`stun:${TURN_HOST}:${TURN_PORT}`);
  list.push('stun:stun.l.google.com:19302');
  return list.join(',');
}

function getTurnServers() {
  if (TURN_SERVERS_OVERRIDE) return TURN_SERVERS_OVERRIDE;
  if (TURN_HOST) return `turn:${TURN_HOST}:${TURN_PORT}`;
  return '';
}

function mintTurnCredentials(userId) {
  if (!TURN_HOST || !TURN_SECRET) {
    return { turn_username: '', turn_token: '' };
  }
  const expiry = Math.floor(Date.now() / 1000) + 12 * 3600;
  const username = `${expiry}:${userId}`;
  const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
  return { turn_username: username, turn_token: credential };
}

function resolveWsUri(req) {
  if (PUBLIC_BASE_URL) {
    const wsBase = PUBLIC_BASE_URL.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    return `${wsBase}/ws`;
  }
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const scheme = xfProto === 'https' ? 'wss' : 'ws';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${scheme}://${host}/ws`;
}

// ============================================================================
// Protocol Constants (Exact match to OnlineServices_Init.h / GameInfo.h)
// ============================================================================
const MSG = {
  NETWORK_ROOM_CHAT_FROM_CLIENT: 1,
  NETWORK_ROOM_CHAT_FROM_SERVER: 2,
  NETWORK_ROOM_CHANGE_ROOM: 3,
  NETWORK_ROOM_MEMBER_LIST_UPDATE: 4,
  NETWORK_ROOM_MARK_READY: 5,
  LOBBY_CURRENT_LOBBY_UPDATE: 6,
  NETWORK_ROOM_LOBBY_LIST_UPDATE: 7,
  PLAYER_NAME_CHANGE: 9,
  LOBBY_ROOM_CHAT_FROM_CLIENT: 10,
  LOBBY_CHAT_FROM_SERVER: 11,
  NETWORK_SIGNAL: 12,
  START_GAME: 13,
  PING: 14,
  PONG: 15,
  NETWORK_CONNECTION_START_SIGNALLING: 17,
  NETWORK_CONNECTION_DISCONNECT_PLAYER: 18,
  NETWORK_CONNECTION_CLIENT_REQUEST_SIGNALLING: 19,
  START_GAME_COUNTDOWN_STARTED: 23,
  LOBBY_REMOVE_PASSWORD: 24,
  LOBBY_CHANGE_PASSWORD: 25,
  FULL_MESH_CONNECTIVITY_CHECK_HOST_REQUESTS_BEGIN: 26,
  FULL_MESH_CONNECTIVITY_CHECK_RESPONSE: 27,
  FULL_MESH_CONNECTIVITY_CHECK_RESPONSE_COMPLETE_TO_HOST: 28,
  SOCIAL_SUBSCRIBE_REALTIME_UPDATES: 33,
  SOCIAL_UNSUBSCRIBE_REALTIME_UPDATES: 34,
  SOCIAL_FRIENDS_OVERALL_STATUS_UPDATE: 35,
};

const SLOT = {
  OPEN: 0,
  CLOSED: 1,
  EASY_AI: 2,
  MED_AI: 3,
  BRUTAL_AI: 4,
  PLAYER: 5,
};

const LOBBY_FIELD = {
  LOBBY_MAP: 0,
  MY_SIDE: 1,
  MY_COLOR: 2,
  MY_START_POS: 3,
  MY_TEAM: 4,
  LOBBY_STARTING_CASH: 5,
  LOBBY_LIMIT_SUPERWEAPONS: 6,
  HOST_ACTION_FORCE_START: 7,
  LOCAL_PLAYER_HAS_MAP: 8,
  HOST_ACTION_KICK_USER: 11,
  HOST_ACTION_SET_SLOT_STATE: 12,
  AI_SIDE: 13,
  AI_COLOR: 14,
  AI_TEAM: 15,
  AI_START_POS: 16,
  MAX_CAMERA_HEIGHT: 17,
  JOINABILITY: 18,
};

// ============================================================================
// Live In-Memory State (Rooms, Lobbies, WebSocket Sessions, Mesh Checks)
// ============================================================================
const ROOMS = [
  { id: 1, name: 'DFGaming Main Lobby', flags: 1 },
  { id: 2, name: 'Private Friends Room', flags: 0 },
];

const wsByUser = new Map();      // userId -> { ws, user, roomId, lobbyId }
const lobbies = new Map();       // lobbyId -> Lobby
const pendingMeshChecks = new Map(); // lobbyId -> { checkId, hostId, expected: Set<int>, reports: Map<int, Set<int>>, timer }
let nextLobbyId = 1;
let nextMatchId = 10000;
let nextMeshCheckId = 1;

function sendWs(userId, obj) {
  const client = wsByUser.get(userId);
  if (!client || client.ws.readyState !== 1) return false;
  // IMPORTANT: C++ WebSocket::Tick() ignores CURLWS_BINARY and only parses CURLWS_TEXT!
  client.ws.send(JSON.stringify(obj));
  return true;
}

function broadcastRoomMembers(roomId) {
  if (roomId <= 0) return;
  const members = [];
  for (const client of wsByUser.values()) {
    if (client.roomId === roomId) {
      members.push({
        UserID: client.user.user_id,
        Name: client.user.display_name,
        IsAdmin: Boolean(client.user.is_admin),
      });
    }
  }
  for (const client of wsByUser.values()) {
    if (client.roomId === roomId) {
      sendWs(client.user.user_id, {
        msg_id: MSG.NETWORK_ROOM_MEMBER_LIST_UPDATE,
        members,
      });
    }
  }
}

function broadcastLobbyListDirty() {
  for (const client of wsByUser.values()) {
    sendWs(client.user.user_id, { msg_id: MSG.NETWORK_ROOM_LOBBY_LIST_UPDATE });
  }
}

function broadcastLobbyUpdated(lobby) {
  for (const m of lobby.members) {
    if (m.SlotState === SLOT.PLAYER && m.UserID !== -1) {
      sendWs(m.UserID, { msg_id: MSG.LOBBY_CURRENT_LOBBY_UPDATE });
    }
  }
}

function makeEmptySlot(slotIndex, slotState) {
  return {
    UserID: -1,
    DisplayName: '',
    IsReady: false,
    Port: 0,
    Side: -1,
    Color: -1,
    Team: -1,
    StartingPosition: -1,
    HasMap: true,
    SlotState: slotState,
    SlotIndex: slotIndex,
    Region: 'DFG',
  };
}

function countHumanPlayers(lobby) {
  return lobby.members.filter((m) => m.SlotState === SLOT.PLAYER && m.UserID !== -1).length;
}

function serializeLobbyForList(lobby) {
  return {
    LobbyID: lobby.lobbyID,
    Owner: lobby.owner,
    Name: lobby.name,
    MapName: lobby.map_name,
    MapPath: lobby.map_path,
    IsMapOfficial: lobby.map_official,
    NumCurrentPlayers: countHumanPlayers(lobby),
    MaxPlayers: lobby.max_players,
    IsVanillaTeamsOnly: lobby.vanilla_teams,
    StartingCash: lobby.starting_cash,
    IsLimitSuperweapons: lobby.limit_superweapons,
    IsTrackingStats: lobby.track_stats,
    IsPassworded: lobby.passworded,
    AllowObservers: lobby.allow_observers,
    MaximumCameraHeight: lobby.max_cam_height,
    ExeCRC: lobby.exe_crc,
    IniCRC: lobby.ini_crc,
    MatchID: lobby.match_id,
    LobbyType: 0,
    Region: 'DFG',
    Members: lobby.members
      .filter((m) => m.SlotState === SLOT.PLAYER && m.UserID !== -1)
      .map((m) => ({
        UserID: m.UserID,
        DisplayName: m.DisplayName,
        IsReady: m.IsReady,
        SlotIndex: m.SlotIndex,
        SlotState: m.SlotState,
        Region: m.Region,
      })),
  };
}

function serializeLobbyDetail(lobby) {
  return {
    LobbyID: lobby.lobbyID,
    Owner: lobby.owner,
    Name: lobby.name,
    MapName: lobby.map_name,
    MapPath: lobby.map_path,
    IsMapOfficial: lobby.map_official,
    NumCurrentPlayers: countHumanPlayers(lobby),
    MaxPlayers: lobby.max_players,
    IsVanillaTeamsOnly: lobby.vanilla_teams,
    RNGSeed: lobby.rng_seed,
    StartingCash: lobby.starting_cash,
    IsLimitSuperweapons: lobby.limit_superweapons,
    IsTrackingStats: lobby.track_stats,
    IsPassworded: lobby.passworded,
    AllowObservers: lobby.allow_observers,
    MaximumCameraHeight: lobby.max_cam_height,
    ExeCRC: lobby.exe_crc,
    IniCRC: lobby.ini_crc,
    MatchID: lobby.match_id,
    LobbyType: 0,
    Region: 'DFG',
    Members: lobby.members,
  };
}

function resetNonHostReady(lobby) {
  for (const m of lobby.members) {
    if (m.SlotState === SLOT.PLAYER && m.UserID !== lobby.owner) {
      m.IsReady = false;
    }
  }
}

function removeUserFromLobby(userId, lobbyId) {
  const lobby = lobbies.get(lobbyId);
  if (!lobby) return;
  const idx = lobby.members.findIndex((m) => m.SlotState === SLOT.PLAYER && m.UserID === userId);
  if (idx === -1) return;

  const slotIndex = lobby.members[idx].SlotIndex;
  lobby.members[idx] = makeEmptySlot(slotIndex, slotIndex < lobby.max_players ? SLOT.OPEN : SLOT.CLOSED);

  const client = wsByUser.get(userId);
  if (client && client.lobbyId === lobbyId) client.lobbyId = -1;

  const remainingHumans = lobby.members.filter((m) => m.SlotState === SLOT.PLAYER && m.UserID !== -1);
  if (remainingHumans.length === 0) {
    lobbies.delete(lobbyId);
    console.log(`[Lobby] #${lobbyId} closed (empty)`);
    broadcastLobbyListDirty();
    return;
  }

  // Notify remaining peers to close P2P handle
  for (const peer of remainingHumans) {
    sendWs(peer.UserID, {
      msg_id: MSG.NETWORK_CONNECTION_DISCONNECT_PLAYER,
      lobby_id: lobbyId,
      user_id: userId,
    });
  }

  // Migrate host if owner left
  if (lobby.owner === userId) {
    lobby.owner = remainingHumans[0].UserID;
    remainingHumans[0].IsReady = true;
    console.log(`[Lobby] #${lobbyId} migrated host to #${lobby.owner}`);
  }

  broadcastLobbyUpdated(lobby);
  broadcastLobbyListDirty();
}

function getUserLobby(userId) {
  for (const lobby of lobbies.values()) {
    if (lobby.members.some((m) => m.SlotState === SLOT.PLAYER && m.UserID === userId)) {
      return lobby;
    }
  }
  return null;
}

// ============================================================================
// HTTP Helpers
// ============================================================================
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total <= 1024 * 1024) chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function getBearerUser(req, expectedType = 'session') {
  const auth = String(req.headers.authorization || '');
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  const payload = verifyJwt(token);
  if (!payload || !payload.uid) return null;
  if (expectedType && payload.typ !== expectedType) return null;
  return getUserById(payload.uid);
}

function makeAuthPayload(req, user) {
  const session_token = signJwt({ uid: user.user_id, name: user.display_name, typ: 'session' }, SESSION_TTL_SEC);
  const refresh_token = signJwt({ uid: user.user_id, name: user.display_name, typ: 'refresh' }, REFRESH_TTL_SEC);
  return {
    result: 1, // EAuthResponseResult::SUCCEEDED
    session_token,
    refresh_token,
    user_id: user.user_id,
    display_name: user.display_name,
    ws_uri: resolveWsUri(req),
    stun_servers: getStunServers(),
    turn_servers: getTurnServers(),
  };
}

// ============================================================================
// HTTP Server (matches /env/prod/contract/1/*)
// ============================================================================
const PREFIX = '/env/prod/contract/1/';

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();

  // Health & root status page
  if (pathname === '/' || pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      server: 'dfg-zerohour-online',
      players_online: wsByUser.size,
      active_lobbies: lobbies.size,
      stun_servers: getStunServers(),
      turn_configured: Boolean(TURN_HOST && TURN_SECRET),
    });
  }

  if (!pathname.startsWith(PREFIX)) {
    return sendJson(res, 404, { error: 'Not found' });
  }

  const route = pathname.slice(PREFIX.length);

  // --- Public / Auth endpoints ---
  if (route === 'DirectLogin' && method === 'POST') {
    const body = await readJsonBody(req);
    if (ROOM_PASSCODE && !safeEqual(body.passcode, ROOM_PASSCODE)) {
      return sendJson(res, 401, { result: 2, error: 'Invalid server passcode.' });
    }
    const user = findOrCreateUser(body.nickname);
    if (!user) {
      return sendJson(res, 400, { result: 2, error: 'Nickname must be at least 2 letters or numbers.' });
    }
    console.log(`[Auth] DirectLogin OK: #${user.user_id} (${user.display_name})`);
    return sendJson(res, 200, makeAuthPayload(req, user));
  }

  if (route === 'LoginWithToken' && method === 'POST') {
    const user = getBearerUser(req, 'refresh');
    if (!user) {
      return sendJson(res, 401, { result: 2, error: 'Session expired. Please sign in again.' });
    }
    return sendJson(res, 200, makeAuthPayload(req, user));
  }

  if (route === 'RefreshToken' && method === 'POST') {
    const user = getBearerUser(req, 'refresh');
    if (!user) {
      return sendJson(res, 401, { error: 'Invalid refresh token' });
    }
    const auth = makeAuthPayload(req, user);
    return sendJson(res, 200, {
      session_token: auth.session_token,
      refresh_token: auth.refresh_token,
    });
  }

  if (route === 'MOTD' && method === 'GET') {
    return sendJson(res, 200, { MOTD });
  }

  if (route === 'ServiceConfig' && method === 'GET') {
    return sendJson(res, 200, {
      retry_signalling: true,
      use_mapped_port: true,
      min_run_ahead_frames: 4,
      ra_update_frequency_frames: 10,
      relay_all_traffic: false,
      ra_slack_percent: 20,
      frame_grouping_frames: 2,
      enable_host_migration: true,
      network_do_immediate_flush_per_frame: true,
      network_send_flags: -1,
      network_latency_logic_model: 0,
      use_default_config: false,
      ra_slack_override_percent_in_default: 10,
      do_probes: false,
      do_replay_upload: false,
      network_mesh_histogram_duration: 20000,
      ibra_ra_tweaks: false,
      ibra_minslack_default: 0.25,
      ibra_maxslack_default: 1.0,
      ibra_minslack_greaterthan300ms: 0.35,
      ibra_maxslack_greaterthan300ms: 1.0,
      ibra_minslack_greaterthan200ms: 0.3,
      ibra_maxslack_greaterthan200ms: 1.0,
    });
  }

  if (route === 'VersionCheck' && method === 'POST') {
    return sendJson(res, 200, {
      result: 0, // EVersionCheckResponseResult::OK
      patcher_name: '',
      patcher_path: '',
      patcher_size: 0,
    });
  }

  // --- Authenticated game endpoints ---
  const user = getBearerUser(req, 'session');
  if (!user) {
    return sendJson(res, 401, { error: 'Unauthorized' });
  }

  if (route.startsWith('User/') && method === 'DELETE') {
    const existing = getUserLobby(user.user_id);
    if (existing) removeUserFromLobby(user.user_id, existing.lobbyID);
    return sendJson(res, 200, { ok: true });
  }

  if (route === 'Rooms' && method === 'GET') {
    return sendJson(res, 200, { rooms: ROOMS });
  }

  if (route === 'Lobbies' && method === 'GET') {
    const list = Array.from(lobbies.values())
      .filter((l) => !l.inProgress)
      .map(serializeLobbyForList);
    return sendJson(res, 200, {
      latencies: list.map(() => 25),
      playerlatencies: Array.from(wsByUser.keys()).map((uid) => ({ user_id: uid, latency: 25 })),
      lobbies: list,
    });
  }

  if (route === 'Lobbies' && method === 'PUT') {
    const body = await readJsonBody(req);
    const prev = getUserLobby(user.user_id);
    if (prev) removeUserFromLobby(user.user_id, prev.lobbyID);

    const lobbyID = nextLobbyId++;
    const maxPlayers = Math.max(2, Math.min(8, Number(body.max_players) || 8));
    const members = [];
    for (let i = 0; i < 8; i++) {
      if (i === 0) {
        members.push({
          UserID: user.user_id,
          DisplayName: user.display_name,
          IsReady: true,
          Port: Number(body.preferred_port) || 0,
          Side: -1,
          Color: -1,
          Team: -1,
          StartingPosition: -1,
          HasMap: true,
          SlotState: SLOT.PLAYER,
          SlotIndex: 0,
          Region: 'DFG',
        });
      } else {
        members.push(makeEmptySlot(i, i < maxPlayers ? SLOT.OPEN : SLOT.CLOSED));
      }
    }

    const lobby = {
      lobbyID,
      owner: user.user_id,
      name: String(body.name || `${user.display_name}'s Game`),
      map_name: String(body.map_name || 'Tournament Desert'),
      map_path: String(body.map_path || 'Tournament Desert\\Tournament Desert.map'),
      map_official: body.map_official !== false,
      max_players: maxPlayers,
      vanilla_teams: Boolean(body.vanilla_teams),
      starting_cash: Number(body.starting_cash) || 10000,
      limit_superweapons: Boolean(body.limit_superweapons),
      track_stats: Boolean(body.track_stats),
      allow_observers: Boolean(body.allow_observers),
      max_cam_height: Number(body.max_cam_height) || 310,
      exe_crc: Number(body.exe_crc) || 0,
      ini_crc: Number(body.ini_crc) || 0,
      match_id: 0,
      rng_seed: crypto.randomInt(1, 0x7fffffff),
      passworded: Boolean(body.passworded),
      password: String(body.password || ''),
      joinability: 0,
      inProgress: false,
      members,
    };

    lobbies.set(lobbyID, lobby);
    const client = wsByUser.get(user.user_id);
    if (client) client.lobbyId = lobbyID;

    console.log(`[Lobby] #${lobbyID} created by #${user.user_id} (${user.display_name}): "${lobby.name}"`);
    broadcastLobbyListDirty();

    const turn = mintTurnCredentials(user.user_id);
    return sendJson(res, 200, {
      result: 1, // ECreateLobbyResponseResult::SUCCEEDED
      lobby_id: lobbyID,
      turn_username: turn.turn_username,
      turn_token: turn.turn_token,
    });
  }

  // Lobby/{id} routes
  const lobbyMatch = /^Lobby\/(\d+)$/.exec(route);
  if (lobbyMatch) {
    const lobbyId = parseInt(lobbyMatch[1], 10);
    const lobby = lobbies.get(lobbyId);

    if (method === 'GET') {
      if (!lobby) return sendJson(res, 404, { error: 'Lobby not found' });
      return sendJson(res, 200, { lobby: serializeLobbyDetail(lobby) });
    }

    if (method === 'PUT') {
      // Join lobby
      if (!lobby || lobby.inProgress) {
        return sendJson(res, 404, { success: false, turn_username: '', turn_token: '' });
      }
      const body = await readJsonBody(req);
      if (lobby.passworded && lobby.password && String(body.password || '') !== lobby.password) {
        return sendJson(res, 401, { success: false, turn_username: '', turn_token: '' });
      }
      if (lobby.members.some((m) => m.SlotState === SLOT.PLAYER && m.UserID === user.user_id)) {
        return sendJson(res, 200, { success: false, turn_username: '', turn_token: '' });
      }
      const openIdx = lobby.members.findIndex((m) => m.SlotState === SLOT.OPEN);
      if (openIdx === -1) {
        return sendJson(res, 406, { success: false, turn_username: '', turn_token: '' });
      }

      const prev = getUserLobby(user.user_id);
      if (prev && prev.lobbyID !== lobbyId) removeUserFromLobby(user.user_id, prev.lobbyID);

      const existingPeers = lobby.members
        .filter((m) => m.SlotState === SLOT.PLAYER && m.UserID !== -1)
        .map((m) => ({ userId: m.UserID, port: m.Port || 0 }));

      lobby.members[openIdx] = {
        UserID: user.user_id,
        DisplayName: user.display_name,
        IsReady: false,
        Port: Number(body.preferred_port) || 0,
        Side: -1,
        Color: -1,
        Team: -1,
        StartingPosition: -1,
        HasMap: body.has_map !== false,
        SlotState: SLOT.PLAYER,
        SlotIndex: openIdx,
        Region: 'DFG',
      };

      const client = wsByUser.get(user.user_id);
      if (client) client.lobbyId = lobbyId;

      console.log(`[Lobby] #${user.user_id} (${user.display_name}) joined lobby #${lobbyId} slot ${openIdx}`);

      const turn = mintTurnCredentials(user.user_id);
      sendJson(res, 200, {
        success: true,
        turn_username: turn.turn_username,
        turn_token: turn.turn_token,
      });

      // Notify lobby members + kick off P2P mesh signaling between joiner and every existing peer
      broadcastLobbyUpdated(lobby);
      broadcastLobbyListDirty();

      setTimeout(() => {
        for (const peer of existingPeers) {
          sendWs(user.user_id, {
            msg_id: MSG.NETWORK_CONNECTION_START_SIGNALLING,
            lobby_id: lobbyId,
            user_id: peer.userId,
            preferred_port: peer.port,
          });
          sendWs(peer.userId, {
            msg_id: MSG.NETWORK_CONNECTION_START_SIGNALLING,
            lobby_id: lobbyId,
            user_id: user.user_id,
            preferred_port: Number(body.preferred_port) || 0,
          });
        }
      }, 100);
      return;
    }

    if (method === 'POST') {
      // Update lobby field
      if (!lobby) return sendJson(res, 404, { error: 'Lobby not found' });
      const body = await readJsonBody(req);
      const field = Number(body.field);
      const me = lobby.members.find((m) => m.SlotState === SLOT.PLAYER && m.UserID === user.user_id);
      const isHost = lobby.owner === user.user_id;

      switch (field) {
        case LOBBY_FIELD.LOBBY_MAP:
          if (isHost) {
            lobby.map_name = String(body.map || lobby.map_name);
            lobby.map_path = String(body.map_path || lobby.map_path);
            lobby.map_official = Boolean(body.map_official);
            lobby.max_players = Math.max(2, Math.min(8, Number(body.max_players) || lobby.max_players));
            for (let i = 0; i < lobby.members.length; i++) {
              if (lobby.members[i].SlotState !== SLOT.PLAYER) {
                lobby.members[i].SlotState = i < lobby.max_players ? SLOT.OPEN : SLOT.CLOSED;
              }
            }
            resetNonHostReady(lobby);
            broadcastLobbyListDirty();
          }
          break;
        case LOBBY_FIELD.MY_SIDE:
          if (me) {
            me.Side = Number(body.side);
            if (body.start_pos !== undefined) me.StartingPosition = Number(body.start_pos);
            if (!isHost) me.IsReady = false;
          }
          break;
        case LOBBY_FIELD.MY_COLOR:
          if (me) {
            me.Color = Number(body.color);
            if (!isHost) me.IsReady = false;
          }
          break;
        case LOBBY_FIELD.MY_START_POS:
          if (me) {
            me.StartingPosition = Number(body.startpos ?? body.start_pos ?? -1);
            if (!isHost) me.IsReady = false;
          }
          break;
        case LOBBY_FIELD.MY_TEAM:
          if (me) {
            me.Team = Number(body.team);
            if (!isHost) me.IsReady = false;
          }
          break;
        case LOBBY_FIELD.LOBBY_STARTING_CASH:
          if (isHost) {
            lobby.starting_cash = Number(body.startingcash) || 10000;
            resetNonHostReady(lobby);
          }
          break;
        case LOBBY_FIELD.LOBBY_LIMIT_SUPERWEAPONS:
          if (isHost) {
            lobby.limit_superweapons = Boolean(body.limit_superweapons);
            resetNonHostReady(lobby);
          }
          break;
        case LOBBY_FIELD.HOST_ACTION_FORCE_START:
          if (isHost) {
            for (const m of lobby.members) {
              if (m.SlotState === SLOT.PLAYER) m.IsReady = true;
            }
          }
          break;
        case LOBBY_FIELD.LOCAL_PLAYER_HAS_MAP:
          if (me) me.HasMap = Boolean(body.has_map);
          break;
        case LOBBY_FIELD.HOST_ACTION_KICK_USER:
          if (isHost && body.userid !== undefined) {
            const kickId = Number(body.userid);
            if (kickId !== lobby.owner) removeUserFromLobby(kickId, lobbyId);
          }
          break;
        case LOBBY_FIELD.HOST_ACTION_SET_SLOT_STATE:
          if (isHost) {
            const idx = Number(body.slot_index);
            const state = Number(body.slot_state);
            if (idx >= 0 && idx < lobby.members.length && lobby.members[idx].SlotState !== SLOT.PLAYER) {
              lobby.members[idx] = makeEmptySlot(idx, state);
              resetNonHostReady(lobby);
            }
          }
          break;
        case LOBBY_FIELD.AI_SIDE:
          if (isHost) {
            const idx = Number(body.slot);
            if (idx >= 0 && idx < lobby.members.length) {
              lobby.members[idx].Side = Number(body.side);
              if (body.start_pos !== undefined) lobby.members[idx].StartingPosition = Number(body.start_pos);
            }
          }
          break;
        case LOBBY_FIELD.AI_COLOR:
          if (isHost) {
            const idx = Number(body.slot);
            if (idx >= 0 && idx < lobby.members.length) lobby.members[idx].Color = Number(body.color);
          }
          break;
        case LOBBY_FIELD.AI_TEAM:
          if (isHost) {
            const idx = Number(body.slot);
            if (idx >= 0 && idx < lobby.members.length) lobby.members[idx].Team = Number(body.team);
          }
          break;
        case LOBBY_FIELD.AI_START_POS:
          if (isHost) {
            const idx = Number(body.slot);
            if (idx >= 0 && idx < lobby.members.length) lobby.members[idx].StartingPosition = Number(body.start_pos);
          }
          break;
        case LOBBY_FIELD.MAX_CAMERA_HEIGHT:
          if (isHost) {
            lobby.max_cam_height = Number(body.max_camera_height) || 310;
            resetNonHostReady(lobby);
          }
          break;
        case LOBBY_FIELD.JOINABILITY:
          if (isHost) lobby.joinability = Number(body.joinability) || 0;
          break;
        default:
          break;
      }

      broadcastLobbyUpdated(lobby);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'DELETE') {
      removeUserFromLobby(user.user_id, lobbyId);
      return sendJson(res, 200, { ok: true });
    }
  }

  // --- Supporting Social, Stats, Matchmaking, and Telemetry endpoints ---
  if (route === 'Lobby/Outcome' && method === 'POST') {
    return sendJson(res, 200, { ok: true, screenshot_url: '', replay_url: '' });
  }
  if (route === 'ConnectionOutcome' && method === 'POST') {
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'Social/Friends' && method === 'GET') {
    return sendJson(res, 200, { friends: [], pending_requests: [] });
  }
  if (route === 'Social/Blocked' && method === 'GET') {
    return sendJson(res, 200, { blocked: [] });
  }
  if (route === 'GlobalStats' && method === 'GET') {
    return sendJson(res, 200, {
      globalstats: {
        wins: new Array(12).fill(0),
        matches: new Array(12).fill(0),
      },
    });
  }
  if (route === 'PlayerStats/Batch' && method === 'POST') {
    return sendJson(res, 200, []);
  }
  if (route.startsWith('PlayerStats') && (method === 'GET' || method === 'PUT')) {
    return sendJson(res, 200, {});
  }
  if (route.startsWith('Matchmaking')) {
    return sendJson(res, 200, { playlists: [] });
  }

  return sendJson(res, 200, { ok: true });
});

// ============================================================================
// WebSocket Server (/ws)
// ============================================================================
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (urlObj.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const user = getBearerUser(req, 'session');
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, user);
  });
});

function finalizeMeshCheck(lobbyId) {
  const check = pendingMeshChecks.get(lobbyId);
  if (!check) return;
  clearTimeout(check.timer);
  pendingMeshChecks.delete(lobbyId);

  const missing = [];
  const expectedIds = Array.from(check.expected);
  for (const a of expectedIds) {
    const reported = check.reports.get(a) || new Set();
    for (const b of expectedIds) {
      if (a === b) continue;
      if (!reported.has(b)) {
        missing.push({ source_user_id: a, target_user_id: b });
      }
    }
  }

  sendWs(check.hostId, {
    msg_id: MSG.FULL_MESH_CONNECTIVITY_CHECK_RESPONSE_COMPLETE_TO_HOST,
    mesh_complete: missing.length === 0,
    missing_connections: missing,
  });
}

wss.on('connection', (ws, _req, user) => {
  const prev = wsByUser.get(user.user_id);
  if (prev && prev.ws !== ws) {
    try { prev.ws.close(); } catch {}
  }

  const state = {
    ws,
    user,
    roomId: prev ? prev.roomId : -1,
    lobbyId: prev ? prev.lobbyId : -1,
  };
  wsByUser.set(user.user_id, state);
  console.log(`[WS] Connected: #${user.user_id} (${user.display_name})`);

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(Buffer.from(data).toString('utf8'));
    } catch {
      return;
    }
    const id = Number(msg.msg_id);

    switch (id) {
      case MSG.PING:
        sendWs(user.user_id, { msg_id: MSG.PONG });
        break;

      case MSG.NETWORK_ROOM_CHANGE_ROOM: {
        const oldRoom = state.roomId;
        state.roomId = Number(msg.room) || -1;
        if (oldRoom > 0) broadcastRoomMembers(oldRoom);
        if (state.roomId > 0) {
          broadcastRoomMembers(state.roomId);
          sendWs(user.user_id, { msg_id: MSG.NETWORK_ROOM_LOBBY_LIST_UPDATE });
        }
        break;
      }

      case MSG.NETWORK_ROOM_CHAT_FROM_CLIENT: {
        if (state.roomId <= 0) break;
        const text = String(msg.message || '').slice(0, 500);
        if (!text) break;
        const formatted = msg.action ? `${user.display_name} ${text}` : `${user.display_name}: ${text}`;
        for (const c of wsByUser.values()) {
          if (c.roomId === state.roomId) {
            sendWs(c.user.user_id, {
              msg_id: MSG.NETWORK_ROOM_CHAT_FROM_SERVER,
              message: formatted,
              action: Boolean(msg.action),
              admin: Boolean(user.is_admin),
            });
          }
        }
        break;
      }

      case MSG.NETWORK_ROOM_MARK_READY: {
        const lobby = getUserLobby(user.user_id);
        if (!lobby) break;
        const m = lobby.members.find((x) => x.SlotState === SLOT.PLAYER && x.UserID === user.user_id);
        if (m) {
          m.IsReady = Boolean(msg.ready);
          broadcastLobbyUpdated(lobby);
        }
        break;
      }

      case MSG.LOBBY_ROOM_CHAT_FROM_CLIENT: {
        const lobby = getUserLobby(user.user_id);
        if (!lobby) break;
        const text = String(msg.message || '').slice(0, 500);
        const announcement = Boolean(msg.announcement);
        const showToHost = Boolean(msg.show_announcement_to_host);
        const formatted = announcement
          ? text
          : (msg.action ? `${user.display_name} ${text}` : `${user.display_name}: ${text}`);
        for (const m of lobby.members) {
          if (m.SlotState !== SLOT.PLAYER || m.UserID === -1) continue;
          if (announcement && !showToHost && m.UserID === lobby.owner) continue;
          sendWs(m.UserID, {
            msg_id: MSG.LOBBY_CHAT_FROM_SERVER,
            message: formatted,
            action: Boolean(msg.action),
            announcement,
            show_announcement_to_host: showToHost,
            user_id: user.user_id,
          });
        }
        break;
      }

      case MSG.LOBBY_CHANGE_PASSWORD: {
        const lobby = getUserLobby(user.user_id);
        if (lobby && lobby.owner === user.user_id) {
          lobby.password = String(msg.new_password || '');
          lobby.passworded = lobby.password.length > 0;
          broadcastLobbyUpdated(lobby);
          broadcastLobbyListDirty();
        }
        break;
      }

      case MSG.LOBBY_REMOVE_PASSWORD: {
        const lobby = getUserLobby(user.user_id);
        if (lobby && lobby.owner === user.user_id) {
          lobby.password = '';
          lobby.passworded = false;
          broadcastLobbyUpdated(lobby);
          broadcastLobbyListDirty();
        }
        break;
      }

      case MSG.PLAYER_NAME_CHANGE: {
        const newName = String(msg.name || '').trim().slice(0, 24);
        if (newName.length >= 2) {
          user.display_name = newName;
          saveUsers();
          if (state.roomId > 0) broadcastRoomMembers(state.roomId);
        }
        break;
      }

      case MSG.NETWORK_CONNECTION_CLIENT_REQUEST_SIGNALLING: {
        const targetId = Number(msg.target_user_id);
        const lobby = getUserLobby(user.user_id);
        if (!lobby || !targetId) break;
        sendWs(user.user_id, {
          msg_id: MSG.NETWORK_CONNECTION_START_SIGNALLING,
          lobby_id: lobby.lobbyID,
          user_id: targetId,
          preferred_port: 0,
        });
        sendWs(targetId, {
          msg_id: MSG.NETWORK_CONNECTION_START_SIGNALLING,
          lobby_id: lobby.lobbyID,
          user_id: user.user_id,
          preferred_port: 0,
        });
        break;
      }

      case MSG.NETWORK_SIGNAL: {
        const targetId = Number(msg.target_user_id);
        if (!targetId || !Array.isArray(msg.payload)) break;
        sendWs(targetId, {
          msg_id: MSG.NETWORK_SIGNAL,
          target_user_id: user.user_id,
          payload: msg.payload,
        });
        break;
      }

      case MSG.FULL_MESH_CONNECTIVITY_CHECK_HOST_REQUESTS_BEGIN: {
        const lobby = getUserLobby(user.user_id);
        if (!lobby || lobby.owner !== user.user_id) break;
        const humans = lobby.members
          .filter((m) => m.SlotState === SLOT.PLAYER && m.UserID !== -1)
          .map((m) => m.UserID);

        // Solo host testing vs AI: immediately complete
        if (humans.length <= 1) {
          sendWs(user.user_id, {
            msg_id: MSG.FULL_MESH_CONNECTIVITY_CHECK_RESPONSE_COMPLETE_TO_HOST,
            mesh_complete: true,
            missing_connections: [],
          });
          break;
        }

        const checkId = nextMeshCheckId++;
        const prevCheck = pendingMeshChecks.get(lobby.lobbyID);
        if (prevCheck) clearTimeout(prevCheck.timer);

        const check = {
          checkId,
          hostId: lobby.owner,
          expected: new Set(humans),
          reports: new Map(),
          timer: setTimeout(() => finalizeMeshCheck(lobby.lobbyID), 4000),
        };
        pendingMeshChecks.set(lobby.lobbyID, check);

        for (const uid of humans) {
          sendWs(uid, {
            msg_id: MSG.FULL_MESH_CONNECTIVITY_CHECK_RESPONSE,
            mesh_check_id: checkId,
            attempt: 1,
          });
        }
        break;
      }

      case MSG.FULL_MESH_CONNECTIVITY_CHECK_RESPONSE: {
        const lobby = getUserLobby(user.user_id);
        if (!lobby) break;
        const check = pendingMeshChecks.get(lobby.lobbyID);
        if (!check) break;
        const connected = Array.isArray(msg.connectivity_map)
          ? msg.connectivity_map.map((n) => Number(n))
          : [];
        check.reports.set(user.user_id, new Set(connected));
        if (check.reports.size >= check.expected.size) {
          finalizeMeshCheck(lobby.lobbyID);
        }
        break;
      }

      case MSG.START_GAME_COUNTDOWN_STARTED: {
        const lobby = getUserLobby(user.user_id);
        if (lobby && lobby.owner === user.user_id) {
          lobby.rng_seed = crypto.randomInt(1, 0x7fffffff);
          broadcastLobbyUpdated(lobby);
        }
        break;
      }

      case MSG.START_GAME: {
        const lobby = getUserLobby(user.user_id);
        if (!lobby || lobby.owner !== user.user_id) break;
        lobby.match_id = nextMatchId++;
        lobby.inProgress = true;
        broadcastLobbyUpdated(lobby);
        broadcastLobbyListDirty();
        console.log(`[Match] Starting match #${lobby.match_id} for lobby #${lobby.lobbyID}`);
        for (const m of lobby.members) {
          if (m.SlotState === SLOT.PLAYER && m.UserID !== -1) {
            sendWs(m.UserID, {
              msg_id: MSG.START_GAME,
              screenshot_url: '',
            });
          }
        }
        break;
      }

      case MSG.SOCIAL_SUBSCRIBE_REALTIME_UPDATES:
        sendWs(user.user_id, {
          msg_id: MSG.SOCIAL_FRIENDS_OVERALL_STATUS_UPDATE,
          num_online: 0,
          num_pending: 0,
        });
        break;

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (wsByUser.get(user.user_id) !== state) return;
    wsByUser.delete(user.user_id);
    console.log(`[WS] Disconnected: #${user.user_id} (${user.display_name})`);
    const oldRoom = state.roomId;
    if (oldRoom > 0) broadcastRoomMembers(oldRoom);
    const lobby = getUserLobby(user.user_id);
    if (lobby && !lobby.inProgress) {
      removeUserFromLobby(user.user_id, lobby.lobbyID);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`DFG Zero Hour Online server listening on :${PORT}`);
  console.log(`  Passcode protection: ${ROOM_PASSCODE ? 'ENABLED' : 'OPEN'}`);
  console.log(`  STUN servers: ${getStunServers()}`);
  console.log(`  TURN servers: ${getTurnServers() || '(none — direct/STUN P2P only)'}`);
});
