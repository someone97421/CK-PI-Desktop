// 开屏、首页、分身和插件面板共用 100px 基准坐标；只旋转光雾的色相，不改变眼睛。
export const styles = `
.home-orb {
  position: relative; display: block; padding: 0; border: 0; border-radius: 50%;
  background: transparent; appearance: none; cursor: pointer;
}
.home-orb:disabled { cursor: default; }
.home-orb:focus-visible { outline: 2px solid var(--ds-focus, #a277eb); }
.startup-orb-field { display: grid; place-content: center; pointer-events: none; }
.startup-orb-body {
  position: relative; display: grid; place-items: center; width: 76px; height: 76px;
  translate: calc(var(--gaze-x, 0px) * 0.45) calc(var(--gaze-y, 0px) * 0.45);
  transition: translate 360ms ease-out;
  animation: startup-orb-float calc(3.2s / var(--orb-speed)) ease-in-out infinite;
}
.startup-orb-light {
  position: absolute; inset: -10px;
  filter: blur(4.8px) drop-shadow(0 0 8px #bf79fa47) hue-rotate(var(--orb-hue));
  --orb-outline: path("M46 4 C60 3 70 15 77 26 C85 39 85 49 80 63 C75 77 62 84 47 83 C31 82 18 77 13 62 C8 47 11 34 19 24 C27 14 33 5 46 4 Z");
}
.orb-plume {
  position: absolute; inset: 0; mix-blend-mode: screen;
  --tempo: calc(1 / var(--orb-speed));
  animation: startup-orb-turn calc(var(--turn) / var(--orb-speed)) linear var(--phase) infinite,
    startup-orb-drift calc(var(--drift) * var(--tempo)) ease-in-out var(--phase) infinite;
  animation-composition: add, replace;
}
.orb-plume::before, .orb-plume::after { content: ''; position: absolute; }
.orb-plume::before {
  inset: 0; background: currentColor; clip-path: var(--orb-outline);
  animation: startup-orb-flow calc(var(--flow) * var(--tempo)) ease-in-out var(--phase) infinite var(--direction, normal);
}
.orb-plume::after {
  inset: var(--orb-inset); opacity: 0.3;
  background: radial-gradient(ellipse 24% 27% at 57% 28%, currentColor 8%, 49%, transparent),
    radial-gradient(ellipse 22% 23% at 32% 65%, currentColor, 45%, transparent);
  animation: startup-orb-haze calc(var(--drift) * var(--tempo)) ease-in-out var(--phase) infinite;
}
.orb-plume.pink { color: #f74291; --flow: 5.7s; --turn: 6.4s; --drift: 3.7s; --phase: -0.4s; rotate: -68deg; }
.orb-plume.purple {
  color: #842ddd; --flow: 7.3s; --turn: 9.1s; --drift: 4.9s; --phase: -2.3s;
  rotate: 176deg; --direction: reverse; animation-direction: reverse, normal;
}
.orb-plume.blue { color: #438aed; --flow: 6.1s; --turn: 7.6s; --drift: 4.3s; --phase: -1.1s; rotate: 104deg; }
.startup-orb-light > i {
  position: absolute; inset: 0; z-index: 1; clip-path: var(--orb-outline);
  background: radial-gradient(ellipse 47% 44%, currentColor 4%, transparent 93%); color: #ffbcec;
  animation: startup-orb-core calc(6.4s / var(--orb-speed)) ease-in-out infinite;
}
.startup-orb-body::after {
  content: ''; z-index: 1; width: 7px; height: 12px; border-radius: 99px;
  color: #24142f; box-shadow: -8px 0, 8px 0;
  translate: var(--gaze-x, 0px) var(--gaze-y, 0px); transition: translate 130ms ease-out;
  animation: startup-orb-blink calc(3.8s / var(--orb-speed)) ease-in-out infinite;
}
.orb-agent {
  position: absolute; inset: 0; opacity: 0; pointer-events: none; display: none; place-content: center;
}
.orb-agent .startup-orb-light {
  position: relative; inset: auto; width: 96px; height: 96px;
  filter: blur(5px) hue-rotate(var(--orb-hue));
}
.orb-agent .orb-plume { --tempo: calc(0.39 / var(--orb-speed)); }
.orb-agent::after {
  content: ''; position: absolute; inset: 0;
  background: radial-gradient(ellipse 3.8% 6.5% at 42% 50%, currentColor 85%, transparent),
    radial-gradient(ellipse 3.8% 6.5% at 58% 50%, currentColor 85%, transparent);
}
.startup-orb-field[data-paused=true] :is(.startup-orb-body,.orb-plume,.startup-orb-light > i),
.startup-orb-field[data-paused=true] .startup-orb-body::after,
.startup-orb-field[data-paused=true] .orb-plume::before,
.startup-orb-field[data-paused=true] .orb-plume::after { animation-play-state: paused; }
@media (prefers-reduced-motion: reduce) {
  .startup-orb-body, .startup-orb-body::after, .startup-orb-light .orb-plume,
  .orb-plume::before, .orb-plume::after, .startup-orb-light > i {
    animation: none; translate: none; transition: none;
  }
}
@keyframes startup-orb-haze {
  0%, 100% { transform: rotate(-18deg) scale(0.84); opacity: 0.21; }
  43% { transform: rotate(-6deg) scale(1, 1.05); opacity: 0.51; }
  74% { transform: rotate(11deg) scale(1.1, 1.13); opacity: 0.25; }
}
@keyframes startup-orb-drift {
  0%, 100% { transform: translate(-2px, 2px) scale(0.98); opacity: 0.8; }
  38% { transform: translate(2px, -3px) scale(1.02, 1.05); opacity: 1; }
  71% { transform: translate(3px, 1px) scale(1.04, 0.98); opacity: 0.93; }
}
@keyframes startup-orb-core {
  0%, 100% { color: #c7baff; transform: translate(3px, 3px); }
  44% { color: #ffb6df; transform: translate(-3px, -4px); }
  72% { color: #e7b8ff; transform: translate(-4px, 2px); }
}
@keyframes startup-orb-float {
  0%, 100% { transform: translateY(2px); }
  50% { transform: translateY(-3px); }
}
@keyframes startup-orb-turn {
  0% { rotate: 0deg; }
  23% { rotate: 72deg; }
  51% { rotate: 198deg; }
  76% { rotate: 267deg; }
  100% { rotate: 360deg; }
}
@keyframes startup-orb-flow {
  0%, 100% { clip-path: var(--orb-outline); }
  24% { clip-path: path("M48 11 C62 11 79 13 85 28 C91 43 82 53 77 64 C71 77 61 85 45 85 C29 85 20 76 15 64 C9 50 8 37 16 26 C24 15 34 11 48 11 Z"); }
  55% { clip-path: path("M51 5 C66 6 69 19 77 29 C85 39 89 53 81 66 C73 79 57 81 44 80 C30 79 15 75 11 62 C7 49 11 36 17 27 C24 16 35 4 51 5 Z"); }
  79% { clip-path: path("M43 9 C57 10 72 13 79 27 C86 41 84 51 80 63 C75 78 63 83 48 84 C32 85 22 80 16 66 C10 52 4 38 11 24 C18 10 29 8 43 9 Z"); }
}
@keyframes startup-orb-blink {
  0%, 31%, 36%, 100% { transform: scaleY(1); }
  33% { transform: scaleY(0.12); }
}
`;
