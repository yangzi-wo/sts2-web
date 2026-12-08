/** Start phones and tablets conservatively; iPadOS can advertise a desktop Mac user agent. */
export const mobileRendering = /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Cap every full-screen canvas, including effects that use their own Pixi renderer. */
export const renderResolution = () => Math.min(window.devicePixelRatio, mobileRendering ? 1 : 2);

/** Auxiliary overlay/VFX canvases use 1x resolution to keep GPU memory bounded across long runs. */
export const auxResolution = () => 1;
