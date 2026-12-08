// NRestSiteRoom (view: RestSiteView in bridge.ts): the act's campfire with the resting characters, "What shall I do?",
// the option buttons (rest_site_button.tscn) in an HBox centred at x 960.5, the description (a text, not a tip) and the
// proceed button that only comes once an option has been used.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Container } from 'pixi.js';
import { G, $, N, list, getLocalPlayer } from '../game';
import { invalidate } from '../store';
import { overlayApp } from '../render/cardfx';
import { playSpriteVfx } from '../render/scene';
import { imageUrl } from '../assets';
import { playOneShot } from '../audio';
import { loc } from '../i18n';
import { RichText } from './richtext';
import { Backdrop } from './backdrop';
import { ProceedButton } from './buttons';
import { restSiteBackdrop } from '../render/scene';
import { tint } from '../filters';

const safe = <T,>(f: () => T, d: T) => { try { return f(); } catch { return d; } };
const fmt = (ls: any) => safe(() => ls?.GetFormattedText?.() ?? String(ls ?? ''), '');
const EXPO_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';
const W = 246.786, GAP = 100;

// ------------------------------------------------------------------ post-select VFX (RestSiteOption.DoLocalPostSelectVfx)
let smokeLayer: Container | null = null;
/** The rest room's VFX layer (render/vfx-cards.ts draws the NRelicFlashVfx on a rest-site character there). */
export const restVfxRoot = () => (smokeLayer && !smokeLayer.destroyed ? smokeLayer : null);
/** NRestSmokeVfx: rest_smoke_vfx at the screen centre, over the room (under the top bar); freed after 4 s. */
N('Vfx.NRestSmokeVfx').Create = () => { if (smokeLayer && !smokeLayer.destroyed) void playSpriteVfx(smokeLayer, 'vfx/rest_smoke_vfx', 960, 540); return null; };
/**
 * NDesaturateTransitionVfx: the WorldEnvironment adjustment over the whole screen, all linear — brightness 1 → 0.1,
 * contrast 1 → 0.7, saturation 1 → 0.25 over 1 s; contrast → 0.8 over the next second; everything back to 1 over the
 * third. Godot's order: c·b, mix(0.5, c, contrast), mix(avg(rgb), c, saturation).
 */
N('Vfx.NDesaturateTransitionVfx').Create = () => {
  const root = document.querySelector<HTMLElement>('.stage-root');
  if (!root) return null;
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '0'); svg.setAttribute('height', '0'); svg.style.position = 'absolute';
  svg.innerHTML = '<filter id="rest-desaturate" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" /></filter>';
  document.body.appendChild(svg);
  const fm = svg.querySelector('feColorMatrix')!;
  const k = { B: 1, C: 1, S: 1 };
  const t = new $.WebTween();
  t.Parallel().TweenProperty(k, 'b', 0.1, 1); t.Parallel().TweenProperty(k, 'c', 0.7, 1); t.Parallel().TweenProperty(k, 's', 0.25, 1);
  t.Chain().TweenProperty(k, 'c', 0.8, 1);
  t.Chain().TweenProperty(k, 'b', 1, 1); t.Parallel().TweenProperty(k, 'c', 1, 1); t.Parallel().TweenProperty(k, 's', 1, 1);
  root.style.filter = 'url(#rest-desaturate)';
  $.onFrame(() => {
    const a = k.C * k.B, d = (a * (1 - k.S)) / 3, m = a * k.S + d, o = 0.5 * (1 - k.C);
    fm.setAttribute('values', `${m} ${d} ${d} 0 ${o} ${d} ${m} ${d} 0 ${o} ${d} ${d} ${m} 0 ${o} 0 0 0 1 0`);
    if (t.IsValid()) return true;
    root.style.filter = '';
    svg.remove();
    return false;
  });
  return null;
};
function RestVfxLayer() {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let dead = false;
    const root = new Container();
    smokeLayer = root;
    void overlayApp('rest-vfx').then((a) => {
      if (dead) return;
      a.stage.removeChildren();
      a.stage.addChild(root);
      host.current?.appendChild(a.canvas);
      a.canvas.classList.add('room-vfx-canvas');
      let drawn = false;
      $.onFrame(() => { if (dead) return false; const busy = root.children.length > 0; if (busy || drawn) a.render(); drawn = busy; return true; });
    });
    return () => {
      dead = true;
      if (smokeLayer === root) smokeLayer = null;
      root.destroy({ children: true });
      void overlayApp('rest-vfx').then((a) => { a.stage.removeChildren(); a.render(); if (a.canvas.parentElement === host.current) a.canvas.remove(); });
    };
  }, []);
  return <div class="room-vfx-host" ref={host} />;
}

