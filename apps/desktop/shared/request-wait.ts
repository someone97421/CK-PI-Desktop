export type RequestWaitReason =
  | "checking" | "subagents" | "reports" | "commands" | "both"
  | "subagentCheckFailed" | "commandCheckFailed" | "checkFailed" | "settlementFailed";

export type RequestWait = { reason: RequestWaitReason; since: number };
