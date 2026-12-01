"use strict";

const crypto = require("node:crypto");
const http = require("node:http");

const PROTOCOL = 2;
const MAX_PLAYERS = 8;
const MAX_BODY = 24 * 1024;
// Voice frames are raw 8 kHz mono PCM, base64 encoded: ~2.2 KB each.
const MAX_AUDIO_CHARS = 8192;
const MAX_CHAT_CHARS = 200;
const CHAT_HISTORY = 40;
const PLAYER_TIMEOUT_MS = 20_000;
// Time both clients get to show the countdown and enter gameplay.
const START_COUNTDOWN_MS = 5_000;
const MAX_LEVEL_BYTES = 32 * 1024 * 1024;
const MAX_LEVEL_FILES = 199;
const LEVEL_CHUNK_BYTES = 8 * 1024;
const rooms = new Map();
const limits = new Map();
const alphabet = "23456789";

// Bandwidth accounting. Counters live in this process only, so a restart,
// redeploy or free-tier spin-down resets them to zero.
const stats = { startedAt: Date.now(), requests: 0, bytesIn: 0, bytesOut: 0, paths: new Map() };

function pathStats(path) {
  let entry = stats.paths.get(path);
  if (!entry) {
    entry = { requests: 0, bytesIn: 0, bytesOut: 0 };
    stats.paths.set(path, entry);
  }
  return entry;
}

function cleanName(value) {
  if (typeof value !== "string") return "Player";
  const name = value.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 24);
  return name || "Player";
}

// Header names/values plus the status line and the blank line that ends them.
function headerBytes(status, headers) {
  let total = 12 + 2; // "HTTP/1.1 200 OK\r\n" and the trailing empty line
  for (const [name, value] of Object.entries(headers)) total += name.length + String(value).length + 4;
  return total;
}

function accountOut(path, status, headers, bodyBytes) {
  const bytes = bodyBytes + headerBytes(status, headers);
  stats.requests += 1;
  stats.bytesOut += bytes;
  if (path) pathStats(path).bytesOut += bytes;
}

function send(res, status, value) {
  const body = JSON.stringify(value);
  const bodyBytes = Buffer.byteLength(body);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": bodyBytes,
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  };
  res.writeHead(status, headers);
  accountOut(res.bbmpPath, status, headers, bodyBytes);
  res.end(body);
}

