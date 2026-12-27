type Send = (request: Record<string, unknown>) => void;
type Point = { x: number; y: number };

function modifiers(event: MouseEvent | KeyboardEvent) {
  return +event.altKey | (+event.ctrlKey << 1) | (+event.metaKey << 2) | (+event.shiftKey << 3);
}

export function bindBrowserPointer(canvas: HTMLCanvasElement, input: HTMLTextAreaElement, send: Send, dragTouch?: () => boolean) {
  let gesture: { id: number; start: Point; last: Point; scrollTouch: boolean; scrolling: boolean; button: string; clickCount: number } | undefined;
  let previous: { time: number; button: string; x: number; y: number } | undefined;
  // 位图分辨率与远端 CSS 视口独立，点击和滚动都以视口为准。
  function map(event: MouseEvent) {
    const rect = canvas.getBoundingClientRect();
    const width = Number(canvas.dataset.width);
    const height = Number(canvas.dataset.height);
    const scaleX = width / rect.width;
    const scaleY = height / rect.height;
    const point = {
      x: Math.max(0, Math.min(width - 1, (event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(height - 1, (event.clientY - rect.top) * scaleY)),
    };
    return { point, scaleX, scaleY };
  }

  function down(event: PointerEvent) {
    if (!event.isPrimary || event.button > 2) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const { point } = map(event);
    const touch = event.pointerType === "touch";
    const button = ["left", "middle", "right"][event.button];
    const clickCount = previous && event.timeStamp - previous.time < 450 && previous.button === button &&
      Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 5 ? 2 : 1;
    // 表单和项目列表用单指滚动，进入画布后直接拖动。一次手势中途不切换模式。
    const scrollTouch = touch && !dragTouch?.();
    gesture = { id: event.pointerId, start: point, last: point, scrollTouch, scrolling: false, button, clickCount };
    if (scrollTouch) return;
    if (!touch) input.focus({ preventScroll: true });
    send({ action: "mouse", type: "mousePressed", ...point, button, buttons: event.buttons, clickCount, modifiers: modifiers(event) });
  }

  function move(event: PointerEvent) {
    if (!event.isPrimary || (gesture && gesture.id !== event.pointerId)) return;
    const { point, scaleX, scaleY } = map(event);
    if (event.pointerType === "touch" && !gesture) return;
    if (gesture?.scrollTouch) {
      const { start, last } = gesture;
      if (!gesture.scrolling && Math.hypot((start.x - point.x) / scaleX, (start.y - point.y) / scaleY) < 6) return;
      gesture.scrolling = true;
      send({ action: "mouse", type: "mouseWheel", ...start, deltaX: last.x - point.x, deltaY: last.y - point.y });
    } else {
      send({ action: "mouse", type: "mouseMoved", ...point, button: gesture?.button ?? "none", buttons: event.buttons, modifiers: modifiers(event) });
    }
    if (gesture) gesture.last = point;
  }

  function release(event?: PointerEvent) {
    if (!gesture || (event && gesture.id !== event.pointerId)) return;
    const { scrollTouch, scrolling, button, clickCount, last } = gesture;
    gesture = undefined;
    const up = event?.type === "pointerup" ? event : undefined;
    previous = up && !scrolling && clickCount === 1 ? { time: up.timeStamp, button, x: up.clientX, y: up.clientY } : undefined;
    if (scrollTouch && (!up || scrolling)) return;
    const point = up ? map(up).point : last;
    const mouse = { action: "mouse", ...point, button, clickCount, modifiers: event ? modifiers(event) : 0 };
    if (scrollTouch) send({ ...mouse, type: "mousePressed", buttons: 1 });
    send({ ...mouse, type: "mouseReleased", buttons: 0 });
  }

  function wheel(event: WheelEvent) {
    event.preventDefault();
    const { point, scaleX, scaleY } = map(event);
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? canvas.clientHeight : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    send({ action: "mouse", type: "mouseWheel", ...point, deltaX: event.deltaX * scaleX * unit, deltaY: event.deltaY * scaleY * unit, modifiers: modifiers(event) });
  }

  const cancel = () => release();
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("lostpointercapture", release);
  canvas.addEventListener("wheel", wheel, { passive: false });
  window.addEventListener("blur", cancel);
  return () => {
    cancel();
    canvas.removeEventListener("pointerdown", down);
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", release);
    canvas.removeEventListener("lostpointercapture", release);
    canvas.removeEventListener("wheel", wheel);
    window.removeEventListener("blur", cancel);
  };
}

export function bindBrowserKeyboard(input: HTMLTextAreaElement, send: Send) {
  // 保留一个字符，让只发 input 事件的软键盘在空输入框也能退格。
  const anchor = "\u200b";
  input.value = anchor;
  let composing = false;
  const pressed = new Map<string, { key: string; code: string; keyCode: number }>();
  function key(event: KeyboardEvent) {
    event.stopPropagation();
    if (composing || event.isComposing || event.keyCode === 229 || event.key === "Dead" || event.key === "Unidentified") return;
    if (event.type === "keyup") {
      const prior = pressed.get(event.code);
      if (prior) send({ action: "key", type: "keyUp", ...prior, modifiers: modifiers(event) });
      pressed.delete(event.code);
      if (event.key === "Escape") input.blur();
      return;
    }
    // 浏览器负责读取本机粘贴内容，避免远端同时执行粘贴快捷键。
    if ((event.metaKey || event.ctrlKey) && event.code === "KeyV") return;
    event.preventDefault();
    const info = { key: event.key, code: event.code, keyCode: event.keyCode };
    pressed.set(event.code, info);
    const text = event.ctrlKey || event.metaKey ? undefined : event.key === "Enter" ? "\r" : event.key.length === 1 ? event.key : undefined;
    send({ action: "key", type: "keyDown", ...info, modifiers: modifiers(event), text });
  }
  function reset() {
    for (const info of pressed.values()) send({ action: "key", type: "keyUp", ...info, modifiers: 0 });
    pressed.clear();
    composing = false;
    input.value = anchor;
  }
  function commit(event?: Event) {
    if (composing) return;
    const type = (event as InputEvent | undefined)?.inputType;
    const text = input.value.replace(/^\u200b/, "");
    input.value = anchor;
    if (type === "deleteContentBackward" || type === "insertLineBreak" || type === "insertParagraph") {
      const key = type === "deleteContentBackward" ? "Backspace" : "Enter";
      const info = { action: "key", key, code: key, keyCode: key === "Enter" ? 13 : 8, modifiers: 0 };
      send({ ...info, type: "keyDown", text: key === "Enter" ? "\r" : undefined });
      send({ ...info, type: "keyUp" });
    } else if (text) send({ action: "text", text });
  }
  const start = () => { composing = true; };
  const end = () => { composing = false; commit(); };
  input.addEventListener("keydown", key);
  input.addEventListener("keyup", key);
  input.addEventListener("compositionstart", start);
  input.addEventListener("compositionend", end);
  input.addEventListener("input", commit);
  input.addEventListener("blur", reset);
  window.addEventListener("blur", reset);
  return () => {
    reset();
    input.removeEventListener("keydown", key);
    input.removeEventListener("keyup", key);
    input.removeEventListener("compositionstart", start);
    input.removeEventListener("compositionend", end);
    input.removeEventListener("input", commit);
    input.removeEventListener("blur", reset);
    window.removeEventListener("blur", reset);
  };
}
