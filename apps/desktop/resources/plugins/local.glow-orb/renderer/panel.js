const bridge = window.pluginBridge;
const root = document.documentElement;
const preview = document.querySelector('#preview');
const status = document.querySelector('#status');
const reset = document.querySelector('#reset');
const save = document.querySelector('#save');
const copy = {
  title: ['粉紫小光团', 'Glow Orb'], split: ['点击光团分身', 'Click the orb to split'],
  motion: ['动效', 'Motion'], hue: ['色相偏移', 'Hue shift'],
  speed: ['动画速度', 'Speed'], spread: ['外扩距离', 'Spread'],
  mainHue: ['主圈', 'Main ring'], pinkHue: ['粉球', 'Pink orb'],
  purpleHue: ['紫球', 'Purple orb'], blueHue: ['蓝球', 'Blue orb'],
  reset: ['恢复默认', 'Reset to defaults'], save: ['保存', 'Save'],
  loading: ['读取中…', 'Loading…'], saving: ['保存中…', 'Saving…'],
  saved: ['已保存', 'Saved'], dirty: ['未保存', 'Unsaved changes'],
  offline: ['仅预览，未连接宿主', 'Preview only · No host'],
  loadError: ['读取失败，请重新打开面板', 'Load failed. Reopen the panel.'],
  saveError: ['保存失败，请重试', 'Save failed. Try again.'],
  previewError: ['光团预览加载失败', 'Orb preview unavailable'],
};
const text = key => copy[key][root.lang === 'zh-CN' ? 0 : 1];
const inputs = [...document.querySelectorAll('input[type=range]')];
let orb;
let phase = bridge?.invoke ? 'loading' : 'offline';
let saved = {};
const values = () => Object.fromEntries(inputs.map(input => [input.id, input.valueAsNumber]));
let draft = values();

function render() {
  const busy = phase === 'loading' || phase === 'saving';
  const dirty = inputs.some(({ id }) => draft[id] !== saved[id]);
  const message = phase || (dirty ? 'dirty' : '');
  status.textContent = message ? text(message) : '';
  status.toggleAttribute('data-error', phase.endsWith('Error'));
  save.disabled = busy || !dirty || phase === 'offline' || phase === 'loadError';
  reset.disabled = busy || inputs.every(input => draft[input.id] === Number(input.defaultValue));
  for (const input of inputs) {
    input.disabled = busy;
    const value = draft[input.id];
    const row = input.parentElement;
    const display = input.id === 'speed' ? `${value.toFixed(2)}×`
      : input.id === 'spread' ? `${value}%` : `${value > 0 ? '+' : ''}${value}°`;
    row.querySelector('output').value = display;
    input.setAttribute('aria-valuetext', display);
    if (row.dataset.hue) {
      const base = Number(row.dataset.hue);
      row.style.setProperty('--base', base);
      row.style.setProperty('--tone', base + value);
    } else {
      input.style.setProperty('--fill', `${100 * (value - input.min) / (input.max - input.min)}%`);
    }
  }
  orb?.update(draft, true);
}

function readDraft() {
  draft = values();
  if (phase === 'saveError' || phase === 'saved') phase = '';
  render();
}
for (const input of inputs) input.addEventListener('input', readDraft);
reset.addEventListener('click', () => {
  for (const input of inputs) input.value = input.defaultValue;
  readDraft();
});
save.addEventListener('click', async () => {
  phase = 'saving';
  render();
  try {
    await bridge.invoke('orb.save', draft);
    saved = draft;
    phase = 'saved';
  } catch (error) {
    console.error(error);
    phase = 'saveError';
  }
  render();
});

function appearance({ base, locale }) {
  if (base) root.dataset.base = base;
  if (locale) root.lang = locale.startsWith('zh') ? 'zh-CN' : 'en';
  document.title = text('title');
  for (const node of document.querySelectorAll('[data-text]')) node.textContent = text(node.dataset.text);
  orb?.element.setAttribute('aria-label', text('split'));
  render();
}
appearance({ locale: navigator.language });
bridge?.on?.('appearance:changed', appearance);
if (bridge?.invoke) {
  bridge.invoke('app.getAppearance').then(appearance).catch(console.warn);
  bridge.invoke('plugin.getSettings').then(settings => {
    for (const input of inputs) input.value = settings[input.id] ?? input.defaultValue;
    phase = '';
    draft = values();
    saved = draft;
    render();
  }).catch(error => {
    console.error(error);
    phase = 'loadError';
    render();
  });
}
import('./preview.js').then(({ mountPreview }) => {
  orb = mountPreview(preview, text('split'));
  orb.update(draft, true);
}).catch(error => {
  console.error(error);
  const notice = document.createElement('p');
  notice.dataset.text = 'previewError';
  notice.dataset.error = '';
  notice.textContent = text('previewError');
  preview.replaceChildren(notice);
});
