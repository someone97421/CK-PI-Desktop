export function onLoad(pi) {
  pi.slots.register({
    slot: 'homeMascot', id: 'fluff',
    label: document.documentElement.lang.startsWith('en') ? 'Voxel Plush · Awo' : '3D 像素毛绒龙 · 嗷呜',
    load: async () => (await import('./mascot.js')).default,
  });
}
