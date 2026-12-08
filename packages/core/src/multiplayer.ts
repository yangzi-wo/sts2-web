// Web multiplayer transport (WebSocket + in-memory loopback backing Godot.ENetConnection / Godot.ENetPacketPeer)
// and StartRunLobby / JoinFlow / RunManager multiplayer session helpers.
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as G from './gen/sts2';
import './overrides';
import { ext, stubOf } from './rt/core';
import { onFrame } from './rt/tween';

const g = G as any;

const EVENT_CONNECT = 1;
const EVENT_DISCONNECT = 2;
const EVENT_RECEIVE = 3;

const PEER_DISCONNECTED = 0;
const PEER_CONNECTING = 1;
const PEER_CONNECTED = 5;

const wrapVariant = (v: any) => ({ As: () => v });

interface QueuedEvent {
  type: number;
  peer: any;
  channel: number;
  packet?: number[];
}

// ------------------------------------------------------------------ In-memory loopback bus (for headless tests)
interface LoopbackRoom {
  hostConn: any;
  nextPeerId: number;
  clients: Map<number, { clientConn: any; clientPeerOnClient: any; clientPeerOnHost: any }>;
}
const loopbackRooms = new Map<number, LoopbackRoom>();

// ------------------------------------------------------------------ Reconnect & network status notifications
export interface MpReconnectStatus {
  state: 'idle' | 'connected' | 'reconnecting' | 'peer_reconnecting' | 'reconnected';
  attempt?: number;
  peerId?: number;
}
let mpStatus: MpReconnectStatus = { state: 'idle' };
const mpStatusListeners = new Set<(s: MpReconnectStatus) => void>();
let statusClearTimer: any = null;
function emitMpStatus(next: MpReconnectStatus) {
  mpStatus = next;
  if (statusClearTimer) { clearTimeout(statusClearTimer); statusClearTimer = null; }
  if (next.state === 'reconnected') {
    statusClearTimer = setTimeout(() => {
      if (mpStatus.state === 'reconnected') emitMpStatus({ state: 'connected' });
    }, 2500);
  }
  for (const fn of mpStatusListeners) {
    try { fn(mpStatus); } catch {}
  }
}
export function onMpStatusChange(cb: (s: MpReconnectStatus) => void): () => void {
  mpStatusListeners.add(cb);
  cb(mpStatus);
  return () => { mpStatusListeners.delete(cb); };
}
export function getMpStatus(): MpReconnectStatus { return mpStatus; }

// ------------------------------------------------------------------ Pre-opened WebSocket handoff
interface PreOpenedSocket {
  ws: WebSocket;
  role: 'host' | 'client';
  assignedPeerId: number;
  sessionToken?: string;
  urls: string[];
  bufferedMessages: (string | ArrayBuffer)[];
}
const pendingSockets = new Map<string, PreOpenedSocket>();

function createPeerInstance(peerId: number, initialState: number, sendFn: (channel: number, bytes: number[]) => number, closeFn: () => void) {
  const PeerCls = stubOf('Godot.ENetPacketPeer') as any;
  const peer = PeerCls ? new PeerCls() : {};
  peer._peerId = peerId;
  peer._state = initialState;
  peer._currentPacket = [] as number[];
  peer._sendFn = sendFn;
  peer._closeFn = closeFn;
  return peer;
}

