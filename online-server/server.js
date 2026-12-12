// ============================================================================
// server.js — Servidor WebSocket 24/7 (Oracle Cloud Always Free / VPS)
// Suporta: Salas de Duelo PvP & Troca, Mundo Online (5 salas x 30 players),
// Convites Diretos no Mapa e Modo Espectador ao Vivo (Snapshots + FX)
// ============================================================================
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8080);
const WORLD_CAPACITY = 30;
const WORLD_CHANNELS = ['sala_1', 'sala_2', 'sala_3', 'sala_4', 'sala_5'];
const ROOM_IDLE_MS = 10 * 60 * 1000;

// -------------------- Estado em Memória --------------------
// Salas de Duelo / Troca: code -> { code, kind, isPublic, createdAt, updatedAt, hostWs, hostProfile, guestWs, guestProfile }
const rooms = new Map();

// Clientes conectados no Mundo: clientId -> { ws, clientId, channelId, mapId, name, badges, x, y, dir, run, battle, ts }
const worldClients = new Map();

// Streams de Espectador: streamerClientId -> { channelId, snap, fxSeq, watchers: Set<ws> }
const battleStreams = new Map();

function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? genCode() : code;
}

function sendJson(ws, obj) {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify(obj)); } catch {}
}

function getWorldCounts() {
  const counts = {};
  for (const ch of WORLD_CHANNELS) counts[ch] = 0;
  for (const c of worldClients.values()) {
    if (counts[c.channelId] != null) counts[c.channelId]++;
  }
  return counts;
}

function getPlayersIn(channelId, mapId, excludeClientId = null) {
  const out = [];
  for (const c of worldClients.values()) {
    if (c.channelId !== channelId || c.mapId !== mapId) continue;
    if (excludeClientId && c.clientId === excludeClientId) continue;
    out.push({
      id: c.clientId,
      name: c.name,
      badges: c.badges,
      x: c.x,
      y: c.y,
      dir: c.dir,
      run: c.run,
      battle: c.battle || null,
      ts: c.ts,
    });
  }
  return out;
}

function broadcastMap(channelId, mapId, payload, excludeClientId = null) {
  for (const c of worldClients.values()) {
    if (c.channelId !== channelId || c.mapId !== mapId) continue;
    if (excludeClientId && c.clientId === excludeClientId) continue;
    sendJson(c.ws, payload);
  }
}

function cleanupRoomForSocket(ws, notifyReason = 'O outro treinador encerrou a conexão.') {
  const code = ws._roomCode;
  if (!code) return;
  ws._roomCode = null;
  const r = rooms.get(code);
  if (!r) return;
  const other = r.hostWs === ws ? r.guestWs : (r.guestWs === ws ? r.hostWs : null);
  if (r.hostWs === ws) r.hostWs = null;
  if (r.guestWs === ws) r.guestWs = null;
  if (other) {
    other._roomCode = null;
    sendJson(other, { t: 'room_peer_leave', reason: notifyReason });
  }
  if (!r.hostWs && !r.guestWs) rooms.delete(code);
}

function cleanupStreamForClient(clientId) {
  const st = battleStreams.get(clientId);
  if (!st) return;
  for (const watcher of st.watchers) {
    sendJson(watcher, { t: 'stream_end', streamId: clientId, reason: 'O duelo foi encerrado.' });
  }
  battleStreams.delete(clientId);
}

function cleanupWorldForSocket(ws) {
  // Remove de qualquer stream que estivesse assistindo
  if (ws._watchingStreamId) {
    const st = battleStreams.get(ws._watchingStreamId);
    st?.watchers.delete(ws);
    ws._watchingStreamId = null;
  }

  const cid = ws._worldClientId;
  if (!cid) return;
  ws._worldClientId = null;
  const cur = worldClients.get(cid);
  if (!cur) return;
  worldClients.delete(cid);
  cleanupStreamForClient(cid);
  broadcastMap(cur.channelId, cur.mapId, { t: 'world_player_left', id: cid }, cid);
}

