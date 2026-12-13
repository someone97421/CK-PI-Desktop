import { COMPUTER_MAX_STEPS_LIMIT } from "@pi-desktop/shared";
import { Type } from "typebox";

export const computerUseParameters = {
  instruction: Type.String({ minLength: 1, maxLength: 4000, description: "要完成的具体任务。" }),
  maxSteps: Type.Optional(Type.Integer({
    minimum: 1,
    maximum: COMPUTER_MAX_STEPS_LIMIT,
    description: "本次操作的步数上限，仍受授权预算约束。",
  })),
  observeOnly: Type.Optional(Type.Boolean({
    description: "只返回当前窗口和可访问控件数量等概况，不执行操作。",
  })),
};

export const computerUseDescription = [
  "将一项明确的桌面操作交给单独配置的电脑操作模型。",
  "它能在允许操作的窗口间切换，与电脑操作插件相互独立。",
  "用户指定操作方式时遵循其选择，不要让两套工具同时操作桌面。",
].join("");
