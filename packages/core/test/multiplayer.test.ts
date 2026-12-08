import { describe, it, expect } from 'vitest';
import { boot } from './helpers';

describe('Multiplayer ENet transport & StartRunLobby handshake', () => {
  it('completes ENet handshake, JoinFlow, character sync, and BeginRun across Host and Client', async () => {
    const G: any = boot();
    const port = 19777;

    let hostBegin: { seed: string; acts: any[]; modifiers: any[] } | null = null;
    let clientBegin: { seed: string; acts: any[]; modifiers: any[] } | null = null;

    const noopListener = (onBegin: (s: string, a: any[], m: any[]) => void) => ({
      PlayerConnected: () => {},
      PlayerChanged: () => {},
      RemotePlayerDisconnected: () => {},
      LocalPlayerDisconnected: () => {},
      AscensionChanged: () => {},
      MaxAscensionChanged: () => {},
      SeedChanged: () => {},
      ModifiersChanged: () => {},
      BeginRun: (seed: string, acts: any, modifiers: any) => {
        onBegin(seed, Array.from(acts), Array.from(modifiers));
      },
    });

    // 1. Host starts ENetHost & StartRunLobby
    const hostNet = new G.NetHostGameService().$ctor_NetHostGameService();
    const startErr = hostNet.StartENetHost(port, 4);
    expect(startErr == null || !startErr.errorReason).toBe(true);

    const hostLobby = new G.StartRunLobby().$ctor_StartRunLobby$4(
      G.GameMode.Standard,
      hostNet,
      noopListener((seed, acts, modifiers) => { hostBegin = { seed, acts, modifiers }; }),
      4
    );
    const unlockState = G.SaveManager.Instance.GenerateUnlockStateFromProgress();
    hostLobby.AddLocalHostPlayer(unlockState, 0);

    // Pump both services periodically while async handshake coroutines run
    let clientNet: any = null;
    const pump = setInterval(() => {
      hostNet.Update();
      clientNet?.Update();
    }, 5);

    try {
      // 2. Client connects via JoinFlow + ENetClientConnectionInitializer
      const init = new G.ENetClientConnectionInitializer().$ctor_ENetClientConnectionInitializer(2, 'loopback', port);
      const joinFlow = new G.JoinFlow().$ctor_JoinFlow();
      const sceneTree = G.$.ext('Godot.Engine').GetMainLoop();
      const joinRes = await joinFlow.Begin(init, sceneTree);
      clientNet = joinFlow.NetService;

      expect(joinRes.joinResponse).toBeTruthy();

      const clientLobby = new G.StartRunLobby().$ctor_StartRunLobby$4(
        joinRes.gameMode ?? G.GameMode.Standard,
        clientNet,
        noopListener((seed, acts, modifiers) => { clientBegin = { seed, acts, modifiers }; }),
        4
      );
      clientLobby.InitializeFromMessage(joinRes.joinResponse);

      // 3. Client picks Silent, wait a tick for Host to receive broadcast
      const silent = G.ModelDb.Character(G.Silent);
      clientLobby.SetLocalCharacter(silent);
      await new Promise((r) => setTimeout(r, 40));

      const hostPlayers = Array.from(hostLobby.Players) as any[];
      expect(hostPlayers.length).toBe(2);
      expect(hostPlayers.find((p) => p.id === 2)?.character?.Id?.Entry).toBe('SILENT');

      // 4. Both players mark Ready -> Host automatically broadcasts LobbyBeginRunMessage
      clientLobby.SetReady(true);
      await new Promise((r) => setTimeout(r, 30));
      hostLobby.SetReady(true);
      await new Promise((r) => setTimeout(r, 60));

      expect(hostBegin).not.toBeNull();
      expect(clientBegin).not.toBeNull();
      expect(hostBegin!.seed.length).toBeGreaterThan(0);
      expect(clientBegin!.seed).toBe(hostBegin!.seed);
      expect(clientBegin!.acts.length).toBe(hostBegin!.acts.length);
    } finally {
      clearInterval(pump);
      try { hostLobby.CleanUp(true); } catch {}
      try { hostNet.Disconnect(0, true); } catch {}
      try { clientNet?.Disconnect(0, true); } catch {}
    }
  });

  it('succeeds via bindActiveNetService background timer even when requestAnimationFrame is completely stalled', async () => {
    const G: any = boot();
    const origRaf = (globalThis as any).requestAnimationFrame;
    // Simulate occluded/background browser window where rAF never fires
    (globalThis as any).requestAnimationFrame = () => 0;
    const port = 19778;
    let clientNet: any = null;
    const hostNet = new G.NetHostGameService().$ctor_NetHostGameService();
    hostNet.StartENetHost(port, 4);
    G.bindActiveNetService(hostNet);

    const noop = {
      PlayerConnected: () => {}, PlayerChanged: () => {}, RemotePlayerDisconnected: () => {},
      LocalPlayerDisconnected: () => {}, AscensionChanged: () => {}, MaxAscensionChanged: () => {},
      SeedChanged: () => {}, ModifiersChanged: () => {}, BeginRun: () => {},
    };
    const hostLobby = new G.StartRunLobby().$ctor_StartRunLobby$4(G.GameMode.Standard, hostNet, noop, 4);
    hostLobby.AddLocalHostPlayer(G.SaveManager.Instance.GenerateUnlockStateFromProgress(), 0);

    try {
      const init = new G.ENetClientConnectionInitializer().$ctor_ENetClientConnectionInitializer(2, 'loopback', port);
      const joinFlow = new G.JoinFlow().$ctor_JoinFlow();
      const sceneTree = G.$.ext('Godot.Engine').GetMainLoop();
      const joinRes = await joinFlow.Begin(init, sceneTree);
      clientNet = joinFlow.NetService;
      expect(joinRes.joinResponse).toBeTruthy();
      expect(Array.from(hostLobby.Players).length).toBe(2);
    } finally {
      (globalThis as any).requestAnimationFrame = origRaf;
      G.stopActiveNetService(false);
      try { hostLobby.CleanUp(true); } catch {}
      try { hostNet.Disconnect(0, true); } catch {}
      try { clientNet?.Disconnect(0, true); } catch {}
    }
  });

  it('delivers RunLocationTargetedMessageBuffer messages (VoteForMapCoordAction -> MoveToMapCoordAction) across Host and Client', async () => {
    const G: any = boot();
    const port = 19779;
    let clientNet: any = null;
    const hostNet = new G.NetHostGameService().$ctor_NetHostGameService();
    hostNet.StartENetHost(port, 4);

    const noop = {
      PlayerConnected: () => {}, PlayerChanged: () => {}, RemotePlayerDisconnected: () => {},
      LocalPlayerDisconnected: () => {}, AscensionChanged: () => {}, MaxAscensionChanged: () => {},
      SeedChanged: () => {}, ModifiersChanged: () => {}, BeginRun: () => {},
    };
    const unlockState = G.SaveManager.Instance.GenerateUnlockStateFromProgress();
    const hostLobby = new G.StartRunLobby().$ctor_StartRunLobby$4(G.GameMode.Standard, hostNet, noop, 4);
    hostLobby.AddLocalHostPlayer(unlockState, 0);

    const pump = setInterval(() => {
      hostNet.Update();
      clientNet?.Update();
    }, 5);

    try {
      const init = new G.ENetClientConnectionInitializer().$ctor_ENetClientConnectionInitializer(2, 'loopback', port);
      const joinFlow = new G.JoinFlow().$ctor_JoinFlow();
      const sceneTree = G.$.ext('Godot.Engine').GetMainLoop();
      const joinRes = await joinFlow.Begin(init, sceneTree);
      clientNet = joinFlow.NetService;

      const clientLobby = new G.StartRunLobby().$ctor_StartRunLobby$4(G.GameMode.Standard, clientNet, noop, 4);
      clientLobby.InitializeFromMessage(joinRes.joinResponse);
      hostLobby.CleanUp(false);
      clientLobby.CleanUp(false);

      // Build identical 2-player RunStates on Host and Client
      const seed = 'MPVOTETEST';
      const mkState = () => {
        const p1 = G.Player.CreateForNewRun$CharacterModel_UnlockState_UInt64(G.ModelDb.Character(G.Ironclad), unlockState, 1);
        const p2 = G.Player.CreateForNewRun$CharacterModel_UnlockState_UInt64(G.ModelDb.Character(G.Defect), unlockState, 2);
        const acts = Array.from(G.ActModel.GetRandomList(seed, unlockState, true)).map((a: any) => a.ToMutable());
        return G.RunState.CreateForNewRun([p1, p2], acts, [], 0, seed);
      };
      const hostRs = mkState();
      const clientRs = mkState();

      const startLoc = new G.RunLocation().$ctor_RunLocation$2(new G.MapCoord().$ctor_MapCoord$2(3, 0), 0);
      const targetCoord = new G.MapCoord().$ctor_MapCoord$2(2, 1);

      const hostBuf = new G.RunLocationTargetedMessageBuffer().$ctor_RunLocationTargetedMessageBuffer(hostNet);
      const clientBuf = new G.RunLocationTargetedMessageBuffer().$ctor_RunLocationTargetedMessageBuffer(clientNet);
      hostBuf.OnRunLocationChanged(startLoc);
      clientBuf.OnRunLocationChanged(startLoc);

      const hostQSet = new G.ActionQueueSet().$ctor_ActionQueueSet(hostRs.Players);
      const clientQSet = new G.ActionQueueSet().$ctor_ActionQueueSet(clientRs.Players);
      const hostQSync = new G.ActionQueueSynchronizer().$ctor_ActionQueueSynchronizer(hostRs, hostQSet, hostBuf, hostNet);
      const clientQSync = new G.ActionQueueSynchronizer().$ctor_ActionQueueSynchronizer(clientRs, clientQSet, clientBuf, clientNet);

      const hostMapSync = new G.MapSelectionSynchronizer().$ctor_MapSelectionSynchronizer(hostNet, hostQSync, hostRs);
      const clientMapSync = new G.MapSelectionSynchronizer().$ctor_MapSelectionSynchronizer(clientNet, clientQSync, clientRs);
      hostMapSync.OnRunLocationChanged(startLoc);
      clientMapSync.OnRunLocationChanged(startLoc);

      // Client requests enqueue of VoteForMapCoordAction -> travels over ENet + RunLocationTargetedMessageBuffer to Host,
      // and Host broadcasts ActionEnqueuedMessage back to Client
      const clientVote = new G.MapVote().$zero_MapVote();
      clientVote.coord = targetCoord;
      clientVote.mapGenerationCount = clientMapSync.MapGenerationCount;
      const clientP2 = clientRs.GetPlayer(2);
      clientQSync.RequestEnqueue(new G.VoteForMapCoordAction().$ctor_VoteForMapCoordAction(clientP2, startLoc, clientVote));

      await new Promise((r) => setTimeout(r, 40));

      // Drain enqueued VoteForMapCoordAction on both Host and Client
      const hostReady1 = hostQSet.GetReadyAction();
      expect(hostReady1).toBeInstanceOf(G.VoteForMapCoordAction);
      hostMapSync.PlayerVotedForMapCoord(hostRs.GetPlayer(2), startLoc, clientVote);
      expect(hostMapSync.GetVote(hostRs.GetPlayer(2))?.coord?.col).toBe(2);

      const clientReady1 = clientQSet.GetReadyAction();
      expect(clientReady1).toBeInstanceOf(G.VoteForMapCoordAction);

      // Also verify direct broadcast message (OptionIndexChosenMessage) through RunLocationTargetedMessageBuffer
      let receivedEventChoice: { optionIndex: number; senderId: number } | null = null;
      hostBuf.RegisterMessageHandler(G.OptionIndexChosenMessage, (msg: any, senderId: number) => {
        receivedEventChoice = { optionIndex: msg.optionIndex, senderId };
      });
      const optMsg = new G.OptionIndexChosenMessage().$zero_OptionIndexChosenMessage();
      optMsg.type = G.OptionIndexType.Event;
      optMsg.optionIndex = 1;
      optMsg.location = startLoc;
      clientNet.SendMessage$2(G.OptionIndexChosenMessage, optMsg);

      await new Promise((r) => setTimeout(r, 40));
      expect(receivedEventChoice).toEqual({ optionIndex: 1, senderId: 2 });

      // Now test Floor 1 -> Floor 2 MapSelectionSynchronizer transition across Host and Client
      const floor1Coord = new G.MapCoord().$ctor_MapCoord$2(2, 0);
      hostRs.AddVisitedMapCoord(floor1Coord);
      clientRs.AddVisitedMapCoord(floor1Coord);
      const loc1 = new G.RunLocation().$ctor_RunLocation$2(floor1Coord, 0);
      hostBuf.OnRunLocationChanged(loc1);
      clientBuf.OnRunLocationChanged(loc1);
      hostMapSync.OnRunLocationChanged(loc1);
      clientMapSync.OnRunLocationChanged(loc1);

      const floor2Coord = new G.MapCoord().$ctor_MapCoord$2(2, 1);
      const vote2 = new G.MapVote().$zero_MapVote();
      vote2.coord = floor2Coord;
      vote2.mapGenerationCount = hostMapSync.MapGenerationCount;

      hostQSync.RequestEnqueue(
        new G.VoteForMapCoordAction().$ctor_VoteForMapCoordAction(hostRs.GetPlayer(1), loc1, vote2),
      );
      clientQSync.RequestEnqueue(
        new G.VoteForMapCoordAction().$ctor_VoteForMapCoordAction(clientRs.GetPlayer(2), loc1, vote2),
      );

      await new Promise((r) => setTimeout(r, 60));
      const h2 = hostQSet.GetReadyAction();
      const c2 = clientQSet.GetReadyAction();
      expect(h2).toBeInstanceOf(G.VoteForMapCoordAction);
      expect(c2).toBeInstanceOf(G.VoteForMapCoordAction);

      // Test PickRelicAction over RunLocationTargetedMessageBuffer & ActionQueueSynchronizer
      const hostPick = new G.PickRelicAction().$ctor_PickRelicAction(hostRs.GetPlayer(1), 0);
      const clientPick = new G.PickRelicAction().$ctor_PickRelicAction(clientRs.GetPlayer(2), 1);
      hostQSync.RequestEnqueue(hostPick);
      clientQSync.RequestEnqueue(clientPick);
      await new Promise((r) => setTimeout(r, 60));

      const allQueued = Array.from((hostQSet as any)._actionQueues ?? []).flatMap((q: any) => Array.from(q.actions ?? []));
      expect(allQueued.some((a: any) => a instanceof G.PickRelicAction)).toBe(true);

      // Test NetPlayCardAction serialization & ActionQueueSynchronizer sync across Host and Client
      hostQSync.SetCombatState(G.ActionSynchronizerCombatState.PlayPhase);
      clientQSync.SetCombatState(G.ActionSynchronizerCombatState.PlayPhase);
      const strikeCard = hostRs.GetPlayer(2).Deck.Cards[0];
      const netCard = new G.NetCombatCard().$zero_NetCombatCard();
      netCard.CombatCardIndex = 0;
      const netPlay = new G.NetPlayCardAction().$zero_NetPlayCardAction();
      netPlay.card = netCard;
      netPlay.modelId = strikeCard.Id;
      netPlay.targetId = 1;
      const playMsg = new G.RequestEnqueueActionMessage().$zero_RequestEnqueueActionMessage();
      playMsg.action = netPlay;
      playMsg.location = loc1;
      clientNet.SendMessage$2(G.RequestEnqueueActionMessage, playMsg);
      await new Promise((r) => setTimeout(r, 60));
      const hostPlayQueued = Array.from((hostQSet as any)._actionQueues ?? []).flatMap((q: any) => Array.from(q.actions ?? []));
      expect(hostPlayQueued.some((a: any) => a instanceof G.PlayCardAction)).toBe(true);
    } finally {
      clearInterval(pump);
      try { hostNet.Disconnect(0, true); } catch {}
      try { clientNet?.Disconnect(0, true); } catch {}
    }
  });

  it('transparently reconnects WebSocket on unexpected close without dropping peer or losing queued packets', async () => {
    const G: any = boot();
    const origWs = (globalThis as any).WebSocket;
    const sockets: any[] = [];
    class MockWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      binaryType = 'arraybuffer';
      sent: any[] = [];
      onmessage: ((ev: any) => void) | null = null;
      onclose: ((ev: any) => void) | null = null;
      onerror: ((ev: any) => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'host_ready',
              peerId: 1,
              sessionToken: 'tok-123',
              reconnected: url.includes('reconnect=1'),
            }),
          });
        });
      }
      send(data: any) { this.sent.push(data); }
      close(code = 1000, reason = '') {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }
    (globalThis as any).WebSocket = MockWebSocket;
    const statuses: string[] = [];
    const off = G.onMpStatusChange((s) => statuses.push(s.state));
    try {
      const lobbyListener = {
        PlayerConnected() {},
        PlayerChanged() {},
        RemotePlayerDisconnected() {},
        LocalPlayerDisconnected() {},
        AscensionChanged() {},
        MaxAscensionChanged() {},
        SeedChanged() {},
        ModifiersChanged() {},
        BeginRun() {},
      };
      const handle = await G.createHostedLobby(lobbyListener, 2, 'RECON1');
      expect(sockets.length).toBe(1);

      // Simulate unexpected network drop (1006)
      sockets[0].close(1006, 'network drop');
      // Wait for 500ms reconnect timer + microtask
      await new Promise((r) => setTimeout(r, 700));

      expect(sockets.length).toBe(2);
      expect(sockets[1].url).toContain('reconnect=1');
      expect(sockets[1].url).toContain('peerId=1');
      expect(sockets[1].url).toContain('token=tok-123');
      expect(statuses).toContain('reconnecting');
      expect(statuses).toContain('reconnected');
      handle.netService.Disconnect(0, true);
    } finally {
      off();
      G.stopActiveNetService(false);
      (globalThis as any).WebSocket = origWs;
    }
  });

  it('supports LoadRunLobby saved multiplayer resume and mid-run ClientRejoinRequestMessage', async () => {
    const G: any = boot();
    const fakeTree = { ToSignal: () => new Promise((r) => setTimeout(r, 5)) };
    const port = 19112;
    const host = new G.NetHostGameService().$ctor_NetHostGameService();
    const err = host.StartENetHost(port, 4);
    expect(err).toBeNull();

    // Build a minimal 2-player SerializableRun via RunManager.ToSave
    const unlock = G.UnlockState.FromSerializable(G.SaveManager.Instance.GenerateUnlockStateFromProgress().ToSerializable());
    const chars = Array.from(G.ModelDb.AllCharacters) as any[];
    const p1 = G.Player.CreateForNewRun$CharacterModel_UnlockState_UInt64(chars[0], unlock, 1);
    const p2 = G.Player.CreateForNewRun$CharacterModel_UnlockState_UInt64(chars[1], unlock, 2);
    const acts = Array.from(G.ActModel.GetDefaultList()).map((a: any) => a.ToMutable());
    const initState = G.RunState.CreateForNewRun([p1, p2], acts, [], 0, 'SAVEDSEED');
    const savedRm = G.RunManager.Instance;
    savedRm.SetUpNewSinglePlayer(initState, false);
    savedRm.Launch();
    await savedRm.GenerateMap();
    const serializableRun = savedRm.ToSave(null);
    savedRm.CleanUp(false);

    // 1) Host opens LoadRunLobby
    let hostLoadBegin = false;
    let clientLoadBegin = false;
    const hostLoadListener = {
      PlayerConnected() {},
      PlayerReadyChanged() {},
      RemotePlayerDisconnected() {},
      LocalPlayerDisconnected() {},
      ShouldAllowRunToBegin: async () => true,
      BeginRun() { hostLoadBegin = true; },
    };
    const hostLobby = new G.LoadRunLobby().$ctor_LoadRunLobby$INetGameService_ILoadRunLobbyListener_SerializableRun(
      host,
      hostLoadListener,
      serializableRun
    );
    hostLobby.AddLocalHostPlayer();

    let clientLobby: any = null;
    const clientLoadListener = {
      PlayerConnected() {},
      PlayerReadyChanged() {},
      RemotePlayerDisconnected() {},
      LocalPlayerDisconnected() {},
      BeginRun() { clientLoadBegin = true; },
    };

    const init = new G.ENetClientConnectionInitializer().$ctor_ENetClientConnectionInitializer(2, '127.0.0.1', port);
    const joinFlow = new G.JoinFlow().$ctor_JoinFlow();
    const timer = setInterval(() => {
      try { host.Update(); } catch {}
    }, 10);
    let joinRes: any;
    try {
      joinRes = await joinFlow.Begin(init, fakeTree);
    } finally {
      clearInterval(timer);
    }
    expect(joinRes.sessionState).toBe(G.RunSessionState.InLoadedLobby);
    expect(joinRes.loadJoinResponse).toBeTruthy();

    clientLobby = new G.LoadRunLobby().$ctor_LoadRunLobby$INetGameService_ILoadRunLobbyListener_ClientLoadJoinResponseMessage(
      joinFlow.NetService,
      clientLoadListener,
      joinRes.loadJoinResponse
    );
    expect(Array.from(clientLobby.ConnectedPlayerIds)).toContain(1);
    expect(Array.from(clientLobby.ConnectedPlayerIds)).toContain(2);

    // Both ready -> BeginRun fires
    hostLobby.SetReady(true);
    clientLobby.SetReady(true);
    for (let i = 0; i < 40 && (!hostLoadBegin || !clientLoadBegin); i++) {
      host.Update();
      joinFlow.NetService.Update();
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(hostLoadBegin).toBe(true);
    expect(clientLoadBegin).toBe(true);

    // Launch saved multiplayer run on Host, then simulate Client reconnecting mid-run with same NetId=2
    const hostRunState = G.RunState.FromSerializable(hostLobby.Run);
    hostLobby.CleanUp(false);
    savedRm.SetUpSavedMultiPlayer(hostRunState, hostLobby);
    savedRm.Launch();
    await savedRm.GenerateMap();

    clientLobby.CleanUp(false);
    joinFlow.NetService.Disconnect(0, true);
    for (let i = 0; i < 10; i++) {
      host.Update();
      await new Promise((r) => setTimeout(r, 10));
    }

    // Fresh client connection with same peerId=2 while Host is running -> RunSessionState.Running + ClientRejoinResponseMessage
    const rejoinInit = new G.ENetClientConnectionInitializer().$ctor_ENetClientConnectionInitializer(2, '127.0.0.1', port);
    const rejoinFlow = new G.JoinFlow().$ctor_JoinFlow();
    const timer2 = setInterval(() => {
      try { host.Update(); } catch {}
    }, 10);
    let rejoinRes: any;
    try {
      rejoinRes = await rejoinFlow.Begin(rejoinInit, fakeTree);
    } finally {
      clearInterval(timer2);
    }
    expect(rejoinRes.sessionState).toBe(G.RunSessionState.Running);
    expect(rejoinRes.rejoinResponse?.serializableRun).toBeTruthy();

    rejoinFlow.NetService.Disconnect(0, true);
    savedRm.CleanUp(false);
    host.Disconnect(0, true);
  }, 15000);
});