export function RestScreen({ view }: { view: any }) {
  const rs = G.RunManager.Instance.State;
  const choices = useRef<HTMLDivElement>(null), intro = useRef<HTMLDivElement>(null), desc = useRef<HTMLDivElement>(null);
  const paint = () => {
    if (choices.current) choices.current.style.opacity = String(view.fx.ChoicesA);
    if (intro.current) intro.current.style.opacity = String(view.fx.IntroA);
    if (desc.current) { desc.current.style.opacity = String(view.fx.DescA); desc.current.style.top = `${view.fx.DescY}px`; }
  };
  useLayoutEffect(() => { view.paint = paint; paint(); return () => { if (view.paint === paint) view.paint = undefined; }; });
  const n = view.options.length, total = n * W + Math.max(0, n - 1) * GAP;
  const players = list(rs?.Players ?? []);
  const me = rs ? getLocalPlayer(rs) : null;
  useEffect(() => {
    const offs: Array<() => void> = [];
    for (const p of players) {
      const c = p?.Creature;
      if (!c) continue;
      const h = () => invalidate();
      c.CurrentHpChanged = $.dcombine(c.CurrentHpChanged, h);
      c.MaxHpChanged = $.dcombine(c.MaxHpChanged, h);
      offs.push(() => {
        c.CurrentHpChanged = $.dremove(c.CurrentHpChanged, h);
        c.MaxHpChanged = $.dremove(c.MaxHpChanged, h);
      });
    }
    return () => offs.forEach((f) => f());
  }, [rs]);
  return (
    <div class="rest" data-shake onContextMenu={(e) => { if (view.pickingAlly) { e.preventDefault(); view.pickAlly(null); } }}>
      <Backdrop id={`rest:${rs?.TotalFloor}`} build={() => restSiteBackdrop(rs, view.fireOut)} />
      <div class="rest-choices" ref={choices}>
        <div class="rest-intro" ref={intro} style={{ visibility: view.introHidden ? 'hidden' : undefined }}>
          <div class="rest-header">{loc('rest_site_ui', 'PROMPT')}</div>
          {view.options.map((o: any, i: number) => <RestButton view={view} o={o} x={960.5 - total / 2 + i * (W + GAP)} key={`${view.optionsGen}:${i}`} />)}
        </div>
        <div class="rest-desc" ref={desc}><RichText text={view.description} /></div>
      </div>
      {players.length > 1 && <RestPartyStrip players={players} me={me} />}
      {view.pickingAlly && <MendAllyPicker view={view} players={players} />}
      <ProceedButton enabled={view.proceedOn} onClick={() => view.proceed()} />
      <RestVfxLayer />
    </div>
  );
}

