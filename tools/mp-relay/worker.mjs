import { DurableObject } from "cloudflare:workers";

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
        )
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

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/status")) {
      const sockets = this.ctx.getWebSockets();
      const hasHost = sockets.some((w) => w.deserializeAttachment()?.role === "host");
      return Response.json({ ok: true, hasHost, players: sockets.length }, { headers: CORS_HEADERS });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket Upgrade", { status: 426, headers: CORS_HEADERS });
    }

    const role = url.searchParams.get("role") === "host" ? "host" : "client";
    const maxPlayers = Math.min(8, Math.max(2, Number(url.searchParams.get("max") || 4)));
    const sockets = this.ctx.getWebSockets();
    const hostWs = sockets.find((w) => w.deserializeAttachment()?.role === "host") || null;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (role === "host") {
      if (hostWs) {
        this.ctx.acceptWebSocket(server);
        server.send(JSON.stringify({ type: "error", code: "ROOM_TAKEN", message: "Room code already in use" }));
        server.close(4001, "Room already has a host");
        return new Response(null, { status: 101, webSocket: client });
      }
      server.serializeAttachment({ role: "host", peerId: 1, maxPlayers });
      this.ctx.acceptWebSocket(server, ["host"]);
      await this.ctx.storage.setAlarm(Date.now() + 2 * 3600_000);
      server.send(JSON.stringify({ type: "host_ready", peerId: 1 }));
      return new Response(null, { status: 101, webSocket: client });
    }

    // Client role
    if (!hostWs) {
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "error", code: "ROOM_NOT_FOUND", message: "Room not found or host offline" }));
      server.close(4004, "Room not found");
      return new Response(null, { status: 101, webSocket: client });
    }

    const hostAtt = hostWs.deserializeAttachment() || {};
    const limit = hostAtt.maxPlayers || 4;
    if (sockets.length >= limit) {
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "error", code: "ROOM_FULL", message: "Room is full" }));
      server.close(4003, "Room full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const peerId = this._nextPeerId();
    server.serializeAttachment({ role: "client", peerId });
    this.ctx.acceptWebSocket(server, [`peer:${peerId}`]);
    await this.ctx.storage.setAlarm(Date.now() + 2 * 3600_000);

    server.send(JSON.stringify({ type: "welcome", peerId }));
    try {
      hostWs.send(JSON.stringify({ type: "peer_connect", peerId }));
    } catch {
      // ignore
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
          const target = this._getSocketByPeerId(Number(cmd.peerId));
          if (target && target !== ws) {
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
    // Stamp authenticated senderPeerId to prevent spoofing
    bytes[2] = (att.peerId >> 8) & 0xff;
    bytes[3] = att.peerId & 0xff;

    // Clients may only send to Host (peerId = 1); Host may send to any connected Client
    if (att.role === "client" && targetPeerId !== 1) return;

    const targetWs = this._getSocketByPeerId(targetPeerId);
    if (targetWs) {
      try {
        targetWs.send(bytes);
      } catch {
        // target closed
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    this._handleDisconnect(ws);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(ws) {
    this._handleDisconnect(ws);
  }

  _handleDisconnect(ws) {
    const att = ws.deserializeAttachment();
    if (!att) return;
    ws.serializeAttachment(null);

    if (att.role === "host") {
      for (const other of this.ctx.getWebSockets()) {
        if (other === ws) continue;
        try {
          other.send(JSON.stringify({ type: "host_disconnect" }));
          other.close(4000, "Host disconnected");
        } catch {
          // ignore
        }
      }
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
  }

  async alarm() {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) {
      await this.ctx.storage.deleteAll();
    } else {
      await this.ctx.storage.setAlarm(Date.now() + 2 * 3600_000);
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (!isAllowedOrigin(request.headers.get("Origin"))) {
      return new Response("Forbidden origin", { status: 403 });
    }

    const url = new URL(request.url);
    // Match both /mp/room/:code and /room/:code
    const match = url.pathname.match(/^(?:\/mp)?\/room\/([A-Za-z0-9_-]{3,16})(\/status)?$/);
    if (!match) {
      if (url.pathname === "/mp/health" || url.pathname === "/health") {
        return Response.json({ ok: true, service: "sts2-mp-relay" }, { headers: CORS_HEADERS });
      }
      return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
    }

    const roomCode = match[1].toUpperCase();
    const id = env.ROOMS.idFromName(roomCode);
    const stub = env.ROOMS.get(id);
    return stub.fetch(request);
  },
};
