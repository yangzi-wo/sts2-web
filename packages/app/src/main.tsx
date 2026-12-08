import { Component, render, type ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import './style.css';
import { G, $ } from './game';
import { ui, setRenderer, startLoop, invalidate, type Screen } from './store';
import { DevConsole } from './ui/devconsole'; // before the modules below: its key listener must be the first one registered
import { loadAssetIndex } from './assets';
import { preloadLocalization, addListedFiles, appText } from './i18n';
import { sceneIndex } from './render/scene';
import { installFilters } from './filters';
import { installBridge } from './bridge';
import { unlockAll } from './flow';
import { initAnalytics, reportError, trackUncleanExits } from './analytics';
import { mobileRendering } from './render/quality';
import { acquireSaveLock, saveMetadata } from './saves';
import './render/vfx-cards';
import './render/vfx-attacks';
import './render/vfx-misc';
import { loadAudioIndex, setVolumes, resolveSfx } from './audio';
import { MainMenu } from './ui/menu';
import { RunScreen } from './ui/run';
import { combatHotkey } from './ui/combat';
import { Tip } from './ui/tooltip';
import { openPauseMenu, toggleCardsView, closeCardsView } from './ui/pause';
import { ftueActive } from './ui/ftue';
import { InspectLayer, inspectActive } from './ui/cards-view';
import { loadShader } from './render/canvas';
import { fullScreenScene } from './render/scene';
import { Backdrop } from './ui/backdrop';
import { CardLibrary, RelicCollection, PotionLab } from './ui/compendium';
import { Stats } from './ui/stats';
import { RunHistory } from './ui/history';
import { TransitionLayer, transitionView } from './ui/transition';
import { ModalLayer } from './ui/modal';
import { FeedbackScreen, feedbackOpen } from './ui/feedback';
import { topBarMapPressed } from './ui/map';
import { fit, turned } from './view';
import './anchors.css'; // last: it adjusts what the other stylesheets place

window.addEventListener('resize', () => { fit(); invalidate(); });
// While turned, page coordinates are reported as the unturned stage sees them (x = page y, y = width − page x), so
// every client → stage conversion in the views (and Pixi's) stays as written.
// ponytail: patches DOM prototypes; move to explicit stage-coordinate helpers if another transform is ever needed
{
  const P = MouseEvent.prototype;
  const orig = (k: string) => Object.getOwnPropertyDescriptor(P, k)!.get as (this: MouseEvent) => number;
  const cx = orig('clientX'), cy = orig('clientY'), mx = orig('movementX'), my = orig('movementY');
  const def = (k: string, get: (this: MouseEvent) => number) => Object.defineProperty(P, k, { get, configurable: true, enumerable: true });
  def('clientX', function () { return turned ? cy.call(this) : cx.call(this); });
  def('clientY', function () { return turned ? window.innerWidth - cx.call(this) : cy.call(this); });
  def('movementX', function () { return turned ? my.call(this) : mx.call(this); });
  def('movementY', function () { return turned ? -mx.call(this) : my.call(this); });
  const rect = Element.prototype.getBoundingClientRect;
  // Some WebKit versions omit CSS zoom from DOM rects, but pointer coordinates still use viewport pixels.
  // Detect the behavior rather than the browser: newer WebKit and other engines already include zoom.
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;width:1px;height:1px;zoom:2;visibility:hidden';
  document.body.append(probe);
  const unscaledZoomRects = getComputedStyle(probe).zoom === '2' && rect.call(probe).width === 1;
  probe.remove();
  Element.prototype.getBoundingClientRect = function () {
    let r = rect.call(this);
    const stage = unscaledZoomRects ? this.closest('.stage-root') : null;
    if (stage) {
      const zoom = Number(getComputedStyle(stage).zoom);
      r = new DOMRect(r.x * zoom, r.y * zoom, r.width * zoom, r.height * zoom);
    }
    // Normalize zoom before rotating back, since the rotation offset is in viewport pixels too.
    return turned ? new DOMRect(r.top, window.innerWidth - r.right, r.height, r.width) : r;
  };
}
// a finger captures its pointer to the element it lands on, so a dragged card would never enter the enemy under it:
// released, touch drags hover what they pass over like the mouse
window.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') (e.target as Element).releasePointerCapture?.(e.pointerId); }, true);

/** NInputManager defaults outside Escape: A/S/X/D open the draw/discard/exhaust piles and the deck, M the map. */
function runHotkey(key: string) {
  if (ui.screen !== 'run' || ui.pauseOpen || ui.subscreen || ftueActive()) return;
  if (combatHotkey(key)) return;
  const k = key.toLowerCase();
  const pile = ({ a: 'draw', s: 'discard', x: 'exhaust', d: 'deck' } as Record<string, 'draw' | 'discard' | 'exhaust' | 'deck'>)[k];
  if (pile && (pile === 'deck' || document.querySelector('.combat .combat-ui'))) toggleCardsView(pile);
  else if (k === 'm' && !ui.gameOver && ui.room?.kind !== 'maproom') topBarMapPressed(); // NTopBarMapButton's viewMap hotkey
  else return;
  invalidate();
}
const SCREENS: Partial<Record<Screen, () => any>> = {
  library: CardLibrary, relics: RelicCollection, potions: PotionLab,
  history: RunHistory, stats: Stats,
};
/** A routed screen as its own component (keyed), so its hooks never mix with App's or another screen's. */
function ScreenView({ s }: { s: Screen }) { const S = SCREENS[s]; return S ? <S key={s} /> : null; }
// the right mouse button is a game input (cancel a play, inspect a card, draw on the map): never the browser's menu
window.addEventListener('contextmenu', (e) => e.preventDefault(), true);
// Escape closes the topmost panel; in a run with nothing open it brings up the pause menu (NHotkeyManager "pause")
window.addEventListener('keydown', (e) => {
  // NPeekButton's hotkey (MegaInput.peek = Space) on an overlay screen that has one
  const top = ui.overlays[ui.overlays.length - 1];
  if (e.code === 'Space' && ui.screen === 'run' && top?.peekEnabled && !(e.target as HTMLElement)?.closest?.('input, textarea')) {
    e.preventDefault();
    if (!e.repeat) top.togglePeek();
    return;
  }
  const el = e.target as HTMLInputElement;
  if (el?.tagName === 'TEXTAREA' || (el?.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'button'].includes(el.type))) return; // typing
  if (e.key !== 'Escape') { runHotkey(e.key); return; }
  const closers = document.querySelectorAll<HTMLElement>('[data-esc]'); // inner modals (card inspect) mark their close control
  const close = closers[closers.length - 1];
  if (close) { close.click(); return; }
  else if (ui.subscreen) ui.subscreen = null;
  else if (ui.cardsView) closeCardsView();
  else if (ui.screen === 'run' && !ui.gameOver && !ui.pauseOpen) openPauseMenu();
  invalidate();
});
// dev only: ?scene=scenes/rest_site/hive_rest_site.tscn shows one converted scene full-screen (renderer checks)
const debugScene = import.meta.env.DEV ? new URLSearchParams(location.search).get('scene') : null;

