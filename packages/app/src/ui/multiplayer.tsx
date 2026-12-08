// Multiplayer submenu & live room lobby (WebSocket -> ENet transport over Cloudflare Durable Objects).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from 'preact/hooks';
import { G, list } from '../game';
import { playOneShot, stopMusic } from '../audio';
import { ui, invalidate } from '../store';
import { imageUrl } from '../assets';
import { startMultiplayerRun, startSavedMultiplayerRun, rejoinActiveMultiplayerRun } from '../flow';
import { BackButton, NGoldArrowButton } from './buttons';
import { charSelectBg } from '../render/scene';
import { transitionView } from './transition';
import { characters, popMenu } from './menu';
import { CharacterSelectButton } from './charselect';

const safe = <T,>(f: () => T, d: T) => { try { return f(); } catch { return d; } };
const isZh = () => safe(() => G.LocManager.Instance.Language === 'zhs', true);
const t = (zh: string, en: string) => (isZh() ? zh : en);

let pendingInviteRoomCode = '';
export function setPendingInviteRoomCode(code: string) {
  pendingInviteRoomCode = code.trim().toUpperCase();
}

function formatRelayError(err: any): string {
  const msg = String(err?.Message || err?.message || err || '');
  if (msg.includes('ROOM_NOT_FOUND')) return t('未找到该房间，或房主已离开', 'Room not found or host offline');
  if (msg.includes('ROOM_FULL') || msg.includes('LobbyFull')) return t('该房间人数已满', 'Room is full');
  if (msg.includes('ROOM_TAKEN')) return t('房间号冲突，请重试创建', 'Room code already taken, please retry');
  if (msg.includes('NotInSaveGame')) return t('你的账号不在该多人存档中', 'You are not in this saved multiplayer run');
  if (msg.includes('INVALID_MULTIPLAYER_SAVE')) return t('本地多人存档无效或已损坏', 'Local multiplayer save is missing or invalid');
  if (msg.includes('Version mismatch') || msg.includes('hash mismatch')) return t('双方网页版本不一致，请房主和队员都按 Ctrl+F5 强制刷新网页后重试', 'Version mismatch: both players please hard-refresh (Ctrl+F5) and retry');
  if (msg.includes('RunInProgress')) return t('该房间已经出发开始游戏了', 'This room has already started the run');
  if (msg.includes('Could not connect') || msg.includes('CONNECT_TIMEOUT')) return t('连接房主超时，请确认房主页面未关闭（建议双方按 Ctrl+F5 刷新到最新版后重新建房）', 'Timed out waiting for host response (both players please refresh to latest build and recreate room)');
  return t(`连接失败：${msg}`, `Connection failed: ${msg}`);
}