function installENetTransport() {
  const ENetConn = stubOf('Godot.ENetConnection') as any;
  const ENetPeer = stubOf('Godot.ENetPacketPeer') as any;
  if (!ENetConn || !ENetPeer || ENetConn.$webTransportInstalled) return;
  ENetConn.$webTransportInstalled = true;

  ENetPeer.prototype.GetState = function () { return this._state ?? PEER_DISCONNECTED; };
  ENetPeer.prototype.IsActive = function () { return (this._state ?? PEER_DISCONNECTED) === PEER_CONNECTED; };
  ENetPeer.prototype.GetPacket = function () { return this._currentPacket ?? []; };
  ENetPeer.prototype.GetPacketError = function () { return 0; };
  ENetPeer.prototype.SetTimeout = function () {};
  ENetPeer.prototype.Send = function (channel: number, packetBytes: number[]) {
    if (this._state !== PEER_CONNECTED || !this._sendFn) return 1;
    return this._sendFn(channel, packetBytes);
  };
  const disconnectPeer = function (this: any) {
    if (this._state === PEER_DISCONNECTED) return;
    this._state = PEER_DISCONNECTED;
    this._closeFn?.();
  };
  ENetPeer.prototype.PeerDisconnect = disconnectPeer;
  ENetPeer.prototype.PeerDisconnectLater = disconnectPeer;
  ENetPeer.prototype.PeerDisconnectNow = disconnectPeer;
  ENetPeer.prototype.Reset = disconnectPeer;

  // Shared transparent WebSocket reconnect helper for both Host and Client
  const setupReconnectLoop = (
    conn: any,
    pre: PreOpenedSocket,
    onMessage: (data: string | ArrayBuffer) => void,
    onFinalDisconnect: () => void,
    outQueue: Uint8Array[],
  ) => {
    let currentWs = pre.ws;
    let reconnecting = false;
    let reconnectTimer: any = null;
    conn._intentionalClose = false;
    conn._ws = currentWs;
    emitMpStatus({ state: 'connected' });

    const flushOut = (ws: WebSocket) => {
      while (outQueue.length > 0 && ws.readyState === WebSocket.OPEN) {
        const pkt = outQueue.shift()!;
        try { ws.send(pkt); } catch { outQueue.unshift(pkt); break; }
      }
    };

    const bindWs = (ws: WebSocket) => {
      currentWs = ws;
      conn._ws = ws;
      activeKeepaliveWs = ws;
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (ev) => {
        onMessage(ev.data);
        // Immediately pump activeNetService in a microtask so background/minimized host tabs respond in <1ms without waiting for rAF
        queueMicrotask(() => { try { activeNetService?.Update?.(); } catch {} });
      };
      ws.onclose = (ev) => {
        if (ws !== currentWs) return;
        const fatalCode = ev.code === 1000 || ev.code === 4000 || ev.code === 4002 || ev.code === 4005;
        if (conn._intentionalClose || fatalCode || !pre.sessionToken || !pre.urls.length) {
          emitMpStatus({ state: 'idle' });
          onFinalDisconnect();
          return;
        }
        if (reconnecting) return;
        reconnecting = true;
        const startedAt = Date.now();
        let attempt = 0;

        const tryReconnect = async () => {
          if (conn._intentionalClose) return;
          if (Date.now() - startedAt > 28000) {
            reconnecting = false;
            emitMpStatus({ state: 'idle' });
            onFinalDisconnect();
            return;
          }
          attempt++;
          emitMpStatus({ state: 'reconnecting', attempt });
          const reconnectUrls = pre.urls.map((u) => {
            const sep = u.includes('?') ? '&' : '?';
            return `${u}${sep}reconnect=1&peerId=${pre.assignedPeerId}&token=${encodeURIComponent(pre.sessionToken!)}`;
          });
          try {
            const nextPre = await connectRelaySocket(reconnectUrls, pre.role);
            if (conn._intentionalClose) {
              try { nextPre.ws.close(1000, 'Connection destroyed'); } catch {}
              return;
            }
            reconnecting = false;
            bindWs(nextPre.ws);
            for (const m of nextPre.bufferedMessages.splice(0)) onMessage(m);
            flushOut(nextPre.ws);
            emitMpStatus({ state: 'reconnected' });
          } catch (err: any) {
            if (conn._intentionalClose) return;
            if (err?.message === 'RECONNECT_EXPIRED' || err?.message === 'ROOM_NOT_FOUND') {
              reconnecting = false;
              emitMpStatus({ state: 'idle' });
              onFinalDisconnect();
              return;
            }
            const delay = Math.min(4000, 500 * Math.pow(1.5, attempt - 1));
            reconnectTimer = setTimeout(tryReconnect, delay);
          }
        };

        reconnectTimer = setTimeout(tryReconnect, 500);
      };
    };

    conn._cancelReconnect = () => {
      conn._intentionalClose = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    };

    bindWs(pre.ws);
    for (const m of pre.bufferedMessages.splice(0)) onMessage(m);
  };

  // Bind a pre-opened WebSocket to an ENetConnection instance
  const attachWebSocketHost = (conn: any, pre: PreOpenedSocket) => {
    conn._peers = new Map<number, any>();
    const outQueue: Uint8Array[] = [];

    const sendFrame = (targetPeerId: number, channel: number, bytes: number[]) => {
      if (conn._intentionalClose) return 1;
      const frame = new Uint8Array(5 + bytes.length);
      frame[0] = (targetPeerId >> 8) & 0xff;
      frame[1] = targetPeerId & 0xff;
      frame[2] = 0;
      frame[3] = 1; // host peerId = 1
      frame[4] = channel & 0xff;
      for (let i = 0; i < bytes.length; i++) frame[5 + i] = bytes[i] & 0xff;
      const ws: WebSocket | null = conn._ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(frame);
        return 0;
      }
      if (outQueue.length < 200) {
        outQueue.push(frame);
        return 0;
      }
      return 1;
    };

    const handleRawMessage = (data: string | ArrayBuffer) => {
      if (typeof data === 'string') {
        try {
          const msg = JSON.parse(data);
          if (msg.type === 'peer_reconnecting' && msg.peerId) {
            emitMpStatus({ state: 'peer_reconnecting', peerId: Number(msg.peerId) });
          } else if (msg.type === 'peer_reconnected' && msg.peerId) {
            emitMpStatus({ state: 'reconnected', peerId: Number(msg.peerId) });
          } else if (msg.type === 'peer_connect' && msg.peerId) {
            const pid = Number(msg.peerId);
            const prev = conn._peers.get(pid);
            if (prev) {
              conn._peers.delete(pid);
              if (prev._state !== PEER_DISCONNECTED) {
                prev._state = PEER_DISCONNECTED;
                conn._queue.push({ type: EVENT_DISCONNECT, peer: prev, channel: 0 });
              }
            }
            const peer = createPeerInstance(
              pid,
              PEER_CONNECTED,
              (ch, b) => sendFrame(pid, ch, b),
              () => {
                try { if (conn._ws?.readyState === WebSocket.OPEN) conn._ws.send(JSON.stringify({ type: 'kick', peerId: pid })); } catch {}
              }
            );
            conn._peers.set(pid, peer);
            conn._queue.push({ type: EVENT_CONNECT, peer, channel: 0 });
          } else if (msg.type === 'peer_disconnect' && msg.peerId) {
            const pid = Number(msg.peerId);
            const peer = conn._peers.get(pid);
            if (peer) {
              conn._peers.delete(pid);
              peer._state = PEER_DISCONNECTED;
              conn._queue.push({ type: EVENT_DISCONNECT, peer, channel: 0 });
            }
          }
        } catch {}
        return;
      }
      const buf = new Uint8Array(data);
      if (buf.byteLength < 5) return;
      const senderId = (buf[2] << 8) | buf[3];
      const channel = buf[4];
      let peer = conn._peers.get(senderId);
      if (!peer) {
        peer = createPeerInstance(
          senderId,
          PEER_CONNECTED,
          (ch, b) => sendFrame(senderId, ch, b),
          () => { try { if (conn._ws?.readyState === WebSocket.OPEN) conn._ws.send(JSON.stringify({ type: 'kick', peerId: senderId })); } catch {} }
        );
        conn._peers.set(senderId, peer);
        conn._queue.push({ type: EVENT_CONNECT, peer, channel: 0 });
      }
      conn._queue.push({ type: EVENT_RECEIVE, peer, channel, packet: Array.from(buf.subarray(5)) });
    };

    setupReconnectLoop(
      conn,
      pre,
      handleRawMessage,
      () => {
        for (const [, peer] of conn._peers) {
          if (peer._state !== PEER_DISCONNECTED) {
            peer._state = PEER_DISCONNECTED;
            conn._queue.push({ type: EVENT_DISCONNECT, peer, channel: 0 });
          }
        }
        conn._peers.clear();
      },
      outQueue,
    );
  };

  const attachWebSocketClient = (conn: any, pre: PreOpenedSocket) => {
    const myPeerId = pre.assignedPeerId;
    const outQueue: Uint8Array[] = [];
    const hostPeer = createPeerInstance(
      1,
      PEER_CONNECTED,
      (channel, bytes) => {
        if (conn._intentionalClose) return 1;
        const frame = new Uint8Array(5 + bytes.length);
        frame[0] = 0;
        frame[1] = 1; // target = host (1)
        frame[2] = (myPeerId >> 8) & 0xff;
        frame[3] = myPeerId & 0xff;
        frame[4] = channel & 0xff;
        for (let i = 0; i < bytes.length; i++) frame[5 + i] = bytes[i] & 0xff;
        const ws: WebSocket | null = conn._ws;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(frame);
          return 0;
        }
        if (outQueue.length < 200) {
          outQueue.push(frame);
          return 0;
        }
        return 1;
      },
      () => {
        conn._cancelReconnect?.();
        try { conn._ws?.close(1000, 'Client left'); } catch {}
      }
    );
    conn._hostPeer = hostPeer;
    conn._queue.push({ type: EVENT_CONNECT, peer: hostPeer, channel: 0 });

    const handleRawMessage = (data: string | ArrayBuffer) => {
      if (typeof data === 'string') {
        try {
          const msg = JSON.parse(data);
          if (msg.type === 'peer_reconnecting') {
            emitMpStatus({ state: 'peer_reconnecting', peerId: Number(msg.peerId || 1) });
          } else if (msg.type === 'peer_reconnected') {
            emitMpStatus({ state: 'reconnected', peerId: Number(msg.peerId || 1) });
          } else if (msg.type === 'host_disconnect') {
            conn._cancelReconnect?.();
            if (hostPeer._state !== PEER_DISCONNECTED) {
              hostPeer._state = PEER_DISCONNECTED;
              conn._queue.push({ type: EVENT_DISCONNECT, peer: hostPeer, channel: 0 });
            }
          }
        } catch {}
        return;
      }
      const buf = new Uint8Array(data);
      if (buf.byteLength < 5) return;
      const channel = buf[4];
      conn._queue.push({ type: EVENT_RECEIVE, peer: hostPeer, channel, packet: Array.from(buf.subarray(5)) });
    };

    setupReconnectLoop(
      conn,
      pre,
      handleRawMessage,
      () => {
        if (hostPeer._state !== PEER_DISCONNECTED) {
          hostPeer._state = PEER_DISCONNECTED;
          conn._queue.push({ type: EVENT_DISCONNECT, peer: hostPeer, channel: 0 });
        }
      },
      outQueue,
    );
    return hostPeer;
  };

  ENetConn.prototype._ensureQueue = function () {
    if (!this._queue) this._queue = [] as QueuedEvent[];
  };

  ENetConn.prototype.CreateHost = function () {
    this._ensureQueue();
    return 0;
  };

  ENetConn.prototype.CreateHostBound = function (_bindAddr: string, bindPort: number) {
    this._ensureQueue();
    const tokenKey = `host:${bindPort}`;
    const pre = pendingSockets.get(tokenKey);
    if (pre) {
      pendingSockets.delete(tokenKey);
      attachWebSocketHost(this, pre);
      return 0;
    }
    // Fallback: in-memory loopback host on bindPort (used by headless Vitest tests)
    this._loopbackPort = bindPort;
    loopbackRooms.set(bindPort, { hostConn: this, nextPeerId: 2, clients: new Map() });
    return 0;
  };

  ENetConn.prototype.ConnectToHost = function (address: string, port: number) {
    this._ensureQueue();
    const tokenKey = `client:${address}:${port}`;
    const pre = pendingSockets.get(tokenKey);
    if (pre) {
      pendingSockets.delete(tokenKey);
      return attachWebSocketClient(this, pre);
    }
    // Loopback client
    const room = loopbackRooms.get(port);
    if (!room) {
      return createPeerInstance(1, PEER_DISCONNECTED, () => 1, () => {});
    }
    let pid = 2;
    while (room.clients.has(pid)) pid++;
    if (pid >= room.nextPeerId) room.nextPeerId = pid + 1;
    let clientPeerOnHost: any = null;
    const clientPeerOnClient = createPeerInstance(
      1,
      PEER_CONNECTED,
      (channel, bytes) => {
        if (!room.clients.has(pid)) return 1;
        const copy = bytes.slice();
        queueMicrotask(() => {
          if (clientPeerOnHost._state === PEER_CONNECTED) {
            room.hostConn._queue.push({ type: EVENT_RECEIVE, peer: clientPeerOnHost, channel, packet: copy });
          }
        });
        return 0;
      },
      () => {
        if (!room.clients.has(pid)) return;
        room.clients.delete(pid);
        if (clientPeerOnHost._state !== PEER_DISCONNECTED) {
          clientPeerOnHost._state = PEER_DISCONNECTED;
          room.hostConn._queue.push({ type: EVENT_DISCONNECT, peer: clientPeerOnHost, channel: 0 });
        }
      }
    );
    clientPeerOnHost = createPeerInstance(
      pid,
      PEER_CONNECTED,
      (channel, bytes) => {
        if (!room.clients.has(pid)) return 1;
        const copy = bytes.slice();
        queueMicrotask(() => {
          if (clientPeerOnClient._state === PEER_CONNECTED) {
            this._queue.push({ type: EVENT_RECEIVE, peer: clientPeerOnClient, channel, packet: copy });
          }
        });
        return 0;
      },
      () => {
        if (!room.clients.has(pid)) return;
        room.clients.delete(pid);
        if (clientPeerOnClient._state !== PEER_DISCONNECTED) {
          clientPeerOnClient._state = PEER_DISCONNECTED;
          this._queue.push({ type: EVENT_DISCONNECT, peer: clientPeerOnClient, channel: 0 });
        }
      }
    );
    room.clients.set(pid, { clientConn: this, clientPeerOnClient, clientPeerOnHost });
    this._queue.push({ type: EVENT_CONNECT, peer: clientPeerOnClient, channel: 0 });
    room.hostConn._queue.push({ type: EVENT_CONNECT, peer: clientPeerOnHost, channel: 0 });
    return clientPeerOnClient;
  };

  ENetConn.prototype.Service = function () {
    this._ensureQueue();
    if (!this._queue.length) return null;
    const ev: QueuedEvent = this._queue.shift()!;
    if (ev.type === EVENT_RECEIVE && ev.peer) {
      ev.peer._currentPacket = ev.packet ?? [];
    }
    return [wrapVariant(ev.type), wrapVariant(ev.peer), wrapVariant(0), wrapVariant(ev.channel)];
  };

  // Ensure ENetHost cleans up _connectedPeers on transport-level EVENT_DISCONNECT (type 2 / num 3),
  // otherwise rejoining with the same peerId triggers IdCollision in DoClientHandshake.
  const ENetHostCls = g.ENetHost;
  if (ENetHostCls && !ENetHostCls.prototype._sts2DisconnectPatched) {
    ENetHostCls.prototype._sts2DisconnectPatched = true;
    ENetHostCls.prototype.Update = function () {
      this.AssertHostStarted();
      let $r: any, $c: boolean, output: any;
      while ($r = { v: undefined }, $c = g.ENetConnectionExtension.TryService(this._connection, $r), output = $r.v, $c) {
        const type = output.type;
        const num = type - (-1);
        if (num <= 4) {
          switch (num) {
            case 3: {
              const conn = this.GetConnectionByPeer(output.peer);
              if (conn != null) {
                this.HandleClientDisconnection(conn, g.NetError.Quit, true);
              }
              continue;
            }
            case 0:
              this._logger.Error('Got error from ENetConnection! TODO: Expand me', 1);
              continue;
            case 2:
              g.TaskHelper.RunSafely(this.DoClientHandshake(output.peer));
              continue;
            case 4:
              this.HandlePacketReceived(output);
              continue;
          }
        }
      }
    };
  }

  ENetConn.prototype.Flush = function () {};

  ENetConn.prototype.Destroy = function () {
    this._cancelReconnect?.();
    if (this._ws) {
      try { this._ws.close(1000, 'Connection destroyed'); } catch {}
      this._ws = null;
    }
    emitMpStatus({ state: 'idle' });
    if (this._loopbackPort != null) {
      const room = loopbackRooms.get(this._loopbackPort);
      if (room && room.hostConn === this) {
        for (const [, c] of room.clients) {
          c.clientPeerOnClient._state = PEER_DISCONNECTED;
          c.clientConn._queue.push({ type: EVENT_DISCONNECT, peer: c.clientPeerOnClient, channel: 0 });
        }
        loopbackRooms.delete(this._loopbackPort);
      }
      this._loopbackPort = null;
    }
    if (this._queue) this._queue.length = 0;
  };
}