class AppErrorBoundary extends Component<{ children: ComponentChildren }, { error: any }> {
  state = { error: null as any };
  static getDerivedStateFromError(error: any) { return { error }; }
  componentDidCatch(error: any) {
    console.error('[AppErrorBoundary]', error);
    reportError('boundary', error);
  }
  render() {
    if (this.state.error) {
      return (
        <div class="viewport" style={{ display: 'grid', placeItems: 'center', background: 'rgba(8,10,16,0.92)', color: '#fff6e2', zIndex: 9999 }}>
          <div style={{ maxWidth: '640px', padding: '28px 32px', borderRadius: '16px', background: 'rgba(18,22,34,0.96)', border: '1px solid rgba(239,200,81,0.45)', fontFamily: 'Kreon, serif', textAlign: 'center' }}>
            <div style={{ fontSize: '28px', fontWeight: 700, marginBottom: '12px', color: '#ff7b86' }}>画面渲染遇到异常</div>
            <div style={{ fontSize: '15px', opacity: 0.85, marginBottom: '20px', wordBreak: 'break-word' }}>{String(this.state.error?.message ?? this.state.error)}</div>
            <div style={{ display: 'flex', gap: '14px', justifyContent: 'center' }}>
              <button type="button" onClick={() => { this.setState({ error: null }); invalidate(); }} style={{ padding: '10px 22px', borderRadius: '999px', background: '#efc851', color: '#1a1408', fontWeight: 700, cursor: 'pointer', border: 'none' }}>尝试恢复画面</button>
              <button type="button" onClick={() => location.reload()} style={{ padding: '10px 22px', borderRadius: '999px', background: 'rgba(255,255,255,0.14)', color: '#fff6e2', fontWeight: 700, cursor: 'pointer', border: '1px solid rgba(255,255,255,0.28)' }}>重新载入</button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function MpStatusBanner() {
  const [st, setSt] = useState<any>({ state: 'idle' });
  useEffect(() => G.onMpStatusChange?.(setSt), []);
  if (!st || st.state === 'idle' || st.state === 'connected') return null;
  const text =
    st.state === 'reconnecting'
      ? `网络波动，正在自动重连（第 ${st.attempt ?? 1} 次）…`
      : st.state === 'peer_reconnecting'
        ? `队友网络波动，正在等待重连…`
        : `联机已重新连接`;
  const border =
    st.state === 'reconnected' ? '1.5px solid rgba(110, 231, 183, 0.7)' : '1.5px solid rgba(239, 200, 81, 0.75)';
  const color = st.state === 'reconnected' ? '#a7f3d0' : '#fef08a';
  return (
    <div style={{
      position: 'fixed', top: '14px', left: '50%', transform: 'translateX(-50%)', zIndex: 9998,
      padding: '8px 20px', borderRadius: '999px', background: 'rgba(12, 15, 24, 0.9)', border, color,
      fontSize: '15px', fontWeight: 700, fontFamily: 'Kreon, serif', boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
      pointerEvents: 'none', whiteSpace: 'nowrap',
    }}>
      {text}
    </div>
  );
}

function App() {
  // AbstractMegaRichTextEffect: PrefsSave.TextEffectsEnabled turns wavy / shaky text off
  document.body.classList.toggle('no-text-fx', !tryOr(() => G.SaveManager.Instance.PrefsSave.TextEffectsEnabled, true));
  if (debugScene && ui.screen !== 'boot') return <div class="viewport"><div class="stage-root"><Backdrop id={debugScene} build={() => fullScreenScene(debugScene)} /></div></div>;
  return (
    <AppErrorBoundary>
      <div class="viewport">
        <div class="stage-root">
          {ui.screen === 'boot' && <div class="boot">Loading…</div>}
          {ui.screen === 'menu' && <MainMenu />}
          {ui.screen === 'run' && <RunScreen />}
          <ScreenView s={ui.screen} />
        </div>
      </div>
      <TransitionLayer />
      {ui.subscreen && <div class="viewport"><div class="stage-root subscreen-root"><ScreenView s={ui.subscreen} /></div></div>}
      {inspectActive() && <div class="viewport"><div class="stage-root settings-root"><InspectLayer /></div></div>}
      {/* NGame.FeedbackScreen: over everything but popups */}
      {feedbackOpen() && <div class="viewport"><div class="stage-root settings-root"><FeedbackScreen /></div></div>}
      <ModalLayer />
      <Tip />
      <MpStatusBanner />
      {ui.toast && <div class="toast" onClick={() => { ui.toast = ''; invalidate(); }}>{ui.toast}</div>}
      <DevConsole />
    </AppErrorBoundary>
  );
}

async function boot() {
  fit();
  const root = document.getElementById('app')!;
  setRenderer(() => render(<App />, root));
  startLoop();
  installFilters();
  // tables must be fetched before init; the last chosen language is mirrored outside the (not yet loaded) SettingsSave,
  // and until one is chosen the device's language applies
  const lang = new URLSearchParams(location.search).get('lang') ?? safeGet('sts2web.lang') ?? G.platformLanguage(navigator.languages);
  await swClaimed;
  await Promise.all([loadAssetIndex(), preloadLocalization(lang === 'eng' ? ['eng'] : ['eng', lang]), sceneIndex().then(addListedFiles), loadAudioIndex()]);
  $.setGodotLogSink((level: string, msg: string) => (level === 'error' ? console.error(msg) : level === 'warn' ? console.warn(msg) : undefined));
  installBridge();
  let warned = false;
  $.setStorageErrorHandler((path: string, err: unknown) => {
    console.error('save write failed', path, err);
    if (!warned) { warned = true; ui.toast = appText('storageFull'); invalidate(); }
  });
  if (!await acquireSaveLock()) {
    setRenderer(() => render(<div class="boot">{appText('saveTabOpen', lang)}<br /><button onClick={() => location.reload()}>{appText('reloadGame', lang)}</button></div>, root));
    invalidate();
    return;
  }
  // after the lock: a second tab must not take the running one's mark for its own crash
  trackUncleanExits(() => ({ screen: ui.screen, room: ui.room?.kind ?? null, mobile: mobileRendering, memory: (navigator as any).deviceMemory ?? null }));
  await $.vfs.mount(); // saves live in IndexedDB (localStorage ones migrate on first run)
  G.initGame({});
  // players only get Normal/Fast (NFastModeTickbox); Instant is a test mode in which some event animation loops spin
  const prefs = G.SaveManager.Instance.PrefsSave;
  if (prefs.FastMode === G.FastModeType.Instant) prefs.FastMode = G.FastModeType.Fast;
  if (!$.vfs.persistent) ui.toast = appText('noStorage');
  const st = G.SaveManager.Instance.SettingsSave;
  fit(); // SettingsSave.AspectRatioSetting is known now
  setVolumes({ master: st.VolumeMaster, music: st.VolumeBgm, sfx: st.VolumeSfx, amb: st.VolumeAmbience });
  // always: a saved SettingsSave.Language may differ from the tables fetched above (the device's language changed)
  G.SaveManager.Instance.SettingsSave.Language = lang;
  G.LocManager.Instance.SetLanguage(lang);
  document.documentElement.dataset.lang = lang; // style.css: FontManager's per-language font substitution
  await transitionView.FadeOut(); // NGame.LaunchMainMenu: after the logo animation, before the menu fades in
  ui.screen = 'menu';
  invalidate();
  (window as any).G = G;
  (window as any).ui = ui;
  (window as any).unlockAll = () => unlockAll(true);
  (window as any).invalidate = invalidate;
  if (import.meta.env.DEV) Object.assign(window, { __loadShader: loadShader, __resolveSfx: resolveSfx }); // tools/e2e/shaders.mjs, audio.mjs
  // NGame._Notification(WM_CLOSE_REQUEST) → Quit: closing the tab saves settings, prefs, progress and the profile
  const saveOnHide = () => {
    if ($.vfs.restored) return;
    $.vfs.setUnloading(true);
    try { saveMetadata(); } catch (e) { console.warn('save on hide', e); }
  };
  window.addEventListener('pageshow', (e) => { if (e.persisted) $.vfs.setUnloading(false); });
  window.addEventListener('pagehide', saveOnHide);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveOnHide(); else $.vfs.setUnloading(false); });
  const qs = new URLSearchParams(location.search);
  if (qs.get('unlock') === 'all') unlockAll(true);
  if (qs.get('tutorials') === 'off') { G.SaveManager.Instance.SetFtuesEnabled(false); G.SaveManager.Instance.SettingsSave.SeenEaDisclaimer = true; }
}
// offline cache (production builds only; the dev server serves modules that must not be cached). Boot waits (briefly)
// for the worker to claim the page when no worker serves this build's asset tree yet: on a first visit, so the assets
// are fetched once, through it — cached, under the versioned URLs the CDN keeps — rather than once now and again by
// the worker on the next visit; and on the first load after the assets changed, so none come from the old worker's cache.
const swClaimed = !import.meta.env.PROD || !('serviceWorker' in navigator) ? null : (async () => {
  const sw = navigator.serviceWorker;
  // the registration, not the controller: a reload that bypasses the worker (shift-reload) has no controller
  const current = (await sw.getRegistration().catch(() => null))?.active?.scriptURL.endsWith(`a=${__ASSETS_ID__}`);
  await new Promise<void>((done) => {
    sw.addEventListener('controllerchange', () => done(), { once: true });
    sw.register(`./sw.js?v=${__BUILD_ID__}&a=${__ASSETS_ID__}`).catch(() => done());
    if (current) done(); else setTimeout(done, 3000);
  });
})();
initAnalytics();
window.addEventListener('error', (e) => reportError('uncaught', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => reportError('rejection', e.reason));
function tryOr<T>(f: () => T, d: T) { try { return f() ?? d; } catch { return d; } }
function safeGet(k: string) { try { return localStorage.getItem(k); } catch { return null; } }
boot().catch((e) => {
  console.error(e);
  reportError('boot', e);
  document.getElementById('app')!.innerHTML = `<pre class="fatal">${String(e?.stack ?? e)}</pre>`;
});