// -------------------- HTTP Healthcheck + WebSocket --------------------
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      worldOnline: worldClients.size,
      worldCounts: getWorldCounts(),
      activeRooms: rooms.size,
      activeStreams: battleStreams.size,
    }));
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const { t, reqId } = msg;
    const reply = (data) => { if (reqId) sendJson(ws, { t: 'res', reqId, ok: true, data }); };
    const fail = (error) => { if (reqId) sendJson(ws, { t: 'res', reqId, ok: false, error: String(error || 'Erro') }); };

    // ---------------- 1. Salas de Duelo / Troca ----------------
    if (t === 'list_rooms') {
      const kind = msg.kind || 'duel';
      const list = [];
      for (const r of rooms.values()) {
        if (r.isPublic && r.kind === kind && r.hostWs && !r.guestWs) {
          list.push({ code: r.code, kind: r.kind, createdAt: r.createdAt, host: r.hostProfile });
        }
      }
      list.sort((a, b) => b.createdAt - a.createdAt);
      return reply({ rooms: list });
    }

    if (t === 'create_room') {
      cleanupRoomForSocket(ws);
      const code = genCode();
      const now = Date.now();
      const r = {
        code,
        kind: msg.kind || 'duel',
        isPublic: Boolean(msg.isPublic),
        createdAt: now,
        updatedAt: now,
        hostWs: ws,
        hostProfile: msg.profile || { name: 'Treinador' },
        guestWs: null,
        guestProfile: null,
      };
      rooms.set(code, r);
      ws._roomCode = code;
      return reply({ code, role: 'host' });
    }

    if (t === 'join_room') {
      const code = String(msg.code || '').trim().toUpperCase();
      const r = rooms.get(code);
      if (!r || !r.hostWs) return fail(`Sala ${code} não encontrada.`);
      if (r.guestWs && r.guestWs !== ws) return fail(`A sala ${code} já está cheia.`);
      if (msg.expectedKind && r.kind !== msg.expectedKind) {
        return fail(r.kind === 'trade' ? 'Esta sala é de Troca Global, não de Duelo.' : 'Esta sala é de Duelo Online, não de Troca.');
      }
      cleanupRoomForSocket(ws);
      r.guestWs = ws;
      r.guestProfile = msg.profile || { name: 'Treinador' };
      r.isPublic = false;
      r.updatedAt = Date.now();
      ws._roomCode = code;
      sendJson(r.hostWs, { t: 'room_peer_join', profile: r.guestProfile });
      return reply({ code, role: 'guest', kind: r.kind, peerProfile: r.hostProfile });
    }

    if (t === 'quick_match') {
      const kind = msg.kind || 'duel';
      const candidate = [...rooms.values()]
        .filter((r) => r.isPublic && r.kind === kind && r.hostWs && !r.guestWs && r.hostWs !== ws)
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (candidate) {
        cleanupRoomForSocket(ws);
        candidate.guestWs = ws;
        candidate.guestProfile = msg.profile || { name: 'Treinador' };
        candidate.isPublic = false;
        candidate.updatedAt = Date.now();
        ws._roomCode = candidate.code;
        sendJson(candidate.hostWs, { t: 'room_peer_join', profile: candidate.guestProfile });
        return reply({ code: candidate.code, role: 'guest', kind: candidate.kind, peerProfile: candidate.hostProfile });
      }
      cleanupRoomForSocket(ws);
      const code = genCode();
      const now = Date.now();
      rooms.set(code, {
        code,
        kind,
        isPublic: true,
        createdAt: now,
        updatedAt: now,
        hostWs: ws,
        hostProfile: msg.profile || { name: 'Treinador' },
        guestWs: null,
        guestProfile: null,
      });
      ws._roomCode = code;
      return reply({ code, role: 'host', kind });
    }

    if (t === 'room_msg') {
      const r = ws._roomCode ? rooms.get(ws._roomCode) : null;
      if (!r) return;
      r.updatedAt = Date.now();
      const peer = r.hostWs === ws ? r.guestWs : r.hostWs;
      if (peer) sendJson(peer, { t: 'room_msg', msgType: msg.msgType, payload: msg.payload ?? {} });
      return;
    }

    if (t === 'leave_room') {
      cleanupRoomForSocket(ws, msg.notifyPeer === false ? '' : 'O outro treinador encerrou a conexão.');
      return reply({ ok: true });
    }

    // ---------------- 2. Mundo Online (5 Salas x 30 Players) ----------------
    if (t === 'world_counts') {
      return reply({ counts: getWorldCounts() });
    }

    if (t === 'world_join') {
      const chId = String(msg.channelId || '');
      const chIdx = WORLD_CHANNELS.indexOf(chId);
      if (chIdx < 0) return fail('Sala inválida.');
      const counts = getWorldCounts();
      for (let i = 0; i < chIdx; i++) {
        const prev = WORLD_CHANNELS[i];
        if ((counts[prev] || 0) < WORLD_CAPACITY) {
          return fail(`Sala ${i + 1} ainda tem vagas (${counts[prev]}/${WORLD_CAPACITY}). Entre nela primeiro!`);
        }
      }
      if ((counts[chId] || 0) >= WORLD_CAPACITY) {
        return fail(`Esta sala está lotada (${WORLD_CAPACITY}/${WORLD_CAPACITY}). Escolha outra!`);
      }

      cleanupWorldForSocket(ws);
      const cid = String(msg.clientId || ('w_' + Math.random().toString(36).slice(2, 10)));
      const entry = {
        ws,
        clientId: cid,
        channelId: chId,
        mapId: String(msg.mapId || 'central_online'),
        name: String(msg.name || 'Red').slice(0, 18),
        badges: Number(msg.badges) || 0,
        x: Number(msg.x) || 0,
        y: Number(msg.y) || 0,
        dir: msg.dir || 'down',
        run: Boolean(msg.run),
        battle: null,
        ts: Date.now(),
      };
      ws._worldClientId = cid;
      worldClients.set(cid, entry);
      broadcastMap(entry.channelId, entry.mapId, {
        t: 'world_player_update',
        player: { id: cid, name: entry.name, badges: entry.badges, x: entry.x, y: entry.y, dir: entry.dir, run: entry.run, battle: null, ts: entry.ts },
      }, cid);
      return reply({
        clientId: cid,
        players: getPlayersIn(entry.channelId, entry.mapId, cid),
      });
    }

    if (t === 'world_pos') {
      const cid = ws._worldClientId;
      const cur = cid ? worldClients.get(cid) : null;
      if (!cur) return;
      const prevMap = cur.mapId;
      const nextMap = msg.mapId ? String(msg.mapId) : prevMap;
      cur.x = Number(msg.x) || 0;
      cur.y = Number(msg.y) || 0;
      cur.dir = msg.dir || cur.dir;
      cur.run = Boolean(msg.run);
      cur.ts = Date.now();

      if (nextMap !== prevMap) {
        broadcastMap(cur.channelId, prevMap, { t: 'world_player_left', id: cid }, cid);
        cur.mapId = nextMap;
        sendJson(ws, { t: 'world_map_snapshot', mapId: nextMap, players: getPlayersIn(cur.channelId, nextMap, cid) });
      }
      broadcastMap(cur.channelId, cur.mapId, {
        t: 'world_player_update',
        player: { id: cid, name: cur.name, badges: cur.badges, x: cur.x, y: cur.y, dir: cur.dir, run: cur.run, battle: cur.battle, ts: cur.ts },
      }, cid);
      return;
    }

    if (t === 'world_map_players') {
      const cid = ws._worldClientId;
      const cur = cid ? worldClients.get(cid) : null;
      if (!cur) return reply({ players: [] });
      return reply({ players: getPlayersIn(cur.channelId, String(msg.mapId || 'metropole'), cid) });
    }

    if (t === 'world_leave') {
      cleanupWorldForSocket(ws);
      return reply({ ok: true });
    }

    if (t === 'world_invite') {
      const cid = ws._worldClientId;
      const sender = cid ? worldClients.get(cid) : null;
      const target = msg.targetId ? worldClients.get(String(msg.targetId)) : null;
      if (!sender || !target || sender.channelId !== target.channelId) return reply({ sent: false });
      const inv = {
        id: 'inv_' + Math.random().toString(36).slice(2, 9),
        kind: msg.kind || 'duel',
        roomCode: String(msg.roomCode || '').toUpperCase(),
        fromId: sender.clientId,
        fromName: sender.name,
        fromBadges: sender.badges,
        ts: Date.now(),
      };
      sendJson(target.ws, { t: 'world_invite', invite: inv });
      return reply({ sent: true, invite: inv });
    }

    // ---------------- 3. Status de Batalha + Espectador ao Vivo ----------------
    if (t === 'world_battle_state') {
      const cid = ws._worldClientId;
      const cur = cid ? worldClients.get(cid) : null;
      if (!cur) return;
      cur.battle = msg.battle || null;
      cur.ts = Date.now();
      if (!cur.battle) cleanupStreamForClient(cid);
      else if (!battleStreams.has(cid)) {
        battleStreams.set(cid, { channelId: cur.channelId, snap: null, fxSeq: 0, watchers: new Set() });
      }
      broadcastMap(cur.channelId, cur.mapId, {
        t: 'world_player_update',
        player: { id: cid, name: cur.name, badges: cur.badges, x: cur.x, y: cur.y, dir: cur.dir, run: cur.run, battle: cur.battle, ts: cur.ts },
      }, cid);
      return;
    }

    if (t === 'stream_snap') {
      const cid = ws._worldClientId;
      if (!cid) return;
      let st = battleStreams.get(cid);
      const cur = worldClients.get(cid);
      if (!cur?.battle) return;
      if (!st) {
        st = { channelId: cur.channelId, snap: null, fxSeq: 0, watchers: new Set() };
        battleStreams.set(cid, st);
      }
      st.snap = msg.data ?? null;
      for (const watcher of st.watchers) {
        sendJson(watcher, { t: 'stream_snap', streamId: cid, data: st.snap, initial: false });
      }
      return;
    }

    if (t === 'stream_fx') {
      const cid = ws._worldClientId;
      const st = cid ? battleStreams.get(cid) : null;
      if (!st) return;
      const seq = ++st.fxSeq;
      for (const watcher of st.watchers) {
        sendJson(watcher, { t: 'stream_fx', streamId: cid, seq, fxType: msg.fxType, payload: msg.payload ?? {} });
      }
      return;
    }

    if (t === 'stream_watch') {
      const sid = String(msg.streamId || '');
      if (ws._watchingStreamId) {
        battleStreams.get(ws._watchingStreamId)?.watchers.delete(ws);
        ws._watchingStreamId = null;
      }
      const st = battleStreams.get(sid);
      if (!st) {
        sendJson(ws, { t: 'stream_end', streamId: sid, reason: 'O duelo já foi encerrado.' });
        return;
      }
      st.watchers.add(ws);
      ws._watchingStreamId = sid;
      if (st.snap) {
        sendJson(ws, { t: 'stream_snap', streamId: sid, data: st.snap, initial: true });
      }
      return;
    }

    if (t === 'stream_unwatch') {
      if (ws._watchingStreamId) {
        battleStreams.get(ws._watchingStreamId)?.watchers.delete(ws);
        ws._watchingStreamId = null;
      }
    }
  });

  ws.on('close', () => {
    cleanupRoomForSocket(ws, 'O outro treinador desconectou.');
    cleanupWorldForSocket(ws);
  });
});

// Ping/pong a cada 25s para derrubar conexões zumbis automaticamente
const pingTimer = setInterval(() => {
  const now = Date.now();
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
  for (const [code, r] of rooms.entries()) {
    if (!r.guestWs && now - r.updatedAt > ROOM_IDLE_MS) {
      if (r.hostWs) r.hostWs._roomCode = null;
      rooms.delete(code);
    }
  }
}, 25000);

wss.on('close', () => clearInterval(pingTimer));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Prismac TCG Online Server] Rodando em ws://0.0.0.0:${PORT} (health: /health)`);
});
