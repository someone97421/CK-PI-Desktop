function invalid(): never {
  throw new Error("无效的浏览器远控请求");
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : invalid();
}

function integer(value: unknown, max = 0x7fffffff): number {
  const n = number(value);
  return Number.isInteger(n) && n >= 0 && n <= max ? n : invalid();
}

function string(value: unknown): string {
  return typeof value === "string" ? value : invalid();
}

function required(value: unknown): string {
  return string(value).trim() || invalid();
}

/** 只从协议字段构造操作，不接收调用方提供的 CDP 命令或额外参数。 */
export function parseRemoteBrowserRequest(request: unknown) {
  if (!request || typeof request !== "object" || Array.isArray(request)) invalid();
  const r = request as Record<string, unknown>;
  const { action, type } = r;
  switch (action) {
    case "start":
      return {
        action, tabId: r.tabId === undefined ? undefined : required(r.tabId),
        location: r.location === undefined ? undefined : string(r.location).trim(),
        width: integer(r.width) || invalid(), height: integer(r.height) || invalid(),
      } as const;
    case "stop": case "next": case "back": case "forward": case "reload": case "stopLoading":
      return { action } as const;
    case "navigate":
      return { action, url: required(r.url) } as const;
    case "text":
      return { action, method: "Input.insertText", params: { text: string(r.text) } } as const;
    case "key": {
      if (type !== "keyDown" && type !== "keyUp") invalid();
      return { action, method: "Input.dispatchKeyEvent", params: {
        type, key: string(r.key), code: string(r.code), windowsVirtualKeyCode: integer(r.keyCode),
        modifiers: integer(r.modifiers, 15), ...(r.text === undefined ? {} : { text: string(r.text) }),
      } } as const;
    }
    case "mouse": {
      if (type !== "mouseMoved" && type !== "mousePressed" && type !== "mouseReleased" && type !== "mouseWheel") invalid();
      const button = r.button === undefined ? "none" : r.button;
      if (button !== "left" && button !== "middle" && button !== "right" && button !== "none") invalid();
      return { action, method: "Input.dispatchMouseEvent", params: {
        type, x: number(r.x), y: number(r.y), button,
        ...(r.buttons === undefined ? {} : { buttons: integer(r.buttons, 31) }),
        ...(r.clickCount === undefined ? {} : { clickCount: integer(r.clickCount) }),
        ...(r.modifiers === undefined ? {} : { modifiers: integer(r.modifiers, 15) }),
        ...(type === "mouseWheel" ? {
          deltaX: r.deltaX === undefined ? 0 : number(r.deltaX),
          deltaY: r.deltaY === undefined ? 0 : number(r.deltaY),
        } : {}),
      } } as const;
    }
    default: invalid();
  }
}