installENetTransport();

// ------------------------------------------------------------------ High-level WebSocket Relay Session API
const DEFAULT_PRIMARY_RELAY = 'wss://sts2.yangziqwq.org/mp';
const DEFAULT_FALLBACK_RELAY = 'wss://sts2-mp-relay.yzi606999.workers.dev';

export function getPersistentClientUid(): string {
  try {
    if (typeof localStorage === 'undefined') return '';
    let uid = localStorage.getItem('sts2_mp_uid');
    if (!uid) {
      uid = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem('sts2_mp_uid', uid);
    }
    return uid;
  } catch {
    return '';
  }
}

export function resolveRelayEndpoints(
  roomCode: string,
  role: 'host' | 'client',
  maxPlayers = 4,
  opts?: { uid?: string; loadPeers?: number[] }
): string[] {
  const code = encodeURIComponent(roomCode.trim().toUpperCase());
  const params = new URLSearchParams({ role, max: String(maxPlayers) });
  if (opts?.uid) params.set('uid', opts.uid);
  if (opts?.loadPeers?.length) params.set('loadPeers', opts.loadPeers.join(','));
  const qs = params.toString();
  const custom = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('relay') : null;
  if (custom) return [`${custom.replace(/\/+$/, '')}/room/${code}?${qs}`];

  if (typeof window !== 'undefined') {
    const h = window.location.hostname.toLowerCase();
    if (h === 'sts2.yangziqwq.org') {
      return [
        `wss://sts2.yangziqwq.org/mp/room/${code}?${qs}`,
        `${DEFAULT_FALLBACK_RELAY}/room/${code}?${qs}`,
      ];
    }
  }
  return [
    `${DEFAULT_PRIMARY_RELAY}/room/${code}?${qs}`,
    `${DEFAULT_FALLBACK_RELAY}/room/${code}?${qs}`,
  ];
}

