import { DurableObject } from "cloudflare:workers";

const GRACE_MS = 30_000;
const MAX_PENDING_PER_PEER = 200;

function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    return (
      h === "sts2.yangziqwq.org" ||
      h === "yangziqwq.org" ||
      h.endsWith(".yangziqwq.org") ||
      h.endsWith(".pages.dev") ||
      h === "localhost" ||
      h === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export class RoomRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          peer_id INTEGER PRIMARY KEY,
          role TEXT NOT NULL,
          token TEXT NOT NULL,
          max_players INTEGER NOT NULL,
          disconnected_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS pending_frames (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          target_peer_id INTEGER NOT NULL,
          payload BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS uid_map (
          uid TEXT PRIMARY KEY,
          peer_id INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS room_props (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
      `);
    });
  }

  _nextPeerId() {
    const rows = this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = 'next_peer'").toArray();
    const cur = rows.length ? Number(rows[0].v) : 2;
    const next = cur >= 60000 ? 2 : cur + 1;
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (k, v) VALUES ('next_peer', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      next
    );
    return cur;
  }

  _getSocketByPeerId(peerId) {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att && att.peerId === peerId) return ws;
    }
    return null;
  }

  _getSession(peerId) {
    const rows = this.ctx.storage.sql
      .exec("SELECT peer_id, role, token, max_players, disconnected_at FROM sessions WHERE peer_id = ?", peerId)
      .toArray();
    return rows.length ? rows[0] : null;
  }

  _deleteSession(peerId) {
    this.ctx.storage.sql.exec("DELETE FROM sessions WHERE peer_id = ?", peerId);
    this.ctx.storage.sql.exec("DELETE FROM pending_frames WHERE target_peer_id = ?", peerId);
  }

  _enqueuePendingFrame(targetPeerId, bytes) {
    const cntRows = this.ctx.storage.sql
      .exec("SELECT COUNT(*) AS cnt FROM pending_frames WHERE target_peer_id = ?", targetPeerId)
      .toArray();
    const cnt = cntRows.length ? Number(cntRows[0].cnt) : 0;
    if (cnt >= MAX_PENDING_PER_PEER) {
      this.ctx.storage.sql.exec(
        "DELETE FROM pending_frames WHERE id IN (SELECT id FROM pending_frames WHERE target_peer_id = ? ORDER BY id ASC LIMIT ?)",
        targetPeerId,
        cnt - MAX_PENDING_PER_PEER + 1
      );
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO pending_frames (target_peer_id, payload) VALUES (?, ?)",
      targetPeerId,
      bytes
    );
  }

  _flushPendingFrames(ws, peerId) {
    const rows = this.ctx.storage.sql
      .exec("SELECT id, payload FROM pending_frames WHERE target_peer_id = ? ORDER BY id ASC", peerId)
      .toArray();
    if (!rows.length) return;
    this.ctx.storage.sql.exec("DELETE FROM pending_frames WHERE target_peer_id = ?", peerId);
    for (const row of rows) {
      try {
        ws.send(new Uint8Array(row.payload));
      } catch {
        break;
      }
    }
  }

  _broadcastControl(payload, excludePeerId = null) {
    const text = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att || att.peerId === excludePeerId) continue;
      try {
        ws.send(text);
      } catch {
        // ignore
      }
    }
  }

  async _scheduleNextAlarm() {
    const graceRows = this.ctx.storage.sql
      .exec("SELECT MIN(disconnected_at) AS min_dc FROM sessions WHERE disconnected_at IS NOT NULL")
      .toArray();
    const minDc = graceRows.length && graceRows[0].min_dc != null ? Number(graceRows[0].min_dc) : null;
    if (minDc != null) {
      const due = Math.max(Date.now() + 1000, minDc + GRACE_MS);
      await this.ctx.storage.setAlarm(due);
    } else if (this.ctx.getWebSockets().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + 2 * 3600_000);
    } else {
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/status")) {
      const sockets = this.ctx.getWebSockets();
      const hasHost =
        sockets.some((w) => w.deserializeAttachment()?.role === "host") || Boolean(this._getSession(1));
      return Response.json({ ok: true, hasHost, players: sockets.length }, { headers: CORS_HEADERS });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket Upgrade", { status: 426, headers: CORS_HEADERS });
    }

    const role = url.searchParams.get("role") === "host" ? "host" : "client";
    const maxPlayers = Math.min(8, Math.max(2, Number(url.searchParams.get("max") || 4)));
    const isReconnect = url.searchParams.get("reconnect") === "1";
    const reqPeerId = Number(url.searchParams.get("peerId") || 0);
    const reqToken = url.searchParams.get("token") || "";
    const clientUid = (url.searchParams.get("uid") || "").trim().slice(0, 64);
    const loadPeersRaw = (url.searchParams.get("loadPeers") || "").trim();

    const sockets = this.ctx.getWebSockets();
    const hostWs = sockets.find((w) => w.deserializeAttachment()?.role === "host") || null;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Handle session-token reconnect for either Host or Client
    if (isReconnect) {
      const sess = reqPeerId > 0 ? this._getSession(reqPeerId) : null;
      if (!sess || sess.token !== reqToken || sess.role !== role) {
        this.ctx.acceptWebSocket(server);
        server.send(JSON.stringify({ type: "error", code: "RECONNECT_EXPIRED", message: "Session expired" }));
        server.close(4005, "Reconnect expired");
        return new Response(null, { status: 101, webSocket: client });
      }

      // Close any stale half-open socket without triggering disconnect
      const oldWs = this._getSocketByPeerId(reqPeerId);
      if (oldWs) {
        oldWs.serializeAttachment(null);
        try {
          oldWs.close(4009, "Replaced by reconnect");
        } catch {
          // ignore
        }
      }

      this.ctx.storage.sql.exec("UPDATE sessions SET disconnected_at = NULL WHERE peer_id = ?", reqPeerId);
      server.serializeAttachment({
        role: sess.role,
        peerId: reqPeerId,
        token: sess.token,
        maxPlayers: Number(sess.max_players),
      });
      this.ctx.acceptWebSocket(server, [sess.role === "host" ? "host" : `peer:${reqPeerId}`]);
      await this._scheduleNextAlarm();

      if (sess.role === "host") {
        server.send(JSON.stringify({ type: "host_ready", peerId: 1, sessionToken: sess.token, reconnected: true }));
      } else {
        server.send(JSON.stringify({ type: "welcome", peerId: reqPeerId, sessionToken: sess.token, reconnected: true }));
      }
      this._flushPendingFrames(server, reqPeerId);
      this._broadcastControl({ type: "peer_reconnected", peerId: reqPeerId }, reqPeerId);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === "host") {
      const existingHostSess = this._getSession(1);
      if (hostWs || existingHostSess) {
        this.ctx.acceptWebSocket(server);
        server.send(JSON.stringify({ type: "error", code: "ROOM_TAKEN", message: "Room code already in use" }));
        server.close(4001, "Room already has a host");
        return new Response(null, { status: 101, webSocket: client });
      }
      const token = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO sessions (peer_id, role, token, max_players, disconnected_at) VALUES (1, 'host', ?, ?, NULL)",
        token,
        maxPlayers
      );
      if (loadPeersRaw) {
        const parsedPeers = loadPeersRaw
          .split(",")
          .map((x) => Number(x.trim()))
          .filter((n) => Number.isInteger(n) && n > 1);
        this.ctx.storage.sql.exec(
          "INSERT INTO room_props (k, v) VALUES ('load_peers', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          JSON.stringify(parsedPeers)
        );
      } else {
        this.ctx.storage.sql.exec("DELETE FROM room_props WHERE k = 'load_peers'");
      }
      server.serializeAttachment({ role: "host", peerId: 1, token, maxPlayers });
      this.ctx.acceptWebSocket(server, ["host"]);
      await this._scheduleNextAlarm();
      server.send(JSON.stringify({ type: "host_ready", peerId: 1, sessionToken: token }));
      return new Response(null, { status: 101, webSocket: client });
    }

    // Client initial join
    const hostSess = this._getSession(1);
    if (!hostWs && !hostSess) {
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "error", code: "ROOM_NOT_FOUND", message: "Room not found or host offline" }));
      server.close(4004, "Room not found");
      return new Response(null, { status: 101, webSocket: client });
    }

    // Reap expired client sessions first so stale grace-period entries never block new joins.
    const now = Date.now();
    const expiredClients = this.ctx.storage.sql
      .exec("SELECT peer_id FROM sessions WHERE role = 'client' AND disconnected_at IS NOT NULL AND ? - disconnected_at >= ?", now, GRACE_MS)
      .toArray();
    for (const row of expiredClients) {
      const pid = Number(row.peer_id);
      this._deleteSession(pid);
      if (hostWs) {
        try { hostWs.send(JSON.stringify({ type: "peer_disconnect", peerId: pid })); } catch { /* ignore */ }
      }
    }

    const limit = Number(hostSess?.max_players || hostWs?.deserializeAttachment()?.maxPlayers || 4);
    let activeSessions = this.ctx.storage.sql.exec("SELECT COUNT(*) AS cnt FROM sessions").toArray();
    let sessionCount = activeSessions.length ? Number(activeSessions[0].cnt) : sockets.length;

    // If the room appears full only because a crashed/disconnected client is still inside the 30s grace window,
    // evict the oldest disconnected client slot so the player can rejoin immediately with the room code.
    if (sessionCount >= limit) {
      const disconnectedClient = this.ctx.storage.sql
        .exec("SELECT peer_id FROM sessions WHERE role = 'client' AND disconnected_at IS NOT NULL ORDER BY disconnected_at ASC LIMIT 1")
        .toArray();
      if (disconnectedClient.length > 0) {
        const evictedId = Number(disconnectedClient[0].peer_id);
        this._deleteSession(evictedId);
        if (hostWs) {
          try { hostWs.send(JSON.stringify({ type: "peer_disconnect", peerId: evictedId })); } catch { /* ignore */ }
        }
        activeSessions = this.ctx.storage.sql.exec("SELECT COUNT(*) AS cnt FROM sessions").toArray();
        sessionCount = activeSessions.length ? Number(activeSessions[0].cnt) : sockets.length;
      }
    }

    if (sessionCount >= limit) {
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "error", code: "ROOM_FULL", message: "Room is full" }));
      server.close(4003, "Room full");
      return new Response(null, { status: 101, webSocket: client });
    }

    // Determine peerId:
    // 1) Reuse previously mapped peerId for the same persistent clientUid (enables mid-run & reload rejoin).
    // 2) If this is a loaded-save room (load_peers), pick an unoccupied saved peerId so client matches LoadRunLobby.
    // 3) Otherwise allocate a fresh peerId.
    let peerId = 0;
    if (clientUid) {
      const mapped = this.ctx.storage.sql.exec("SELECT peer_id FROM uid_map WHERE uid = ?", clientUid).toArray();
      if (mapped.length > 0 && Number(mapped[0].peer_id) > 1) {
        peerId = Number(mapped[0].peer_id);
        const oldWs = this._getSocketByPeerId(peerId);
        if (oldWs) {
          oldWs.serializeAttachment(null);
          try { oldWs.close(4009, "Replaced by fresh rejoin"); } catch { /* ignore */ }
        }
        const hadSession = Boolean(this._getSession(peerId));
        this._deleteSession(peerId);
        if (hadSession && hostWs) {
          try { hostWs.send(JSON.stringify({ type: "peer_disconnect", peerId })); } catch { /* ignore */ }
        }
      }
    }

    if (!peerId) {
      const lpRows = this.ctx.storage.sql.exec("SELECT v FROM room_props WHERE k = 'load_peers'").toArray();
      if (lpRows.length > 0) {
        try {
          const savedPeers = JSON.parse(String(lpRows[0].v));
          if (Array.isArray(savedPeers)) {
            for (const cand of savedPeers) {
              const pid = Number(cand);
              if (pid > 1 && !this._getSession(pid)) {
                peerId = pid;
                break;
              }
            }
          }
        } catch { /* ignore */ }
      }
    }

    if (!peerId) {
      peerId = this._nextPeerId();
    }

    if (clientUid) {
      this.ctx.storage.sql.exec(
        "INSERT INTO uid_map (uid, peer_id) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET peer_id = excluded.peer_id",
        clientUid,
        peerId
      );
    }

    const token = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO sessions (peer_id, role, token, max_players, disconnected_at) VALUES (?, 'client', ?, ?, NULL)",
      peerId,
      token,
      limit
    );
    server.serializeAttachment({ role: "client", peerId, token, maxPlayers: limit });
    this.ctx.acceptWebSocket(server, [`peer:${peerId}`]);
    await this._scheduleNextAlarm();

    server.send(JSON.stringify({ type: "welcome", peerId, sessionToken: token }));
    if (hostWs) {
      try {
        hostWs.send(JSON.stringify({ type: "peer_connect", peerId }));
      } catch {
        // ignore
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment();
    if (!att) return;

    if (typeof message === "string") {
      try {
        const cmd = JSON.parse(message);
        if (cmd.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", t: cmd.t }));
        } else if (cmd.type === "kick" && att.role === "host" && cmd.peerId) {
          const targetId = Number(cmd.peerId);
          this._deleteSession(targetId);
          const target = this._getSocketByPeerId(targetId);
          if (target && target !== ws) {
            target.serializeAttachment(null);
            target.close(4002, "Disconnected by host");
          }
        }
      } catch {
        // ignore malformed json
      }
      return;
    }

    // Binary frame: [targetHi, targetLo, senderHi, senderLo, channel, ...payload]
    const bytes = new Uint8Array(message);
    if (bytes.byteLength < 5) return;

    const targetPeerId = (bytes[0] << 8) | bytes[1];
    bytes[2] = (att.peerId >> 8) & 0xff;
    bytes[3] = att.peerId & 0xff;

    if (att.role === "client" && targetPeerId !== 1) return;

    const targetWs = this._getSocketByPeerId(targetPeerId);
    if (targetWs) {
      try {
        targetWs.send(bytes);
      } catch {
        const sess = this._getSession(targetPeerId);
        if (sess) this._enqueuePendingFrame(targetPeerId, bytes);
      }
    } else {
      // Buffer frames while target is in disconnect grace period
      const sess = this._getSession(targetPeerId);
      if (sess) this._enqueuePendingFrame(targetPeerId, bytes);
    }
  }

  async webSocketClose(ws, code, reason) {
    await this._handleDisconnect(ws, code, reason);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(ws) {
    await this._handleDisconnect(ws, 1006, "WebSocket error");
  }

  async _handleDisconnect(ws, code = 1006, reason = "") {
    const att = ws.deserializeAttachment();
    if (!att) return;
    ws.serializeAttachment(null);

    const intentional =
      code === 1000 ||
      code === 4002 ||
      reason === "Client left" ||
      reason === "Connection destroyed" ||
      reason === "Disconnected by host";

    if (intentional) {
      this._deleteSession(att.peerId);
      if (att.role === "host") {
        this._teardownRoom();
      } else {
        const hostWs = this._getSocketByPeerId(1);
        if (hostWs) {
          try {
            hostWs.send(JSON.stringify({ type: "peer_disconnect", peerId: att.peerId }));
          } catch {
            // ignore
          }
        }
      }
      await this._scheduleNextAlarm();
      return;
    }

    // Unexpected drop: enter 30s grace period instead of immediately tearing down the game
    this.ctx.storage.sql.exec(
      "UPDATE sessions SET disconnected_at = ? WHERE peer_id = ?",
      Date.now(),
      att.peerId
    );
    this._broadcastControl({ type: "peer_reconnecting", peerId: att.peerId, graceMs: GRACE_MS }, att.peerId);
    await this._scheduleNextAlarm();
  }

  _teardownRoom() {
    for (const other of this.ctx.getWebSockets()) {
      other.serializeAttachment(null);
      try {
        other.send(JSON.stringify({ type: "host_disconnect" }));
        other.close(4000, "Host disconnected");
      } catch {
        // ignore
      }
    }
    this.ctx.storage.sql.exec("DELETE FROM sessions");
    this.ctx.storage.sql.exec("DELETE FROM pending_frames");
    this.ctx.storage.sql.exec("DELETE FROM uid_map");
    this.ctx.storage.sql.exec("DELETE FROM room_props");
  }

  async alarm() {
    const now = Date.now();
    const expired = this.ctx.storage.sql
      .exec("SELECT peer_id, role FROM sessions WHERE disconnected_at IS NOT NULL AND ? - disconnected_at >= ?", now, GRACE_MS)
      .toArray();

    for (const row of expired) {
      const pid = Number(row.peer_id);
      if (row.role === "host") {
        this._teardownRoom();
        await this.ctx.storage.deleteAll();
        return;
      } else {
        this._deleteSession(pid);
        const hostWs = this._getSocketByPeerId(1);
        if (hostWs) {
          try {
            hostWs.send(JSON.stringify({ type: "peer_disconnect", peerId: pid }));
          } catch {
            // ignore
          }
        }
      }
    }

    const remainingSessions = this.ctx.storage.sql.exec("SELECT COUNT(*) AS cnt FROM sessions").toArray();
    const count = remainingSessions.length ? Number(remainingSessions[0].cnt) : 0;
    if (count === 0 && this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAll();
    } else {
      await this._scheduleNextAlarm();
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const origin = request.headers.get("Origin");
    if (!isAllowedOrigin(origin)) {
      return new Response("Forbidden Origin", { status: 403, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const match = url.pathname.match(/\/room\/([A-Za-z0-9_-]{3,16})(?:\/status)?$/);
    if (!match) {
      return Response.json(
        { ok: true, service: "sts2-mp-relay", usage: "/room/<CODE>" },
        { headers: CORS_HEADERS }
      );
    }

    const roomCode = match[1].toUpperCase();
    const id = env.ROOMS.idFromName(roomCode);
    const stub = env.ROOMS.get(id);
    return stub.fetch(request);
  },
};
