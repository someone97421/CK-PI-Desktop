import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// 用实际组件的事件处理函数，模拟麦克风和渲染，不依赖系统输入法或音频设备。
const source = await readFile(new URL("../src/features/chat/composer/VoiceRecorder.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

function mount({ hasAudio = true, failOnce = false } = {}) {
  const input = { closest: () => null };
  const handlers = {};
  const listen = (name, fn) => { handlers[name] = fn; };
  input.addEventListener = listen;
  const calls = [];
  const hooks = [];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useLayoutEffect: fn => fn(), useCallback: fn => fn, useEffectEvent: fn => fn,
      useRef: current => hooks[cursor++] ??= { current },
      useState(initial) {
        const i = cursor++;
        if (!(i in hooks)) hooks[i] = initial;
        return [hooks[i], next => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-i18next": { useTranslation: () => ({ i18n: { language: "zh" } }) },
    "./voice-shortcut": { rightAltRecordingEnabled: () => true },
    "./voice-capture": { captureVoice(delay, progress, fail) {
      calls.push(delay);
      handlers.interrupt = fail;
      const wave = { seconds: 3, peaks: [0.5] };
      if (hasAudio) progress(wave);
      return {
        hasAudio, close: () => calls.push("close"),
        finish() {
          calls.push("finish");
          if (failOnce) { failOnce = false; throw new Error("WAV"); }
          return hasAudio ? { ...wave, file: new File([], "voice.wav") } : undefined;
        },
      };
    } },
  };
  const exports = {};
  runInNewContext(compiled, {
    exports, require: id => modules[id] ?? {}, navigator: { mediaDevices: { getUserMedia: assert.fail } },
    window: { addEventListener: listen, AudioContext: class {}, AudioWorkletNode: class {} },
    document: { activeElement: input, addEventListener: listen },
  });
  const recorder = exports.VoiceRecorder({ editor: { current: input }, enabled: true, onConfirm: assert.fail });
  function render() {
    cursor = 0;
    const nodes = [];
    function visit(node) {
      if (!node?.props) return;
      nodes.push(node);
      [node.props.children].flat().forEach(visit);
    }
    visit(recorder.type(recorder.props));
    return type => nodes.find(n => n.type === type)?.props;
  }
  const key = (code, extra) => {
    const event = { code, key: code, target: input, altKey: true, preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; }, ...extra };
    handlers.keydown(event);
    return event;
  };
  render();
  key("AltRight");
  return { calls, handlers, key, render, release: () => handlers.keyup({ code: "AltRight", preventDefault() {} }) };
}

test("右 Alt 正常松手、按到其他键、输入法介入及失焦都只生成一次预览", () => {
  for (const interrupt of [() => {}, r => r.key("ShiftLeft"), r => r.handlers.compositionstart(), r => r.handlers.blur()]) {
    const r = mount();
    interrupt(r);
    r.release();
    assert.ok(r.render()("audio"));
    assert.deepEqual(r.calls, [200, "finish"]);
  }
});

test("Alt+Enter 在首帧前放行，已有音频只结束录音，不发送草稿", () => {
  for (const hasAudio of [false, true]) {
    const r = mount({ hasAudio });
    const event = r.key("Enter");
    assert.equal(!!event.prevented && !!event.stopped, hasAudio);
    r.release();
    assert.equal(!!r.render()("audio"), hasAudio);
    assert.deepEqual(r.calls, [200, hasAudio ? "finish" : "close"]);
    if (hasAudio) assert.ok(r.key("Enter", { repeat: true }).stopped);
  }
});

test("Esc 明确取消，后续松手不恢复录音", () => {
  const r = mount();
  assert.ok(r.key("Escape").stopped);
  r.release();
  assert.deepEqual(r.calls, [200, "close"]);
  assert.equal(r.render()("audio"), undefined);
});

test("设备中断保留已录音频，封装失败可重试且不重新采集", () => {
  const partial = mount();
  partial.handlers.interrupt();
  assert.ok(partial.render()("audio"));
  const r = mount({ failOnce: true });
  r.release();
  const retry = r.render()("button");
  assert.equal(retry.children, "重试");
  r.key("AltRight");
  retry.onClick();
  assert.ok(r.render()("audio"));
  assert.deepEqual(r.calls, [200, "finish", "finish"]);
});