export function generateRoomCode(len = 6): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // unambiguous chars
  let out = '';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  for (let i = 0; i < len; i++) out += alphabet[buf[i] % alphabet.length];
  return out;
}

function connectRelaySocket(urls: string[], expectedRole: 'host' | 'client'): Promise<PreOpenedSocket> {
  const tryOne = (url: string) =>
    new Promise<PreOpenedSocket>((resolve, reject) => {
      let settled = false;
      const buffered: (string | ArrayBuffer)[] = [];
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error('CONNECT_TIMEOUT'));
      }, 7000);

      ws.onmessage = (ev) => {
        if (settled) {
          buffered.push(ev.data);
          return;
        }
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'error') {
              settled = true;
              clearTimeout(timer);
              try { ws.close(); } catch {}
              reject(new Error(msg.code || msg.message || 'RELAY_ERROR'));
              return;
            }
            if (expectedRole === 'host' && msg.type === 'host_ready') {
              settled = true;
              clearTimeout(timer);
              resolve({
                ws,
                role: 'host',
                assignedPeerId: 1,
                sessionToken: msg.sessionToken,
                urls,
                bufferedMessages: buffered,
              });
              return;
            }
            if (expectedRole === 'client' && msg.type === 'welcome' && msg.peerId) {
              settled = true;
              clearTimeout(timer);
              resolve({
                ws,
                role: 'client',
                assignedPeerId: Number(msg.peerId),
                sessionToken: msg.sessionToken,
                urls,
                bufferedMessages: buffered,
              });
              return;
            }
          } catch {}
        }
        buffered.push(ev.data);
      };

      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('WEBSOCKET_ERROR'));
      };

      ws.onclose = (ev) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(ev.reason || `CLOSED_${ev.code}`));
      };
    });

  return (async () => {
    let lastErr: any = null;
    for (const u of urls) {
      try {
        return await tryOne(u);
      } catch (err: any) {
        lastErr = err;
        // Room-level logical rejections should not retry fallback endpoint
        if (['ROOM_NOT_FOUND', 'ROOM_FULL', 'ROOM_TAKEN'].includes(err?.message)) throw err;
      }
    }
    throw lastErr || new Error('CONNECT_FAILED');
  })();
}

