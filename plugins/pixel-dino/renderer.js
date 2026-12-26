export function onLoad(pi) {
  pi.slots.register({
    slot: 'homeMascot',
    id: 'pixel-awo',
    label: document.documentElement.lang.startsWith('en') ? 'Pixel Dino · Awo' : '像素小恐龙 · 嗷呜',
    load: async () => (await import('./mascot.js')).default,
  });
}
