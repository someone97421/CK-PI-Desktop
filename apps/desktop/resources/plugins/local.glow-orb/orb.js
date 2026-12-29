import { splitOrb } from './split.js';

const colors = ['pink', 'purple', 'blue'];
function span(name, parent) {
  const node = document.createElement('span');
  node.className = name;
  parent.append(node);
  return node;
}

// 面板与插槽共用同一份动画，调整参数时不重建 DOM 或重置分身轮次。
export function createOrb({ size, interactive, label }) {
  const element = document.createElement(interactive ? 'button' : 'span');
  element.style.width = element.style.height = `${size}px`;
  if (interactive) {
    element.type = 'button';
    element.className = 'home-orb';
    element.setAttribute('aria-label', label);
    element.onmousedown = event => event.preventDefault();
  } else {
    element.style.display = 'block';
    element.setAttribute('aria-hidden', 'true');
  }
  const field = span('startup-orb-field', element);
  field.style.width = field.style.height = '100%';
  const body = span('startup-orb-body', field);
  body.style.scale = size / 100;
  const lights = new Map();
  function light(parent, key, hues) {
    const node = span('startup-orb-light', parent);
    for (const color of hues) span(`orb-plume ${color}`, node);
    node.append(document.createElement('i'));
    lights.set(key, node);
    return node;
  }
  light(body, 'mainHue', colors);
  if (interactive) {
    for (const color of colors) {
      const agent = span('orb-agent', element);
      agent.setAttribute('aria-hidden', 'true');
      light(agent, `${color}Hue`, [color]).style.scale = size / 100;
    }
  }

  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let round = 0, speed = 1, active = false, enabled = false;
  let animations = [];
  function follow({ clientX, clientY }) {
    const rect = field.getBoundingClientRect();
    const x = clientX - rect.left - rect.width / 2;
    const y = clientY - rect.top - rect.height / 2;
    const distance = Math.max(90, rect.width / 2, Math.hypot(x, y));
    field.style.setProperty('--gaze-x', `${x / distance * 11}px`);
    field.style.setProperty('--gaze-y', `${y / distance * 11}px`);
  }
  function reset() {
    field.style.removeProperty('--gaze-x');
    field.style.removeProperty('--gaze-y');
  }
  function playback() {
    const play = enabled && !motion.matches;
    field.dataset.paused = String(!play);
    if (interactive) element.disabled = motion.matches;
    if (active === play) return;
    active = play;
    if (play) {
      window.addEventListener('pointermove', follow, true);
      document.documentElement.addEventListener('pointerleave', reset);
      window.addEventListener('pointercancel', reset, true);
    } else {
      window.removeEventListener('pointermove', follow, true);
      document.documentElement.removeEventListener('pointerleave', reset);
      window.removeEventListener('pointercancel', reset, true);
      reset();
      animations.forEach(animation => animation.cancel());
      animations = [];
    }
  }
  motion.addEventListener('change', playback);
  if (interactive) element.onclick = () => {
    if (!active || animations.some(animation => animation.playState === 'running')) return;
    animations = splitOrb(element, round++);
    for (const animation of animations) animation.playbackRate = speed;
  };
  return {
    element,
    update(settings, playing) {
      speed = settings.speed > 0 ? settings.speed : 1;
      for (const animation of animations) animation.updatePlaybackRate(speed);
      element.style.setProperty('--orb-speed', String(speed));
      // 以主体直径 76px 为起点；100% 对应 V7.2 的 104px 光雾范围。
      element.style.setProperty('--orb-inset', `${10 - 14 * ((settings.spread ?? 100) / 100)}px`);
      for (const [key, node] of lights) node.style.setProperty('--orb-hue', `${settings[key] ?? 0}deg`);
      enabled = playing;
      playback();
    },
    dispose() {
      enabled = false;
      playback();
      motion.removeEventListener('change', playback);
      element.remove();
    },
  };
}
