import type { Application } from 'pixi.js';

/** Protect auxiliary WebGL renderers against context loss and skip drawing while lost. */
export function suspendWhenDetached(a: Application) {
  const renderer = a.renderer;
  if (!('gl' in renderer)) return;
  const gl = renderer.gl, canvas = a.canvas;
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    // Some layers only render on demand; repaint them after Pixi has rebuilt its GL resources.
    queueMicrotask(() => { if (canvas.isConnected) a.render(); });
  });
  // Drawing on a lost context can cache invalid shader programs in Pixi.
  renderer.render = new Proxy(renderer.render, {
    apply(render, self, args) { if (!gl.isContextLost()) return Reflect.apply(render, self, args); },
  });
}
