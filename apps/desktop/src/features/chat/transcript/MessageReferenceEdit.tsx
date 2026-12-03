import { useLayoutEffect, useRef } from "react";
import { pluginReferenceSpans } from "@pi-desktop/plugin-sdk";
import { paintEditorValue, readEditorValue, setEditorCaret } from "../composer/editor";
import { createPluginMark, reservePluginMarkToken } from "../composer/plugins/plugin-marks";

export function MessageReferenceEdit({ seed, sessionId, label, removeLabel, disabled, onChange, onCancel, onSubmit }: {
  seed: string;
  sessionId: string;
  label: string;
  removeLabel: (name: string) => string;
  disabled: boolean;
  onChange: (text: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const editor = useRef<HTMLDivElement>(null);
  const sendByToken = useRef(new Map<string, string>());
  const latest = useRef({ removeLabel, onChange });
  latest.current = { removeLabel, onChange };

  useLayoutEffect(() => {
    const element = editor.current;
    if (!element) return;
    const tokens = sendByToken.current;
    tokens.clear();
    const references = new Map<string, ReturnType<typeof createPluginMark>>();
    const used = new Set(seed);
    let cursor = 0;
    let text = "";
    for (const { start, end, reference } of pluginReferenceSpans(seed)) {
      const send = seed.slice(start, end);
      const token = reservePluginMarkToken(used);
      if (!token) break;
      const chip = createPluginMark({ pluginId: reference.pluginId, label: reference.label, send }, sessionId, token);
      references.set(chip.token, chip);
      tokens.set(chip.token, send);
      text += seed.slice(cursor, start) + chip.token;
      cursor = end;
    }
    text += seed.slice(cursor);
    const remove = (token: string) => {
      if (!element.isContentEditable) return;
      element.querySelector(`[data-token="${token}"]`)?.remove();
      latest.current.onChange(serializeEdit(element, tokens));
    };
    const noop = () => {};
    paintEditorValue(element, text, references, (chip) => latest.current.removeLabel(chip.name), remove, noop, noop, noop);
    element.focus();
    setEditorCaret(element, text.length);
  }, [seed, sessionId]);

  return <div ref={editor} className="message-edit-input selectable" role="textbox" aria-multiline="true"
    aria-label={label} aria-disabled={disabled} contentEditable={disabled ? false : "plaintext-only"} spellCheck={false}
    onInput={(event) => onChange(serializeEdit(event.currentTarget, sendByToken.current))}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") onCancel();
      else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        onSubmit();
      }
    }} />;
}

function serializeEdit(element: HTMLElement, tokens: ReadonlyMap<string, string>): string {
  return Array.from(readEditorValue(element), (character) => tokens.get(character) ?? character).join("");
}
