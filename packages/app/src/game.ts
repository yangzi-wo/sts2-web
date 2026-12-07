// Access to the transpiled rule layer with loose typing (generated file is @ts-nocheck).
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as Core from '@sts2/core';
export const G: any = Core;
export { GAME_VERSION } from '@sts2/core';
export const $: any = Core.$;
export const N = (path: string): any => $.ext('MegaCrit.Sts2.Core.Nodes.' + path);
export const enumName = (e: any, v: number) => $.enumStr(e, v);
export const list = <T = any>(x: any): T[] => (x == null ? [] : Array.from($.iter(x)));
/** Local player in singleplayer (Players[0]) or multiplayer (LocalContext.GetMe matching LocalContext.NetId). */
export function getLocalPlayer(state?: any): any {
  const s = state ?? G.RunManager.Instance?.State;
  if (!s) return null;
  try {
    const me = s.RunState ? G.LocalContext.GetMe$CombatState(s) : G.LocalContext.GetMe$IPlayerCollection(s);
    if (me) return me;
  } catch {}
  const players = s.Players ? list(s.Players) : [];
  return players[0] ?? null;
}