// Active session ticker: drives NetHostGameService.Update() / NetClientGameService.Update() every frame + background timer
let activeNetService: any = null;
let activeKeepaliveWs: WebSocket | null = null;
let stopFrameTicker: (() => void) | null = null;
let bgPumpTimer: any = null;
let keepaliveTimer: any = null;

export function bindActiveNetService(netService: any, ws?: WebSocket | null) {
  stopActiveNetService(false);
  activeNetService = netService;
  activeKeepaliveWs = ws ?? null;
  const pumpOnce = () => {
    if (!activeNetService) return false;
    try {
      activeNetService.Update?.();
    } catch (e) {
      console.warn('[mp] NetService.Update error:', e);
    }
    return true;
  };
  stopFrameTicker = onFrame(pumpOnce);
  // Secondary timer ensures Update() still ticks even when the browser throttles or pauses rAF in background tabs
  bgPumpTimer = setInterval(pumpOnce, 50);
  if (ws) {
    keepaliveTimer = setInterval(() => {
      const cur = activeKeepaliveWs;
      if (cur && cur.readyState === WebSocket.OPEN) {
        try { cur.send(JSON.stringify({ type: 'ping', t: Date.now() })); } catch {}
      }
    }, 10000);
  }
}

export function stopActiveNetService(disconnect = true) {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  activeKeepaliveWs = null;
  if (bgPumpTimer) {
    clearInterval(bgPumpTimer);
    bgPumpTimer = null;
  }
  if (stopFrameTicker) {
    stopFrameTicker();
    stopFrameTicker = null;
  }
  if (activeNetService && disconnect) {
    try {
      activeNetService.Disconnect?.(g.NetError?.Quit ?? 0, true);
    } catch {}
  }
  activeNetService = null;
}