function RestPartyStrip({ players, me }: { players: any[]; me: any }) {
  return (
    <div style={{
      position: 'absolute', left: '50%', bottom: '42px', transform: 'translateX(-50%)',
      display: 'flex', gap: '16px', alignItems: 'center', zIndex: 5, pointerEvents: 'none',
    }}>
      {players.map((p: any, idx: number) => {
        const cid = String(safe(() => p.Character.Id.Entry, 'ironclad')).toLowerCase();
        const name = safe(() => p.Character.Title.GetFormattedText(), cid);
        const c = p.Creature;
        const hp = c?.CurrentHp ?? 0, max = Math.max(1, c?.MaxHp ?? 1);
        const pct = Math.max(0, Math.min(100, (hp / max) * 100));
        const isMe = p === me;
        return (
          <div key={p.NetId ?? idx} style={{
            display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 14px', borderRadius: '14px',
            background: 'rgba(12, 15, 24, 0.84)',
            border: isMe ? '1.5px solid rgba(239, 200, 81, 0.65)' : '1.5px solid rgba(160, 185, 220, 0.35)',
            boxShadow: '0 6px 18px rgba(0, 0, 0, 0.45)', minWidth: '205px',
          }}>
            <img src={imageUrl(`images/ui/top_panel/character_icon_${cid}.png`) ?? ''} style={{ width: '38px', height: '38px' }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: '15px', color: '#fff6e2', fontFamily: 'Kreon, serif', fontWeight: 700, marginBottom: '4px' }}>
                {name}{isMe ? ' (你)' : ` · P${idx + 1}`}
              </div>
              <div style={{ position: 'relative', height: '14px', borderRadius: '999px', background: 'rgba(255,255,255,0.12)', overflow: 'hidden' }}>
                <div style={{ width: `${pct}%`, height: '100%', background: 'linear-gradient(90deg, #c9343b, #ff6b72)', borderRadius: '999px' }} />
                <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '11px', fontWeight: 700, color: '#fff6e2', textShadow: '0 1px 2px #000' }}>
                  {hp}/{c?.MaxHp ?? 0}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function MendAllyPicker({ view, players }: { view: any; players: any[] }) {
  const candidates = players.filter((p: any) => view.canPickAlly(p));
  return (
    <div style={{
      position: 'absolute', inset: 0, background: 'rgba(6, 8, 14, 0.62)', zIndex: 20,
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '20px',
    }}>
      <div style={{ fontSize: '34px', fontFamily: 'Kreon, serif', fontWeight: 700, color: '#fff6e2', textShadow: '0 2px 10px rgba(0,0,0,0.8)' }}>
        选择要愈合的队友
      </div>
      <div style={{ display: 'flex', gap: '20px', flexWrap: 'wrap', justifyContent: 'center', maxWidth: '960px' }}>
        {candidates.map((p: any, idx: number) => {
          const cid = String(safe(() => p.Character.Id.Entry, 'ironclad')).toLowerCase();
          const name = safe(() => p.Character.Title.GetFormattedText(), cid);
          const c = p.Creature;
          const hp = c?.CurrentHp ?? 0, max = Math.max(1, c?.MaxHp ?? 1);
          const heal = safe(() => G.MendRestSiteOption.GetHealAmount(p), 0);
          const pct = Math.max(0, Math.min(100, (hp / max) * 100));
          return (
            <button
              key={p.NetId ?? idx}
              type="button"
              onPointerEnter={() => { playOneShot('event:/sfx/ui/clicks/ui_hover'); view.hoverAlly(p); }}
              onPointerLeave={() => view.unhoverAlly()}
              onClick={() => { playOneShot('event:/sfx/ui/clicks/ui_click'); view.pickAlly(p); }}
              style={{
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px',
                padding: '18px 24px', minWidth: '220px', borderRadius: '18px', cursor: 'pointer',
                background: 'rgba(20, 24, 36, 0.94)', border: '2px solid rgba(239, 200, 81, 0.65)',
                color: '#fff6e2', boxShadow: '0 10px 28px rgba(0,0,0,0.55)',
              }}
            >
              <img src={imageUrl(`images/ui/top_panel/character_icon_${cid}.png`) ?? ''} style={{ width: '56px', height: '56px' }} />
              <div style={{ fontSize: '20px', fontFamily: 'Kreon, serif', fontWeight: 700 }}>{name}</div>
              <div style={{ width: '100%', position: 'relative', height: '16px', borderRadius: '999px', background: 'rgba(255,255,255,0.12)', overflow: 'hidden' }}>
                <div style={{ width: `${pct}%`, height: '100%', background: 'linear-gradient(90deg, #c9343b, #ff6b72)' }} />
                <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '12px', fontWeight: 700, color: '#fff6e2' }}>
                  {hp}/{c?.MaxHp ?? 0} HP
                </div>
              </div>
              <div style={{ fontSize: '16px', color: '#7ee787', fontWeight: 700 }}>愈合 +{heal} HP</div>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={() => { playOneShot('event:/sfx/ui/clicks/ui_click'); view.pickAlly(null); }}
        style={{
          padding: '10px 28px', borderRadius: '999px', cursor: 'pointer',
          background: 'rgba(30, 35, 50, 0.92)', border: '1.5px solid rgba(255,255,255,0.28)',
          color: '#fff6e2', fontSize: '18px', fontFamily: 'Kreon, serif',
        }}
      >
        取消
      </button>
    </div>
  );
}

/**
 * NRestSiteButton: the option icon (hsv; grey and dark when disabled) with a gold additive outline at 0.9, the name
 * below. Fades in from black over 0.5 s before it takes clicks. Hover: 1.1 / outline 1.0 / label +6 (0.05 s) and the
 * description; unhover eases back over 1 s Expo Out. A disabled option still shows its (red) description.
 */
function RestButton({ view, o, x }: { view: any; o: any; x: number }) {
  const [st, setSt] = useState<'' | 'hover' | 'press'>('');
  const [ready, setReady] = useState(false);
  const enabled = safe(() => !!o.IsEnabled, true);
  const id = safe(() => String(o.OptionId).toLowerCase(), '');
  const text = () => fmt(o.Description);
  const scale = st === 'hover' ? 1.1 : st === 'press' ? 0.9 : 1;
  const t = st === 'hover' ? '.05s linear' : `1s ${EXPO_OUT}`;
  const v = !enabled ? 0.6 : st === 'hover' ? 1.2 : 1;
  const active = ready && !view.disabled && enabled;
  return (
    <div class="rest-btn" style={{ left: `${x}px` }}
      ref={(e) => { if (e && !e.dataset.in) { e.dataset.in = '1'; e.animate([{ filter: 'brightness(0)', opacity: 0 }, { filter: 'brightness(1)', opacity: 1 }], { duration: 500, easing: 'cubic-bezier(0.33, 1, 0.68, 1)' }).onfinish = () => setReady(true); } }}
      onPointerEnter={() => { if (!ready) return; setSt('hover'); playOneShot('event:/sfx/ui/clicks/ui_hover'); view.SetText(text()); }}
      onPointerLeave={() => { if (st) { setSt(''); view.FadeOutOptionDescription(); } }}
      onPointerDown={(e) => { if (e.button === 0 && active) { setSt('press'); playOneShot('event:/sfx/ui/clicks/ui_click'); } }}
      onPointerUp={(e) => { if (e.button === 0 && st === 'press' && active) { setSt('hover'); void view.select(o); } }}>
      <div class="rb-visuals" style={{ scale: String(scale), transition: `scale ${t}` }}>
        <img class="rb-outline" src={imageUrl('images/ui/rest_site/option_outline.png') ?? ''} style={{ scale: st === 'hover' ? '1' : '0.9', transition: `scale ${t}`, filter: tint(1, 0.702, 0, 0.753) }} />
        <img class="rb-icon" src={imageUrl(`images/ui/rest_site/option_${id}.png`) ?? ''} style={{ filter: `${enabled ? '' : 'grayscale(1) '}brightness(${v})`, transition: st === 'hover' ? 'none' : `filter 1s ${EXPO_OUT}` }} />
      </div>
      <div class="rb-name" style={{ translate: `0 ${st === 'hover' ? 6 : 0}px`, transition: `translate ${t}` }}>{fmt(o.Title)}</div>
    </div>
  );
}