function rateLimit(req, res, cost = 1) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let entry = limits.get(ip);
  if (!entry || now - entry.startedAt >= 10_000) {
    entry = { startedAt: now, requests: 0 };
    limits.set(ip, entry);
  }
  entry.requests += cost;
  if (entry.requests > 600) {
    send(res, 429, { ok: false, error: "rateLimited" });
    return false;
  }
  return true;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("bodyTooLarge"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      stats.bytesIn += size;
      const entry = req.bbmpPath && pathStats(req.bbmpPath);
      if (entry) entry.bytesIn += size;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalidJson");
        resolve(value);
      } catch {
        reject(Object.assign(new Error("invalidJson"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function makeCode() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let code = "";
    for (let i = 0; i < 6; i += 1) code += alphabet[crypto.randomInt(alphabet.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error("Unable to allocate a room code");
}

function makePlayer(room, name, levelId) {
  const player = {
    playerId: crypto.randomUUID(),
    name: cleanName(name),
    levelId: typeof levelId === "string" ? levelId.slice(0, 256) : null,
    state: null,
    result: null,
    updatedAt: Date.now(),
    lastSeq: -1,
  };
  room.players.set(player.playerId, player);
  return player;
}

function memberList(room) {
  return [...room.players.values()].map((player) => ({
    playerId: player.playerId,
    name: player.name,
    levelId: player.state?.levelId ?? player.levelId,
    gameState: player.state?.gameState ?? "waiting",
    alive: player.state?.alive ?? true,
    result: player.result ?? null,
  }));
}

function validState(value) {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const finite = (number, low, high) => typeof number === "number" && Number.isFinite(number) && number >= low && number <= high;
  if (!Number.isSafeInteger(value.seq) || value.seq < 0) return false;
  if (!finite(value.x, -10_000, 10_000) || !finite(value.y, -10_000, 10_000) || !finite(value.angle, -360_000, 360_000)) return false;
  if (typeof value.alive !== "boolean" || !Array.isArray(value.paddles) || value.paddles.length > 8) return false;
  for (const paddle of value.paddles) {
    if (!paddle || !Number.isInteger(paddle.id) || paddle.id < 1 || paddle.id > 8 || !finite(paddle.baseAngle, -360_000, 360_000) || !finite(paddle.size, 0, 360) || !finite(paddle.width, 0, 500)) return false;
  }
  if (value.levelId !== null && value.levelId !== undefined && (typeof value.levelId !== "string" || value.levelId.length > 256)) return false;
  if (value.gameState !== undefined && !["loading", "waiting", "playing", "finished"].includes(value.gameState)) return false;
  if (value.selectedLevel !== undefined && value.selectedLevel !== null) {
    if (typeof value.selectedLevel !== "object" || Array.isArray(value.selectedLevel)
      || typeof value.selectedLevel.levelId !== "string" || value.selectedLevel.levelId.length > 256
      || typeof value.selectedLevel.variant !== "string" || value.selectedLevel.variant.length > 128) return false;
  }
  if (value.progress !== null && value.progress !== undefined) {
    if (typeof value.progress !== "object" || !finite(value.progress.beat, -1_000_000, 1_000_000)) return false;
    if (value.progress.total !== null && value.progress.total !== undefined && !finite(value.progress.total, -1_000_000, 1_000_000)) return false;
  }
  return true;
}

// A finished player's score, used to build the shared leaderboard.
function validResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const finite = (number, low, high) => typeof number === "number" && Number.isFinite(number) && number >= low && number <= high;
  if (!finite(value.accuracy, 0, 100.01)) return false;
  if (typeof value.grade !== "string" || value.grade.length > 8) return false;
  for (const key of ["perfects", "misses", "barelies"]) {
    if (value[key] !== null && value[key] !== undefined
      && (!Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > 1_000_000)) return false;
  }
  return true;
}

function validRelativePath(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 240
    && !value.startsWith("/") && !value.includes("\\")
    && value.split("/").every((part) => part && part !== "." && part !== "..");
}

// A readable level name for the room browser: the uploaded level's own name
// when the host published one, otherwise the folder name from the level id.
function levelDisplayName(room) {
  const selected = room.selectedLevel;
  if (!selected || typeof selected.levelId !== "string") return null;
  for (const level of room.levels.values()) {
    if (level.levelId === selected.levelId && level.name) return level.name;
  }
  const trimmed = selected.levelId.replace(/\/+$/, "");
  const name = trimmed.split("/").pop();
  return name || null;
}

function roomList() {
  return [...rooms.values()]
    .filter((room) => room.players.size > 0)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 40)
    .map((room) => ({
      code: room.code,
      hostName: [...room.players.values()].find((player) => player.playerId === room.hostId)?.name ?? "Player",
      players: room.players.size,
      maxPlayers: MAX_PLAYERS,
      level: levelDisplayName(room),
      variant: room.selectedLevel?.variant || null,
      lobbyStarted: room.lobbyStarted,
      startAt: room.startAt,
    }));
}

function transferList(room) {
  return [...room.levels.values()].filter((level) => level.complete).map((level) => ({
    id: level.id, name: level.name, levelId: level.levelId, bytes: level.bytes,
    files: level.files.map(({ path, size }) => ({ path, size })),
  }));
}

function getMember(room, playerId) {
  return typeof playerId === "string" ? room.players.get(playerId) : null;
}

// The countdown begins once every member has the selected level available.
function maybeStart(room) {
  if (!room.lobbyStarted || room.startAt || !room.selectedLevel || room.players.size < 2) return;
  for (const member of room.players.values()) {
    if (member.readyLevel !== room.selectedLevel.levelId) return;
  }
  room.startAt = Date.now() + START_COUNTDOWN_MS;
}

function cleanup(now = Date.now()) {
  for (const [code, room] of rooms) {
    let hostExpired = false;
    for (const [id, player] of room.players) {
      if (now - player.updatedAt > PLAYER_TIMEOUT_MS) {
        room.players.delete(id);
        if (room.hostId === id) hostExpired = true;
        for (const [levelId, level] of room.levels) if (level.ownerId === id && !level.complete) room.levels.delete(levelId);
      }
    }
    if (hostExpired) {
      room.hostId = room.players.keys().next().value ?? null;
      room.selectedLevel = null;
      room.lobbyStarted = false;
    }
    if (room.players.size === 0) rooms.delete(code);
  }
  for (const [ip, entry] of limits) if (now - entry.startedAt > 60_000) limits.delete(ip);
}

function createServer() {
  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (!rateLimit(req, res)) return;
    const url = new URL(req.url, "http://localhost");
    // Collapse room codes so /rooms/<code>/sync reports as one endpoint.
    const pathKey = url.pathname.replace(/^\/rooms\/[^/]+/, "/rooms/:code");
    req.bbmpPath = pathKey;
    res.bbmpPath = pathKey;
    pathStats(pathKey).requests += 1;
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, protocol: PROTOCOL, rooms: rooms.size });
    if (req.method === "GET" && url.pathname === "/metrics") {
      const mb = (bytes) => Math.round((bytes / 1048576) * 1000) / 1000;
      const uptimeSeconds = Math.round((Date.now() - stats.startedAt) / 1000);
      return send(res, 200, {
        ok: true,
        protocol: PROTOCOL,
        rooms: rooms.size,
        startedAt: new Date(stats.startedAt).toISOString(),
        uptimeSeconds,
        requests: stats.requests,
        bytesIn: stats.bytesIn,
        bytesOut: stats.bytesOut,
        megabytesIn: mb(stats.bytesIn),
        megabytesOut: mb(stats.bytesOut),
        megabytesOutPerHour: uptimeSeconds > 0 ? Math.round((stats.bytesOut / 1048576) * (3600 / uptimeSeconds) * 100) / 100 : 0,
        paths: [...stats.paths.entries()].map(([path, entry]) => ({
          path,
          requests: entry.requests,
          bytesIn: entry.bytesIn,
          bytesOut: entry.bytesOut,
          megabytesIn: mb(entry.bytesIn),
          megabytesOut: mb(entry.bytesOut),
        })),
      });
    }

    if (req.method === "GET" && url.pathname === "/rooms") {
      // Public rooms only: a room browser needs the code, not session ids.
      return send(res, 200, { ok: true, protocol: PROTOCOL, rooms: roomList() });
    }

    try {
      if (req.method === "POST" && url.pathname === "/rooms") {
        const body = await readJson(req);
        if (body.protocol !== PROTOCOL) return send(res, 426, { ok: false, error: "protocolMismatch" });
        const code = makeCode();
        const room = { code, createdAt: Date.now(), players: new Map(), levels: new Map(), hostId: null, selectedLevel: null, lobbyStarted: false, startAt: null, chat: [], chatId: 0 };
        const player = makePlayer(room, body.name, body.levelId);
        room.hostId = player.playerId;
        rooms.set(code, room);
        return send(res, 201, { ok: true, protocol: PROTOCOL, code, playerId: player.playerId, hostId: room.hostId, selectedLevel: room.selectedLevel, lobbyStarted: room.lobbyStarted, levelId: player.levelId, players: memberList(room) });
      }

      const match = url.pathname.match(/^\/rooms\/([2-9]{6})\/(join|sync|start|leave|chat|levels\/(?:list|begin|chunk|finish|read))$/);
      if (!match || req.method !== "POST") return send(res, 404, { ok: false, error: "notFound" });
      const [, code, action] = match;
      const body = await readJson(req);
      const room = rooms.get(code);
      if (action === "join") {
        if (body.protocol !== PROTOCOL) return send(res, 426, { ok: false, error: "protocolMismatch" });
        if (!room) return send(res, 404, { ok: false, error: "roomNotFound" });
        if (room.players.size >= MAX_PLAYERS) return send(res, 409, { ok: false, error: "roomFull" });
        const player = makePlayer(room, body.name, null);
        // A late joiner must also have the level before the countdown resumes.
        if (room.lobbyStarted) {
          room.startAt = null;
          for (const member of room.players.values()) member.readyLevel = null;
        }
        return send(res, 200, { ok: true, protocol: PROTOCOL, playerId: player.playerId, hostId: room.hostId, selectedLevel: room.selectedLevel, lobbyStarted: room.lobbyStarted, startAt: room.startAt, serverTime: Date.now(), levelId: [...room.players.values()][0]?.levelId ?? null, players: memberList(room), levels: transferList(room), chat: room.chat.slice(-12) });
      }
      if (!room) return send(res, 404, { ok: false, error: "roomNotFound" });
      if (action === "chat") {
        const member = getMember(room, body.playerId);
        if (!member) return send(res, 403, { ok: false, error: "invalidSession" });
        if (typeof body.text !== "string") return send(res, 400, { ok: false, error: "invalidChat" });
        const text = body.text.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_CHAT_CHARS);
        if (!text) return send(res, 400, { ok: false, error: "invalidChat" });
        room.chatId += 1;
        room.chat.push({ id: room.chatId, playerId: member.playerId, name: member.name, text, at: Date.now() });
        while (room.chat.length > CHAT_HISTORY) room.chat.shift();
        member.updatedAt = Date.now();
        return send(res, 200, { ok: true, id: room.chatId });
      }
      if (action === "start") {
        const player = getMember(room, body.playerId);
        if (!player) return send(res, 403, { ok: false, error: "invalidSession" });
        if (player.playerId !== room.hostId) return send(res, 403, { ok: false, error: "hostOnly" });
        if (room.players.size < 2) return send(res, 409, { ok: false, error: "needTwoPlayers" });
        const selected = body.selectedLevel;
        if (!selected || typeof selected !== "object" || Array.isArray(selected)
          || typeof selected.levelId !== "string" || !selected.levelId || selected.levelId.length > 256
          || typeof selected.variant !== "string" || selected.variant.length > 128) {
          return send(res, 400, { ok: false, error: "levelNotSelected" });
        }
        room.selectedLevel = selected;
        room.lobbyStarted = true;
        room.startedAt = Date.now();
        room.startAt = null;
        for (const member of room.players.values()) {
          member.readyLevel = null;
          // A new run invalidates the previous leaderboard.
          member.result = null;
        }
        // The host already has the level it selected; guests report readiness
        // after downloading it (or after finding it locally).
        player.readyLevel = selected.levelId;
        player.updatedAt = Date.now();
        return send(res, 200, { ok: true, hostId: room.hostId, selectedLevel: room.selectedLevel, lobbyStarted: true, startedAt: room.startedAt, startAt: room.startAt, serverTime: Date.now(), members: memberList(room) });
      }
      if (action.startsWith("levels/")) {
        const player = getMember(room, body.playerId);
        if (!player) return send(res, 403, { ok: false, error: "invalidSession" });
        player.updatedAt = Date.now();
        if (action === "levels/list") return send(res, 200, { ok: true, levels: transferList(room) });
        if (action === "levels/begin") {
          if (!room.lobbyStarted || room.players.size < 2 || player.playerId !== room.hostId
            || !room.selectedLevel || room.selectedLevel.levelId !== body.levelId) return send(res, 409, { ok: false, error: "lobbyNotStarted" });
          if (typeof body.levelId !== "string" || body.levelId.length > 256 || !Array.isArray(body.files)
            || body.files.length < 1 || body.files.length > MAX_LEVEL_FILES) return send(res, 400, { ok: false, error: "invalidLevel" });
          let bytes = 0;
          const files = [];
          const paths = new Set();
          for (const file of body.files) {
            if (!file || !validRelativePath(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_LEVEL_BYTES) return send(res, 400, { ok: false, error: "invalidFile" });
            if (paths.has(file.path)) return send(res, 400, { ok: false, error: "duplicateFile" });
            paths.add(file.path);
            bytes += file.size;
            files.push({ path: file.path, size: file.size, chunks: new Map(), received: 0 });
          }
          if (bytes > MAX_LEVEL_BYTES) return send(res, 413, { ok: false, error: "levelTooLarge" });
          for (const existing of room.levels.values()) if (existing.ownerId === player.playerId) room.levels.delete(existing.id);
          const roomBytes = [...room.levels.values()].reduce((sum, level) => sum + level.bytes, 0);
          if (roomBytes + bytes > MAX_LEVEL_BYTES) return send(res, 413, { ok: false, error: "roomLevelStorageFull" });
          const id = crypto.randomBytes(12).toString("hex");
          room.levels.set(id, { id, ownerId: player.playerId, name: cleanName(body.name || "Custom level"), levelId: body.levelId, bytes, files, complete: false, createdAt: Date.now() });
          return send(res, 201, { ok: true, id, chunkBytes: LEVEL_CHUNK_BYTES });
        }
        const level = room.levels.get(body.id);
        if (!level || !level.complete && level.ownerId !== player.playerId) return send(res, 404, { ok: false, error: "levelNotFound" });
        if (action === "levels/chunk") {
          if (!room.lobbyStarted || room.players.size < 2 || player.playerId !== room.hostId) return send(res, 409, { ok: false, error: "lobbyNotStarted" });
          if (level.ownerId !== player.playerId || level.complete || !Number.isInteger(body.file) || !Number.isInteger(body.offset)
            || body.file < 0 || body.file >= level.files.length || typeof body.data !== "string" || body.data.length > 12_000) return send(res, 400, { ok: false, error: "invalidChunk" });
          const file = level.files[body.file];
          const buffer = Buffer.from(body.data, "base64");
          if (buffer.length > LEVEL_CHUNK_BYTES || buffer.toString("base64") !== body.data || body.offset < 0
            || body.offset % LEVEL_CHUNK_BYTES !== 0 || body.offset + buffer.length > file.size
            || buffer.length !== Math.min(LEVEL_CHUNK_BYTES, file.size - body.offset)) return send(res, 400, { ok: false, error: "invalidChunk" });
          if (!file.chunks.has(body.offset)) { file.chunks.set(body.offset, buffer); file.received += buffer.length; }
          return send(res, 200, { ok: true, received: level.files.reduce((sum, item) => sum + item.received, 0), total: level.bytes });
        }
        if (action === "levels/finish") {
          if (!room.lobbyStarted || room.players.size < 2 || player.playerId !== room.hostId) return send(res, 409, { ok: false, error: "lobbyNotStarted" });
          if (level.ownerId !== player.playerId) return send(res, 403, { ok: false, error: "invalidSession" });
          if (level.files.some((file) => file.received !== file.size)) return send(res, 409, { ok: false, error: "levelIncomplete" });
          level.complete = true;
          return send(res, 200, { ok: true, id: level.id, levels: transferList(room) });
        }
        if (action === "levels/read") {
          if (!level.complete || !Number.isInteger(body.file) || !Number.isInteger(body.offset) || body.file < 0 || body.file >= level.files.length || body.offset < 0) return send(res, 400, { ok: false, error: "invalidRead" });
          const file = level.files[body.file];
          const size = Math.min(LEVEL_CHUNK_BYTES, file.size - body.offset);
          if (size < 0 || body.offset % LEVEL_CHUNK_BYTES !== 0) return send(res, 400, { ok: false, error: "invalidRead" });
          const chunk = file.chunks.get(body.offset);
          if (size > 0 && !chunk) return send(res, 404, { ok: false, error: "chunkNotFound" });
          return send(res, 200, { ok: true, data: chunk ? chunk.toString("base64") : "", offset: body.offset, fileSize: file.size });
        }
      }
      if (action === "sync" && body.protocol !== PROTOCOL) return send(res, 426, { ok: false, error: "protocolMismatch" });
      const player = room.players.get(body.playerId);
      if (!player) return send(res, 403, { ok: false, error: "invalidSession" });
      if (action === "leave") {
        room.players.delete(player.playerId);
        if (room.hostId === player.playerId) {
          room.hostId = room.players.keys().next().value ?? null;
          room.selectedLevel = null;
          room.lobbyStarted = false;
        }
        for (const [levelId, level] of room.levels) if (level.ownerId === player.playerId && !level.complete) room.levels.delete(levelId);
        if (room.players.size === 0) rooms.delete(code);
        return send(res, 200, { ok: true });
      }
      if (!validState(body.state)) return send(res, 400, { ok: false, error: "invalidState" });
      if (body.state && body.state.seq <= player.lastSeq) return send(res, 409, { ok: false, error: "staleState" });
      if (body.selectedLevel !== undefined) {
        const selected = body.selectedLevel;
        if (player.playerId !== room.hostId) return send(res, 403, { ok: false, error: "hostOnly" });
        if (selected !== null && (!selected || typeof selected !== "object" || Array.isArray(selected)
          || typeof selected.levelId !== "string" || selected.levelId.length > 256
          || typeof selected.variant !== "string" || selected.variant.length > 128)) {
          return send(res, 400, { ok: false, error: "invalidLevelSelection" });
        }
        if (room.lobbyStarted) {
          // Compare fields, not JSON text: key order is not significant, and the
          // client rebuilds this table from the relay's own response each sync.
          const current = room.selectedLevel;
          const sameSelection = selected && current
            && selected.levelId === current.levelId && selected.variant === current.variant;
          if (!sameSelection) return send(res, 409, { ok: false, error: "lobbyAlreadyStarted" });
        } else {
          const current = room.selectedLevel;
          if (!current || current.levelId !== selected.levelId || current.variant !== selected.variant) {
            for (const member of room.players.values()) member.readyLevel = null;
          }
          room.selectedLevel = selected;
        }
      }
      if (typeof body.readyLevel === "string" && body.readyLevel.length <= 256) {
        player.readyLevel = body.readyLevel;
      }
      if (body.result !== null && body.result !== undefined) {
        if (!validResult(body.result)) return send(res, 400, { ok: false, error: "invalidResult" });
        player.result = {
          accuracy: Math.round(body.result.accuracy * 100) / 100,
          grade: body.result.grade,
          perfects: body.result.perfects ?? 0,
          misses: body.result.misses ?? 0,
          barelies: body.result.barelies ?? 0,
        };
      }
      maybeStart(room);
      if (body.state) {
        player.lastSeq = body.state.seq;
        player.state = body.state;
        player.levelId = body.state.levelId || player.levelId;
      }
      player.updatedAt = Date.now();
      if (typeof body.audio === "string" && body.audio.length > 0
        && body.audio.length <= MAX_AUDIO_CHARS && /^[A-Za-z0-9+/]+={0,2}$/.test(body.audio)) {
        player.audioSeq = (player.audioSeq ?? 0) + 1;
        player.audio = { seq: player.audioSeq, data: body.audio, at: Date.now() };
      }
        return send(res, 200, {
        ok: true,
        protocol: PROTOCOL,
        serverTime: Date.now(),
        levelId: [...room.players.values()][0]?.levelId ?? null,
        hostId: room.hostId,
        selectedLevel: room.selectedLevel,
        lobbyStarted: room.lobbyStarted,
        startAt: room.startAt,
        members: memberList(room),
          levels: transferList(room),
        chat: room.chat.slice(-12),
        // The latest voice frame of every other member, so a client can play
        // it immediately; seq lets it skip frames it has already heard.
        audio: [...room.players.values()]
          .filter((other) => other.playerId !== player.playerId && other.audio && Date.now() - other.audio.at < 2000)
          .map((other) => ({ playerId: other.playerId, seq: other.audio.seq, data: other.audio.data })),
        players: [...room.players.values()].filter((other) => other.playerId !== player.playerId && other.state).map((other) => ({
          playerId: other.playerId,
          name: other.name,
          updatedAt: other.updatedAt,
          state: other.state,
        })),
      });
    } catch (error) {
      if (!res.headersSent && !res.destroyed) send(res, error.status || 500, { ok: false, error: error.status ? error.message : "serverError" });
    }
  });
  return server;
}

const cleanupTimer = setInterval(() => cleanup(), 5_000);
cleanupTimer.unref();

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  createServer().listen(port, "0.0.0.0", () => console.log(`[bbmp-relay] listening on :${port}`));
}

module.exports = { createServer, cleanup, rooms, validState, validRelativePath, MAX_LEVEL_BYTES, LEVEL_CHUNK_BYTES };