export function getActiveNetService() {
  return activeNetService;
}

let virtualPortSeq = 10000;

export interface MpSessionHandle {
  kind: 'lobby' | 'loaded_lobby' | 'rejoin';
  role: 'host' | 'client';
  roomCode: string;
  netService: any;
  lobby?: any;
  rejoinResponse?: any;
  gameMode?: number;
  localPeerId: number;
}

export async function createHostedLobby(lobbyListener: any, maxPlayers = 4, customRoomCode?: string): Promise<MpSessionHandle> {
  installENetTransport();
  stopActiveNetService(true);

  const roomCode = (customRoomCode || generateRoomCode(6)).trim().toUpperCase();
  const urls = resolveRelayEndpoints(roomCode, 'host', maxPlayers);
  const pre = await connectRelaySocket(urls, 'host');
  const port = ++virtualPortSeq;
  pendingSockets.set(`host:${port}`, pre);

  const netService = new g.NetHostGameService().$ctor_NetHostGameService();
  const err = netService.StartENetHost(port, maxPlayers);
  if (err != null && err.errorReason) {
    try { pre.ws.close(); } catch {}
    throw new Error('START_HOST_FAILED');
  }

  bindActiveNetService(netService, pre.ws);

  const lobby = new g.StartRunLobby().$ctor_StartRunLobby$4(
    g.GameMode.Standard,
    netService,
    lobbyListener,
    maxPlayers
  );
  const unlockState = g.SaveManager.Instance.GenerateUnlockStateFromProgress();
  const maxMpAsc = g.SaveManager.Instance.Progress?.MaxMultiplayerAscension ?? 0;
  lobby.AddLocalHostPlayer(unlockState, maxMpAsc);

  return { kind: 'lobby', role: 'host', roomCode, netService, lobby, localPeerId: 1 };
}

