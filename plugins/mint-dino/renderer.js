export function onLoad(pi) {
  pi.slots.register({
    slot: "homeMascot",
    id: "awo",
    label: document.documentElement.lang.startsWith("en") ? "Mint Dino · Awo" : "薄荷龙 · 嗷呜",
    load: async () => (await import("./mascot.js")).default,
  });
}
