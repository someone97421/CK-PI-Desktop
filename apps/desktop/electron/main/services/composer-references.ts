import { randomUUID } from "node:crypto";
import { PLUGIN_REFERENCE_OFFER, type PluginReferenceAnswer, type PluginReferenceOffer } from "@pi-desktop/shared";

type InsertResult = { inserted: number };

export function createComposerReferenceRelay(send: (channel: string, payload: unknown) => void) {
  const pending = new Map<string, (answer: PluginReferenceAnswer) => void>();
  return {
    insert(input: Omit<PluginReferenceOffer, "requestId" | "expiresAt">): Promise<InsertResult> {
      const requestId = randomUUID();
      const expiresAt = Date.now() + 2_000;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(Object.assign(new Error("the composer did not answer in time"), { code: "COMPOSER_TIMEOUT" }));
        }, 2_000);
        pending.set(requestId, (answer) => {
          clearTimeout(timer);
          if ("code" in answer) reject(Object.assign(new Error(answer.message), { code: answer.code }));
          else resolve({ inserted: answer.inserted });
        });
        try {
          send(PLUGIN_REFERENCE_OFFER, { ...input, requestId, expiresAt });
        } catch (error) {
          pending.delete(requestId);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    settle(answer: PluginReferenceAnswer): boolean {
      const reply = pending.get(answer.requestId);
      if (!reply) return false;
      pending.delete(answer.requestId);
      reply(answer);
      return true;
    },
  };
}