export async function createLoadedHostedLobby(lobbyListener: any, customRoomCode?: string): Promise<MpSessionHandle> {
  installENetTransport();
  stopActiveNetService(true);

  const sm = g.SaveManager.Instance;
  const res = sm.LoadAndCanonicalizeMultiplayerRunSave(1);
  if (!res?.Success || !res.SaveData) {
    throw new Error('INVALID_MULTIPLAYER_SAVE');
  }
  const save = res.SaveData;
  const savedPlayers = Array.from(save.Players as any[]);
  const maxPlayers = Math.max(2, Math.min(8, savedPlayers.length));
  const loadPeers = savedPlayers
    .map((p: any) => Number(p.NetId))
    .filter((id: number) => Number.isFinite(id) && id > 1);

  const roomCode = (customRoomCode || generateRoomCode(6)).trim().toUpperCase();
  const urls = resolveRelayEndpoints(roomCode, 'host', maxPlayers, { loadPeers });
  const pre = await connectRelaySocket(urls, 'host');
  const port = ++virtualPortSeq;
  pendingSockets.set(`host:${port}`, pre);

  const netService = new g.NetHostGameService().$ctor_NetHostGameService();
  const err = netService.StartENetHost(port, maxPlayers);
  if (err != null && err.errorReason) {
    try { pre.ws.close(); } catch {}
    throw new Error('START_HOST_FAILED');
  }

  bindActiveNetService(netService, pre.ws);

  const lobby = new g.LoadRunLobby().$ctor_LoadRunLobby$INetGameService_ILoadRunLobbyListener_SerializableRun(
    netService,
    lobbyListener,
    save
  );
  lobby.AddLocalHostPlayer();

  return { kind: 'loaded_lobby', role: 'host', roomCode, netService, lobby, localPeerId: 1 };
}

export async function joinHostedLobby(roomCodeRaw: string, lobbyListener: any): Promise<MpSessionHandle> {
  installENetTransport();
  stopActiveNetService(true);

  const roomCode = roomCodeRaw.trim().toUpperCase();
  if (!roomCode) throw new Error('EMPTY_ROOM_CODE');

  const uid = getPersistentClientUid();
  const urls = resolveRelayEndpoints(roomCode, 'client', 4, { uid });
  const pre = await connectRelaySocket(urls, 'client');
  const port = ++virtualPortSeq;
  const virtualIp = `relay-${roomCode}`;
  pendingSockets.set(`client:${virtualIp}:${port}`, pre);

  const initializer = new g.ENetClientConnectionInitializer().$ctor_ENetClientConnectionInitializer(
    pre.assignedPeerId,
    virtualIp,
    port
  );
  const joinFlow = new g.JoinFlow().$ctor_JoinFlow();
  const sceneTree = (ext('Godot.Engine') as any).GetMainLoop();

  let joinResult: any;
  try {
    joinResult = await joinFlow.Begin(initializer, sceneTree);
  } catch (e) {
    try { pre.ws.close(); } catch {}
    throw e;
  }

  const netService = joinFlow.NetService;
  // Take over per-frame Update() immediately after JoinFlow.Begin stops its temporary loop
  bindActiveNetService(netService, pre.ws);

  const sessionState = joinResult.sessionState;
  if (sessionState === g.RunSessionState.InLoadedLobby && joinResult.loadJoinResponse) {
    const lobby = new g.LoadRunLobby().$ctor_LoadRunLobby$INetGameService_ILoadRunLobbyListener_ClientLoadJoinResponseMessage(
      netService,
      lobbyListener,
      joinResult.loadJoinResponse
    );
    return { kind: 'loaded_lobby', role: 'client', roomCode, netService, lobby, localPeerId: pre.assignedPeerId };
  }

  if (sessionState === g.RunSessionState.Running && joinResult.rejoinResponse) {
    return {
      kind: 'rejoin',
      role: 'client',
      roomCode,
      netService,
      rejoinResponse: joinResult.rejoinResponse,
      gameMode: joinResult.gameMode,
      localPeerId: pre.assignedPeerId,
    };
  }

  const lobby = new g.StartRunLobby().$ctor_StartRunLobby$4(
    joinResult.gameMode ?? g.GameMode.Standard,
    netService,
    lobbyListener,
    4
  );
  lobby.InitializeFromMessage(joinResult.joinResponse);

  return { kind: 'lobby', role: 'client', roomCode, netService, lobby, localPeerId: pre.assignedPeerId };
}

