import { expect, it, vi } from "vitest";
import { RuntimeService, type RuntimeServiceOptions } from "./runtime-service.js";

const request = {
  sessionId: "s1", content: "看图", effectivePermissionMode: "ask" as const,
  principal: { subject: "owner", roles: ["owner" as const], pairedDevice: true },
  attachments: [{ path: "a.png", name: "a.png", kind: "image" as const }],
};

function fixture(prepareAttachments?: RuntimeServiceOptions["prepareAttachments"]) {
  const rpc = vi.fn((method: string, _params?: unknown) => {
    if (method === "session.get") return { session: { id: "s1" } };
    if (method === "agent.steeringContext") return { supportsVision: false };
    return { turnId: "t1", accepted: true };
  });
  const link = {
    async call<T>(method: string, params?: unknown) { return rpc(method, params) as T; },
    isAvailable: () => true, onNotification: () => () => {}, onExit: () => () => {},
    setProjectInstructionRoot() {}, clearProjectInstructionRoot() {}, clearVendorAuthBindings() {},
  };
  const service = new RuntimeService({
    prepareAttachments, getHost: () => link, getSidecar: () => link, log() {},
    launch: { async resolve(sessionId) {
      return { providerId: "p", modelId: "m", projectPath: "/workspace", sidecarParams: {
        sessionId, mode: "agent", provider: { id: "p", name: "p", modelId: "m", apiKey: "", supportsVision: true,
          supportsReasoning: false, supportedThinkingLevels: ["off"] },
      } };
    } },
  });
  return { service, rpc };
}

it("未注入附件处理时仍在开回合前拒绝附件", async () => {
  const { service, rpc } = fixture();
  await expect(service.prompt(request)).rejects.toMatchObject({ errorCode: "INVALID_ARGUMENT" });
  expect(rpc).not.toHaveBeenCalled();
});

it("首条消息和追问分离历史引用与模型输入，追问按当前回合能力处理", async () => {
  const messages = [{ kind: "image" as const, ref: "blob", name: "a.png" }];
  const attachments = [{ ...request.attachments[0], data: "YQ==" }];
  const { service, rpc } = fixture(async ({ capabilities }) => ({ messages,
    content: capabilities.supportsVision ? "看图" : "看图 @a.png",
    attachments: capabilities.supportsVision ? attachments : [],
  }));
  const { turnId } = await service.prompt(request);
  const message = expect.objectContaining({ content: "看图", attachments: messages });
  expect(rpc).toHaveBeenCalledWith("session.appendMessage", expect.objectContaining({ message }));
  expect(rpc).toHaveBeenCalledWith("agent.prompt", expect.objectContaining({ attachments, content: "看图" }));
  await expect(service.steer({ ...request, turnId })).resolves.toEqual({ accepted: true });
  expect(rpc).toHaveBeenCalledWith("agent.steer", expect.objectContaining({ message, content: "看图 @a.png", attachments: [] }));
});

it("准备失败结束已认领回合，不写历史也不发送", async () => {
  const { service, rpc } = fixture(async () => { throw new Error("附件已删除"); });
  await expect(service.prompt(request)).rejects.toThrow("附件已删除");
  expect(service.activeTurnId("s1")).toBeFalsy();
  const methods = rpc.mock.calls.map(([method]) => method);
  expect(methods).toContain("session.endTurn");
  expect(methods).not.toContain("session.appendMessage");
  expect(methods).not.toContain("agent.prompt");
});