export function MultiplayerScreen() {
  const [phase, setPhase] = useState<'entry' | 'lobby' | 'loaded_lobby'>('entry');
  const [joinCode, setJoinCode] = useState(() => pendingInviteRoomCode || '');
  const [maxPlayers, setMaxPlayers] = useState(4);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [copied, setCopied] = useState<'' | 'code' | 'link'>('');
  const [, forceTick] = useState(0);

  const sessionRef = useRef<any>(null);
  const launchingRef = useRef(false);
  const bump = () => { forceTick((n) => n + 1); invalidate(); };

  const leaveLobby = (disconnect = true) => {
    const sess = sessionRef.current;
    sessionRef.current = null;
    if (sess && disconnect) {
      safe(() => sess.lobby?.CleanUp(true), undefined);
      safe(() => G.stopActiveNetService?.(true), undefined);
    }
    void charSelectBg(null);
  };

  useEffect(() => {
    if (pendingInviteRoomCode) {
      const code = pendingInviteRoomCode;
      pendingInviteRoomCode = '';
      setJoinCode(code);
    }
    return () => {
      if (!launchingRef.current) {
        leaveLobby(true);
      }
    };
  }, []);

  const buildListener = () => ({
    PlayerConnected: () => { playOneShot('event:/sfx/ui/clicks/ui_click'); bump(); },
    PlayerChanged: () => bump(),
    RemotePlayerDisconnected: () => {
      ui.toast = t('一名队友已离开房间', 'A player left the lobby');
      bump();
    },
    LocalPlayerDisconnected: () => {
      if (launchingRef.current) return;
      leaveLobby(true);
      setPhase('entry');
      setErrMsg(t('与房间的连接已断开', 'Disconnected from the room'));
      bump();
    },
    AscensionChanged: () => bump(),
    MaxAscensionChanged: () => bump(),
    SeedChanged: () => bump(),
    ModifiersChanged: () => bump(),
    BeginRun: async (seed: string, acts: any, modifiers: any) => {
      if (launchingRef.current) return;
      launchingRef.current = true;
      const sess = sessionRef.current;
      if (!sess) return;
      const lobby = sess.lobby;
      const localLp = lobby.LocalPlayer;
      const ch = localLp?.character ?? list(G.ModelDb.AllCharacters)[0];
      stopMusic();
      safe(() => playOneShot(ch.CharacterTransitionSfx), undefined);
      await transitionView.FadeOut(0.8, safe(() => ch.CharacterSelectTransitionPath, undefined));
      await startMultiplayerRun({
        lobby,
        seed,
        acts: list(acts),
        modifiers: list(modifiers),
      });
    },
  });

  const buildLoadListener = () => ({
    PlayerConnected: () => { playOneShot('event:/sfx/ui/clicks/ui_click'); bump(); },
    PlayerReadyChanged: () => bump(),
    RemotePlayerDisconnected: () => {
      ui.toast = t('一名队友已离开读档房间', 'A player left the loaded lobby');
      bump();
    },
    LocalPlayerDisconnected: () => {
      if (launchingRef.current) return;
      leaveLobby(true);
      setPhase('entry');
      setErrMsg(t('与房间的连接已断开', 'Disconnected from the room'));
      bump();
    },
    ShouldAllowRunToBegin: async () => true,
    BeginRun: async () => {
      if (launchingRef.current) return;
      launchingRef.current = true;
      const sess = sessionRef.current;
      if (!sess?.lobby) return;
      const lobby = sess.lobby;
      stopMusic();
      const firstChar = safe(() => G.ModelDb.GetById(G.CharacterModel, lobby.Run.Players[0].CharacterId), null);
      if (firstChar) {
        safe(() => playOneShot(firstChar.CharacterTransitionSfx), undefined);
        await transitionView.FadeOut(0.8, safe(() => firstChar.CharacterSelectTransitionPath, undefined));
      } else {
        await transitionView.FadeOut(0.5);
      }
      await startSavedMultiplayerRun({ lobby });
    },
  });

  const handleHost = async () => {
    if (busy) return;
    setBusy(true);
    setErrMsg('');
    try {
      const listener = buildListener();
      const sess = await G.createHostedLobby(listener, maxPlayers);
      sessionRef.current = sess;
      const lp = sess.lobby.LocalPlayer;
      if (lp?.character) {
        void charSelectBg(String(lp.character.Id.Entry).toLowerCase());
      }
      setPhase('lobby');
      bump();
    } catch (e) {
      setErrMsg(formatRelayError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleHostSaved = async () => {
    if (busy) return;
    setBusy(true);
    setErrMsg('');
    try {
      const listener = buildLoadListener();
      const sess = await G.createLoadedHostedLobby(listener);
      sessionRef.current = sess;
      setPhase('loaded_lobby');
      bump();
    } catch (e) {
      setErrMsg(formatRelayError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleAbandonSavedMp = () => {
    playOneShot('event:/sfx/ui/clicks/ui_click');
    safe(() => G.SaveManager.Instance.DeleteCurrentMultiplayerRun(), undefined);
    bump();
  };

  const handleJoin = async () => {
    const code = joinCode.trim().toUpperCase();
    if (busy || !code) {
      if (!code) setErrMsg(t('请输入 6 位房间码', 'Please enter a room code'));
      return;
    }
    setBusy(true);
    setErrMsg('');
    try {
      const listener = buildListener();
      const sess = await G.joinHostedLobby(code, listener);
      if (sess.kind === 'rejoin') {
        launchingRef.current = true;
        sessionRef.current = sess;
        stopMusic();
        await transitionView.FadeOut(0.5);
        await rejoinActiveMultiplayerRun({
          netService: sess.netService,
          rejoinResponse: sess.rejoinResponse,
        });
        return;
      }
      if (sess.kind === 'loaded_lobby') {
        // Rebind LoadRunLobby listener with load-lobby callbacks
        const loadListener = buildLoadListener();
        sess.lobby.LobbyListener = loadListener;
        sessionRef.current = sess;
        setPhase('loaded_lobby');
        bump();
        return;
      }
      sessionRef.current = sess;
      const lp = sess.lobby.LocalPlayer;
      if (lp?.character) {
        void charSelectBg(String(lp.character.Id.Entry).toLowerCase());
      }
      setPhase('lobby');
      bump();
    } catch (e) {
      setErrMsg(formatRelayError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleBack = () => {
    if (phase === 'lobby' || phase === 'loaded_lobby') {
      leaveLobby(true);
      setPhase('entry');
      setErrMsg('');
      bump();
      return;
    }
    popMenu();
  };

  if (phase === 'entry') {
    const hasMpSave = safe(() => G.SaveManager.Instance.HasMultiplayerRunSave, false);
    const mpSaveSummary = hasMpSave
      ? safe(() => {
          const r = G.SaveManager.Instance.LoadMultiplayerRunSave()?.SaveData;
          if (!r) return null;
          const cnt = list(r.Players ?? []).length;
          const act = (r.CurrentActIndex ?? 0) + 1;
          return { cnt, act, floor: r.ActFloor ?? 1 };
        }, null)
      : null;

    return (
      <div
        style={{
          position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: '#fff6e2', fontFamily: 'Kreon, serif',
        }}
      >
        <div
          style={{
            width: '920px', padding: '44px 52px', borderRadius: '28px',
            background: 'rgba(14, 17, 26, 0.86)', border: '2px solid rgba(239, 200, 81, 0.4)',
            boxShadow: '0 24px 80px rgba(0,0,0,0.65)', backdropFilter: 'blur(14px)',
          }}
        >
          <div style={{ textAlign: 'center', marginBottom: '32px' }}>
            <div style={{ fontSize: '42px', fontWeight: 700, color: '#efc851', letterSpacing: '2px' }}>
              {t('多人联机大厅', 'Multiplayer Co-op')}
            </div>
            <div style={{ fontSize: '20px', color: 'rgba(255,246,226,0.72)', marginTop: '8px' }}>
              {t('与好友组队共闯尖塔（2–4 人实时联机，不影响你的本地单人存档）', 'Climb the Spire together in 2–4 player co-op (your local singleplayer save stays untouched)')}
            </div>
          </div>

          {errMsg && (
            <div
              style={{
                marginBottom: '24px', padding: '12px 18px', borderRadius: '14px',
                background: 'rgba(225, 68, 85, 0.18)', border: '1px solid rgba(225, 68, 85, 0.5)',
                color: '#ff9aa5', fontSize: '20px', textAlign: 'center',
              }}
            >
              {errMsg}
            </div>
          )}

          {hasMpSave && (
            <div
              style={{
                marginBottom: '24px', padding: '18px 24px', borderRadius: '18px',
                background: 'linear-gradient(90deg, rgba(66, 198, 128, 0.18) 0%, rgba(36, 124, 98, 0.14) 100%)',
                border: '1px solid rgba(93, 224, 152, 0.45)',
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px',
              }}
            >
              <div>
                <div style={{ fontSize: '22px', fontWeight: 700, color: '#6ff0a8' }}>
                  {t('发现未完成的多人联机存档', 'Saved Multiplayer Run Found')}
                </div>
                <div style={{ fontSize: '16px', color: 'rgba(255,246,226,0.78)', marginTop: '4px' }}>
                  {mpSaveSummary
                    ? t(`第 ${mpSaveSummary.act} 幕 · 第 ${mpSaveSummary.floor} 层 · ${mpSaveSummary.cnt} 名玩家 — 房主可重建房间等待原队友重连继续`, `Act ${mpSaveSummary.act} · Floor ${mpSaveSummary.floor} · ${mpSaveSummary.cnt} Players`)
                    : t('房主可重建房间并分享新房间码，等待队友加入后继续冒险', 'Host can reopen the saved run and wait for teammates to rejoin')}
                </div>
              </div>
              <div style={{ display: 'flex', gap: '10px', flexShrink: 0 }}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleHostSaved}
                  style={{
                    padding: '12px 22px', borderRadius: '12px', fontSize: '20px', fontWeight: 700, cursor: busy ? 'wait' : 'pointer',
                    background: 'linear-gradient(180deg, #5be398 0%, #2ca364 100%)', border: 'none', color: '#062013',
                  }}
                >
                  {busy ? t('加载中...', 'Loading...') : t('继续上次联机', 'Continue Saved Run')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAbandonSavedMp}
                  style={{
                    padding: '12px 16px', borderRadius: '12px', fontSize: '17px', fontWeight: 700, cursor: 'pointer',
                    background: 'rgba(225, 68, 85, 0.18)', border: '1px solid rgba(225, 68, 85, 0.45)', color: '#ff9aa5',
                  }}
                >
                  {t('清除存档', 'Delete')}
                </button>
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '28px' }}>
            {/* Host Card */}
            <div
              style={{
                padding: '28px', borderRadius: '22px', background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(239, 200, 81, 0.25)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ fontSize: '28px', fontWeight: 700, color: '#efc851', marginBottom: '10px' }}>
                  {t('创建房间', 'Host Room')}
                </div>
                <div style={{ fontSize: '18px', color: 'rgba(255,246,226,0.7)', lineHeight: 1.5, marginBottom: '22px' }}>
                  {t('作为房主建立联机房间，生成 6 位房间码或邀请链接发给好友。', 'Create a new room and share the 6-digit room code or invite link with friends.')}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '24px', fontSize: '20px' }}>
                  <span>{t('最大人数', 'Max Players')}</span>
                  <div style={{ display: 'flex', gap: '10px' }}>
                    {[2, 3, 4].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => { playOneShot('event:/sfx/ui/clicks/ui_click'); setMaxPlayers(n); }}
                        style={{
                          width: '48px', height: '42px', borderRadius: '10px', fontSize: '20px', fontWeight: 700, cursor: 'pointer',
                          border: maxPlayers === n ? '2px solid #efc851' : '1px solid rgba(255,255,255,0.2)',
                          background: maxPlayers === n ? 'rgba(239, 200, 81, 0.25)' : 'rgba(0,0,0,0.35)',
                          color: maxPlayers === n ? '#efc851' : '#fff6e2',
                        }}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={handleHost}
                style={{
                  width: '100%', height: '56px', borderRadius: '14px', fontSize: '24px', fontWeight: 700, cursor: busy ? 'wait' : 'pointer',
                  background: 'linear-gradient(180deg, #efc851 0%, #c79824 100%)', border: 'none', color: '#1a1408',
                  boxShadow: '0 6px 20px rgba(239, 200, 81, 0.3)', opacity: busy ? 0.6 : 1,
                }}
              >
                {busy ? t('正在创建...', 'Creating...') : t('立即创建房间', 'Create Room')}
              </button>
            </div>

            {/* Join Card */}
            <div
              style={{
                padding: '28px', borderRadius: '22px', background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(114, 198, 255, 0.28)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
              }}
            >
              <div>
                <div style={{ fontSize: '28px', fontWeight: 700, color: '#72c6ff', marginBottom: '10px' }}>
                  {t('加入房间', 'Join Room')}
                </div>
                <div style={{ fontSize: '18px', color: 'rgba(255,246,226,0.7)', lineHeight: 1.5, marginBottom: '22px' }}>
                  {t('输入房主分享的 6 位房间码即可连入队伍共同选人出发。', 'Enter the 6-character room code from the host to join the party.')}
                </div>
                <input
                  type="text"
                  maxLength={12}
                  value={joinCode}
                  onInput={(e) => setJoinCode((e.currentTarget as HTMLInputElement).value.toUpperCase())}
                  onKeyDown={(e) => { if (e.key === 'Enter') void handleJoin(); }}
                  placeholder={t('输入房间码 (如 A7K9M2)', 'ENTER CODE')}
                  style={{
                    width: '100%', height: '54px', borderRadius: '12px', padding: '0 16px', boxSizing: 'border-box',
                    background: 'rgba(0,0,0,0.45)', border: '2px solid rgba(114, 198, 255, 0.45)',
                    color: '#fff6e2', fontSize: '26px', fontWeight: 700, letterSpacing: '4px', textAlign: 'center', outline: 'none',
                    marginBottom: '24px',
                  }}
                />
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={handleJoin}
                style={{
                  width: '100%', height: '56px', borderRadius: '14px', fontSize: '24px', fontWeight: 700, cursor: busy ? 'wait' : 'pointer',
                  background: 'linear-gradient(180deg, #5cb8ff 0%, #2b7ec7 100%)', border: 'none', color: '#071524',
                  boxShadow: '0 6px 20px rgba(92, 184, 255, 0.3)', opacity: busy ? 0.6 : 1,
                }}
              >
                {busy ? t('正在加入...', 'Joining...') : t('加入房间', 'Join Room')}
              </button>
            </div>
          </div>
        </div>
        <BackButton enabled={!busy} onClick={handleBack} />
      </div>
    );
  }

  if (phase === 'loaded_lobby') {
    const sess = sessionRef.current;
    const lobby = sess?.lobby;
    const savedPlayers = list(lobby?.Run?.Players ?? []);
    const connectedSet = new Set(list(lobby?.ConnectedPlayerIds ?? []).map((id: any) => Number(id)));
    const localId = Number(sess?.localPeerId ?? 1);
    const localReady = Boolean(safe(() => lobby?.IsPlayerReady(localId), false));
    const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${sess?.roomCode}`;
    const copyText = (text: string, kind: 'code' | 'link') => {
      navigator.clipboard?.writeText(text).then(() => {
        setCopied(kind);
        setTimeout(() => setCopied(''), 2000);
      }).catch(() => {});
    };

    return (
      <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff6e2', fontFamily: 'Kreon, serif' }}>
        <div
          style={{
            width: '780px', padding: '38px 46px', borderRadius: '26px',
            background: 'rgba(14, 17, 26, 0.9)', border: '2px solid rgba(91, 227, 152, 0.45)',
            boxShadow: '0 24px 80px rgba(0,0,0,0.7)', backdropFilter: 'blur(14px)',
          }}
        >
          <div style={{ textAlign: 'center', marginBottom: '22px' }}>
            <div style={{ fontSize: '36px', fontWeight: 700, color: '#6ff0a8' }}>
              {t('继续多人联机存档', 'Resume Saved Co-op Run')}
            </div>
            <div style={{ fontSize: '18px', color: 'rgba(255,246,226,0.72)', marginTop: '6px' }}>
              {t(`第 ${(lobby?.Run?.CurrentActIndex ?? 0) + 1} 幕 · 第 ${lobby?.Run?.ActFloor ?? 1} 层 — 等待所有原队友重新连入并点击准备`, `Act ${(lobby?.Run?.CurrentActIndex ?? 0) + 1} · Floor ${lobby?.Run?.ActFloor ?? 1}`)}
            </div>
          </div>

          <div
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '16px',
              padding: '14px 22px', borderRadius: '16px', marginBottom: '24px',
              background: 'rgba(0,0,0,0.4)', border: '1px solid rgba(239, 200, 81, 0.35)',
            }}
          >
            <span style={{ fontSize: '20px', color: 'rgba(255,246,226,0.75)' }}>{t('房间码', 'Room Code')}:</span>
            <span style={{ fontSize: '34px', fontWeight: 700, color: '#efc851', letterSpacing: '5px', fontFamily: 'monospace' }}>{sess?.roomCode}</span>
            <button
              type="button"
              onClick={() => copyText(sess?.roomCode || '', 'code')}
              style={{
                padding: '8px 14px', borderRadius: '10px', fontSize: '16px', fontWeight: 700, cursor: 'pointer',
                background: 'rgba(239, 200, 81, 0.2)', border: '1px solid rgba(239, 200, 81, 0.5)', color: '#efc851',
              }}
            >
              {copied === 'code' ? t('已复制', 'Copied') : t('复制房间码', 'Copy Code')}
            </button>
            <button
              type="button"
              onClick={() => copyText(inviteUrl, 'link')}
              style={{
                padding: '8px 14px', borderRadius: '10px', fontSize: '16px', fontWeight: 700, cursor: 'pointer',
                background: 'rgba(114, 198, 255, 0.18)', border: '1px solid rgba(114, 198, 255, 0.45)', color: '#72c6ff',
              }}
            >
              {copied === 'link' ? t('已复制', 'Copied') : t('复制邀请链接', 'Copy Link')}
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '26px' }}>
            {savedPlayers.map((p: any, idx: number) => {
              const pid = Number(p.NetId);
              const ch = safe(() => G.ModelDb.GetById(G.CharacterModel, p.CharacterId), null);
              const chName = safe(() => ch?.Title?.GetFormattedText(), '') || String(p.CharacterId?.Entry || 'Player');
              const connected = connectedSet.has(pid);
              const ready = Boolean(safe(() => lobby?.IsPlayerReady(pid), false));
              return (
                <div
                  key={pid}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '14px 20px', borderRadius: '14px',
                    background: connected ? 'rgba(91, 227, 152, 0.12)' : 'rgba(255,255,255,0.04)',
                    border: `1px solid ${connected ? 'rgba(91, 227, 152, 0.45)' : 'rgba(255,255,255,0.12)'}`,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                    <span style={{ fontSize: '20px', fontWeight: 700, color: '#efc851' }}>
                      {pid === 1 ? t('房主', 'Host') : t(`玩家 ${idx + 1}`, `Player ${idx + 1}`)}
                    </span>
                    <span style={{ fontSize: '20px' }}>{chName}</span>
                    <span style={{ fontSize: '16px', color: 'rgba(255,246,226,0.65)' }}>
                      HP {p.CurrentHp}/{p.MaxHp}
                    </span>
                  </div>
                  <div style={{ fontSize: '18px', fontWeight: 700, color: ready ? '#6ff0a8' : connected ? '#efc851' : 'rgba(255,246,226,0.45)' }}>
                    {ready ? t('已就绪 ✓', 'Ready ✓') : connected ? t('已连入，等待准备', 'Connected') : t('等待重连加入...', 'Waiting...')}
                  </div>
                </div>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              playOneShot('event:/sfx/ui/clicks/ui_click');
              lobby?.SetReady(!localReady);
              bump();
            }}
            style={{
              width: '100%', height: '58px', borderRadius: '14px', fontSize: '24px', fontWeight: 700, cursor: 'pointer',
              background: localReady
                ? 'rgba(255,255,255,0.12)'
                : 'linear-gradient(180deg, #5be398 0%, #2ca364 100%)',
              border: localReady ? '1px solid rgba(255,255,255,0.3)' : 'none',
              color: localReady ? '#fff6e2' : '#062013',
            }}
          >
            {localReady ? t('取消准备', 'Cancel Ready') : t('准备继续冒险', 'Ready to Continue')}
          </button>
        </div>
        <BackButton enabled={!busy} onClick={handleBack} />
      </div>
    );
  }

  // ------------------------------------------------------------------ Active Lobby Phase
  const sess = sessionRef.current;
  const lobby = sess?.lobby;
  const players = list(lobby?.Players ?? []);
  const localLp = lobby?.LocalPlayer;
  const isHost = sess?.role === 'host';
  const asc = lobby?.Ascension ?? 0;
  const maxAsc = lobby?.MaxAscension ?? 0;
  const chars = characters();
  const isReady = Boolean(localLp?.isReady);

  const selectChar = (c: any, locked: boolean) => {
    if (locked || !lobby) return;
    playOneShot(c.CharacterSelectSfx);
    void charSelectBg(String(c.Id.Entry).toLowerCase());
    if (isReady) lobby.SetReady(false);
    lobby.SetLocalCharacter(c);
    bump();
  };

  const toggleReady = () => {
    if (!lobby) return;
    playOneShot('event:/sfx/ui/clicks/ui_click');
    lobby.SetReady(!isReady);
    bump();
  };

  const copyText = (text: string, kind: 'code' | 'link') => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(kind);
      setTimeout(() => setCopied(''), 2000);
    }).catch(() => {});
  };

  const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${sess?.roomCode}`;

  return (
    <div style={{ position: 'absolute', inset: 0, color: '#fff6e2', fontFamily: 'Kreon, serif' }}>
      {/* Top Room Code Banner */}
      <div
        style={{
          position: 'absolute', left: '50%', top: '38px', transform: 'translateX(-50%)',
          display: 'flex', alignItems: 'center', gap: '20px', padding: '14px 28px', borderRadius: '20px',
          background: 'rgba(12, 15, 24, 0.85)', border: '2px solid rgba(239, 200, 81, 0.45)',
          boxShadow: '0 12px 40px rgba(0,0,0,0.55)', backdropFilter: 'blur(12px)',
        }}
      >
        <div style={{ fontSize: '22px', color: 'rgba(255,246,226,0.75)' }}>
          {t('房间码', 'Room Code')}:
        </div>
        <div style={{ fontSize: '36px', fontWeight: 700, color: '#efc851', letterSpacing: '5px', fontFamily: 'monospace' }}>
          {sess?.roomCode}
        </div>
        <button
          type="button"
          onClick={() => copyText(sess?.roomCode || '', 'code')}
          style={{
            padding: '8px 16px', borderRadius: '10px', fontSize: '18px', fontWeight: 700, cursor: 'pointer',
            background: 'rgba(239, 200, 81, 0.2)', border: '1px solid rgba(239, 200, 81, 0.5)', color: '#efc851',
          }}
        >
          {copied === 'code' ? t('已复制 ✓', 'Copied ✓') : t('复制房间码', 'Copy Code')}
        </button>
        <button
          type="button"
          onClick={() => copyText(inviteUrl, 'link')}
          style={{
            padding: '8px 16px', borderRadius: '10px', fontSize: '18px', fontWeight: 700, cursor: 'pointer',
            background: 'rgba(114, 198, 255, 0.2)', border: '1px solid rgba(114, 198, 255, 0.5)', color: '#72c6ff',
          }}
        >
          {copied === 'link' ? t('链接已复制 ✓', 'Link Copied ✓') : t('复制邀请链接', 'Invite Link')}
        </button>
      </div>

      {/* Party Slots Grid */}
      <div
        style={{
          position: 'absolute', left: '50%', top: '165px', transform: 'translateX(-50%)',
          display: 'flex', gap: '24px', justifyContent: 'center',
        }}
      >
        {Array.from({ length: lobby?.MaxPlayers ?? 4 }).map((_, slotIdx) => {
          const p = players.find((x: any) => x.slotId === slotIdx) ?? players[slotIdx];
          const isMe = p && localLp && p.id === localLp.id;
          const chEntry = p ? String(safe(() => p.character.Id.Entry, 'IRONCLAD')).toLowerCase() : '';
          const chTitle = p ? safe(() => p.character.Title.GetFormattedText(), chEntry) : '';
          return (
            <div
              key={slotIdx}
              style={{
                width: '260px', height: '320px', borderRadius: '22px', padding: '22px', boxSizing: 'border-box',
                background: p ? 'rgba(16, 20, 32, 0.84)' : 'rgba(16, 20, 32, 0.45)',
                border: p?.isReady
                  ? '2px solid #4ade80'
                  : isMe
                    ? '2px solid #efc851'
                    : '1px dashed rgba(255,255,255,0.22)',
                boxShadow: '0 14px 36px rgba(0,0,0,0.45)', backdropFilter: 'blur(10px)',
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'space-between',
              }}
            >
              <div style={{ fontSize: '19px', fontWeight: 700, color: isMe ? '#efc851' : 'rgba(255,246,226,0.75)' }}>
                {p
                  ? `P${slotIdx + 1} · ${p.id === 1 ? t('房主', 'Host') : t('队员', 'Guest')}${isMe ? t(' (你)', ' (You)') : ''}`
                  : `${t('空槽位', 'Empty Slot')} #${slotIdx + 1}`}
              </div>

              {p ? (
                <>
                  <img
                    src={imageUrl(`images/packed/character_select/char_select_${chEntry}.png`) ?? imageUrl(`images/ui/top_panel/character_icon_${chEntry}.png`) ?? ''}
                    style={{ width: '100px', height: '148px', objectFit: 'contain', borderRadius: '14px', filter: 'drop-shadow(0 6px 14px rgba(0,0,0,0.6))' }}
                  />
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: '26px', fontWeight: 700, color: '#fff6e2' }}>{chTitle}</div>
                    <div
                      style={{
                        marginTop: '8px', padding: '4px 14px', borderRadius: '999px', fontSize: '18px', fontWeight: 700,
                        background: p.isReady ? 'rgba(74, 222, 128, 0.2)' : 'rgba(255,255,255,0.08)',
                        color: p.isReady ? '#4ade80' : 'rgba(255,246,226,0.65)',
                      }}
                    >
                      {p.isReady ? t('已准备 ✓', 'Ready ✓') : t('选择角色中...', 'Selecting...')}
                    </div>
                  </div>
                </>
              ) : (
                <div style={{ fontSize: '20px', color: 'rgba(255,246,226,0.35)', margin: 'auto 0', textAlign: 'center' }}>
                  {t('等待好友加入...', 'Waiting for player...')}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Ascension Selector */}
      {maxAsc > 0 && (
        <div
          style={{
            position: 'absolute', left: '50%', top: '520px', transform: 'translateX(-50%)',
            display: 'flex', alignItems: 'center', gap: '18px', padding: '10px 24px', borderRadius: '16px',
            background: 'rgba(14, 17, 26, 0.82)', border: '1px solid rgba(239, 200, 81, 0.35)',
          }}
        >
          {isHost && <NGoldArrowButton left style={{ opacity: asc > 0 ? 1 : 0.35 }} onClick={() => { if (asc > 0) { lobby.SyncAscensionChange(asc - 1); bump(); } }} />}
          <div style={{ fontSize: '24px', fontWeight: 700, color: '#efc851', minWidth: '180px', textAlign: 'center' }}>
            {t(`进阶等级 ${asc}`, `Ascension ${asc}`)}
          </div>
          {isHost && <NGoldArrowButton style={{ opacity: asc < maxAsc ? 1 : 0.35 }} onClick={() => { if (asc < maxAsc) { lobby.SyncAscensionChange(asc + 1); bump(); } }} />}
        </div>
      )}

      {/* Character Picker Row (native NCharacterSelectButton portraits) */}
      <div
        style={{
          position: 'absolute', left: '50%', top: '600px', transform: 'translateX(-50%)',
          display: 'flex', gap: '16px', alignItems: 'center',
        }}
      >
        {chars.map(({ c, locked }) => {
          const id = String(c.Id.Entry).toLowerCase();
          const selected = safe(() => localLp?.character?.Id?.Equals(c.Id), false);
          return (
            <CharacterSelectButton
              key={id}
              c={c}
              locked={locked}
              selected={selected}
              enabled={!busy}
              onSelect={() => selectChar(c, locked)}
            />
          );
        })}
      </div>

      {/* Ready Status Hint & Ready Button */}
      <div
        style={{
          position: 'absolute', left: '50%', top: '795px', transform: 'translateX(-50%)',
          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '14px',
        }}
      >
        <div style={{ fontSize: '20px', color: 'rgba(255,246,226,0.8)', textShadow: '0 2px 6px #000' }}>
          {players.length < 2
            ? t('至少需要 2 名玩家在房间内，全员点击准备后自动出发', 'Need at least 2 players; run starts automatically once everyone is Ready')
            : t(`当前已准备 ${players.filter((p: any) => p.isReady).length} / ${players.length} 人（全员准备后自动出发）`, `Ready: ${players.filter((p: any) => p.isReady).length} / ${players.length} (starts when all ready)`)}
        </div>
        <button
          type="button"
          onClick={toggleReady}
          style={{
            minWidth: '280px', height: '64px', padding: '0 36px', borderRadius: '18px', fontSize: '28px', fontWeight: 700, cursor: 'pointer',
            border: isReady ? '2px solid #4ade80' : 'none',
            background: isReady
              ? 'rgba(34, 197, 94, 0.25)'
              : 'linear-gradient(180deg, #efc851 0%, #c79824 100%)',
            color: isReady ? '#4ade80' : '#1a1408',
            boxShadow: '0 10px 30px rgba(0,0,0,0.45)',
          }}
        >
          {isReady ? t('已准备（点击取消）', 'Ready ✓ (Cancel)') : t('准备出发', 'Ready Up')}
        </button>
      </div>

      <BackButton enabled onClick={handleBack} />
    </div>
  );
}