/** Launch a multiplayer run from StartRunLobby.BeginRun callback (both Host and Client execute this).
 *  Host saves to current_run_mp.save (isolated from singleplayer current_run.save). */
export async function launchMultiplayerRunFromLobby(opts: {
  lobby: any;
  seed: string;
  acts: any[];
  modifiers: any[];
  attach?: (runState: any) => void;
}) {
  const { lobby, seed, acts, modifiers, attach } = opts;
  const allChars = Array.from(g.ModelDb.AllCharacters) as any[];
  const players = Array.from(lobby.Players as any[]).map((lp: any, idx: number) => {
    let ch = lp.character;
    if (g.RandomCharacter && ch instanceof g.RandomCharacter) {
      // Deterministic resolution per seed + slot so all peers resolve identical character
      const h = Math.abs(g.StringHelper.GetDeterministicHashCode(`${seed}:${lp.id}:${idx}`));
      ch = allChars[h % allChars.length];
    }
    const unlock = g.UnlockState.FromSerializable(lp.unlockState);
    return g.Player.CreateForNewRun$CharacterModel_UnlockState_UInt64(ch, unlock, lp.id);
  });

  // Unbind StartRunLobby handlers while keeping NetService alive for RunLobby
  lobby.CleanUp(false);

  const mutableActs = Array.from(acts).map((a: any) => a.ToMutable());
  const runState = g.RunState.CreateForNewRun(players, mutableActs, modifiers ?? [], lobby.Ascension ?? 0, seed);
  const rm = g.RunManager.Instance;
  const isHost = lobby.NetService?.Type === g.NetGameType.Host;
  rm.SetUpNewMultiPlayer(runState, lobby, isHost, lobby.DailyTime ?? null);
  await rm.FinalizeStartingRelics();
  rm.Launch();
  attach?.(runState);
  await rm.EnterAct(0, false);
  return runState;
}

/** Launch a saved multiplayer run from LoadRunLobby.BeginRun callback (both Host and Client execute this). */
export async function launchSavedMultiplayerRunFromLobby(opts: {
  lobby: any;
  attach?: (runState: any) => void;
}) {
  const { lobby, attach } = opts;
  const save = lobby.Run;
  const runState = g.RunState.FromSerializable(save);
  lobby.CleanUp(false);
  const rm = g.RunManager.Instance;
  rm.SetUpSavedMultiPlayer(runState, lobby);
  rm.ShouldSave = lobby.NetService?.Type === g.NetGameType.Host;
  rm.Launch();
  attach?.(runState);
  await rm.GenerateMap();
  const preFinished = save.PreFinishedRoom
    ? g.AbstractRoom.FromSerializable$SerializableRoom_IRunState(save.PreFinishedRoom, runState)
    : null;
  await rm.LoadIntoLatestMapCoord(preFinished);
  return runState;
}

/** Rejoin an in-progress multiplayer run from ClientRejoinResponseMessage (Client only). */
export async function rejoinMultiplayerRun(opts: {
  netService: any;
  rejoinResponse: any;
  attach?: (runState: any) => void;
}) {
  const { netService, rejoinResponse, attach } = opts;
  const save = rejoinResponse.serializableRun;
  const runState = g.RunState.FromSerializable(save);
  const inputSync = new g.PeerInputSynchronizer().$ctor_PeerInputSynchronizer(netService);
  const rm = g.RunManager.Instance;
  rm.SetUpSavedMultiPlayer(runState, {
    Run: save,
    NetService: netService,
    InputSynchronizer: inputSync,
  });
  rm.ShouldSave = false;
  rm.Launch();
  attach?.(runState);
  await rm.GenerateMap();
  const preFinished = save.PreFinishedRoom
    ? g.AbstractRoom.FromSerializable$SerializableRoom_IRunState(save.PreFinishedRoom, runState)
    : null;
  await rm.LoadIntoLatestMapCoord(preFinished);
  return runState;
}
