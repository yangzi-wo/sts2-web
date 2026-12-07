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
    } finally {
      clearInterval(pump);
      try { hostNet.Disconnect(0, true); } catch {}
      try { clientNet?.Disconnect(0, true); } catch {}
    }
  });
});
