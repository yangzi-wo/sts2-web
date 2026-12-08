import type { Application } from 'pixi.js';

const auxApps = new Set<{ app: Application; restore: () => void }>();
let reclaimTimer: any = null;

function ensureReclaimLoop() {
  if (reclaimTimer) return;
  reclaimTimer = setInterval(() => {
    for (const entry of auxApps) {
      const { app, restore } = entry;
      const gl = (app.renderer as any).gl as WebGLRenderingContext | undefined;
      if (gl?.isContextLost?.()) continue;
      if (!app.canvas.isConnected) {
        if (app.renderer.width > 2 || app.renderer.height > 2) {
          app.renderer.resize(1, 1);
        }
      } else {
        restore();
      }
    }
  }, 1500);
}

/** Protect auxiliary WebGL renderers against context loss and shrink offscreen framebuffers when detached. */
export function suspendWhenDetached(a: Application, restore: () => void) {
  const renderer = a.renderer;
  if (!('gl' in renderer)) return;
  const gl = renderer.gl, canvas = a.canvas;
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    queueMicrotask(() => {
      if (canvas.isConnected) {
        restore();
        a.render();
      }
    });
  });
  // Drawing on a lost context can cache invalid shader programs in Pixi.
  renderer.render = new Proxy(renderer.render, {
    apply(render, self, args) {
      if (gl.isContextLost()) return;
      if (canvas.isConnected && (renderer.width <= 2 || renderer.height <= 2)) restore();
      return Reflect.apply(render, self, args);
    },
  });
  auxApps.add({ app: a, restore });
  ensureReclaimLoop();
}
