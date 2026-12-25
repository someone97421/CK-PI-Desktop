import assert from "node:assert/strict";
import { test } from "vitest";
import { en, flattenCatalog, zhCN } from "../src/index.ts";

const english = flattenCatalog(en);
const chinese = flattenCatalog(zhCN);

test("shell status and crash copy stay user-facing", () => {
  assert.equal(english["app.tagline"], "Local AI assistant");
  assert.equal(
    english["app.uiCrashed"],
    "Something went wrong with the interface",
  );
  assert.equal(english["status.hostOk"], "Connected");
  assert.equal(english["status.degraded"], "Limited");
  assert.equal(english["status.fatal"], "Can't reach the local service");
  assert.equal(
    english["status.unsupportedGlibc"],
    "This Linux build needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36+).",
  );
  assert.equal(
    chinese["status.unsupportedGlibc"],
    "当前 Linux 构建需要 glibc 2.35 或更高版本（Ubuntu 22.04、Debian 12、Fedora 36+）。",
  );
  assert.equal(english["errors.TURN_ABORTED"], "Stopped.");
  assert.equal(chinese["app.tagline"], "本地 AI 助手");
  assert.equal(chinese["app.uiCrashed"], "界面出现了问题");
  assert.equal(chinese["status.hostOk"], "已连接");
});

test("failed turns expose a localized continuation prompt", () => {
  assert.equal(
    english["chat.continueUnfinishedTaskPrompt"],
    "Continue the user's unfinished task.",
  );
  assert.equal(
    chinese["chat.continueUnfinishedTaskPrompt"],
    "继续用户未完成的任务",
  );
  assert.equal(
    english["errors.MUTATION_RETRY_BUDGET_EXHAUSTED"],
    "The same edit failed three times, so this turn stopped instead of retrying blind. Ask again to continue.",
  );
  assert.equal(
    chinese["errors.MUTATION_RETRY_BUDGET_EXHAUSTED"],
    "同一处修改连续失败三次，本轮已停止，不再盲目重试。再说一次即可继续。",
  );
});

// Regression test for issue #3131: a shared sidecar OOM must not blame one conversation.
test("shared runtime OOM copy names the shared runtime instead of blaming one conversation", () => {
  const copy = english["errors.AGENT_SIDECAR_OOM"];
  assert.match(copy, /shared AI runtime ran out of memory/);
  assert.match(copy, /other conversations may be affected/);
  assert.match(copy, /Check what already ran before you try again/);
  assert.doesNotMatch(copy, /this conversation/i);
  assert.match(chinese["errors.AGENT_SIDECAR_OOM"], /共享 AI 运行时的内存已耗尽/);
  assert.match(chinese["errors.AGENT_SIDECAR_OOM"], /其他会话也可能受影响/);
  assert.match(chinese["errors.AGENT_SIDECAR_OOM"], /请先核实已执行的操作再重试/);
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const localized = flattenCatalog(catalog)["errors.AGENT_SIDECAR_OOM"];
    assert.equal(typeof localized, "string", locale);
    assert.notEqual(localized.trim(), "", locale);
    if (locale !== "en") assert.notEqual(localized, copy, `${locale} must not fall back to English`);
  }
});

test("common setup and marketplace copy avoid developer jargon", () => {
  assert.equal(english["nav.temporarySessions"], "Temporary chats");
  assert.equal(english["menu.refreshMarket"], "Refresh marketplace");
  assert.equal(english["settings.providers"], "AI providers");
  assert.doesNotMatch(english["menu.refreshMarket"], /from repo/i);
  assert.doesNotMatch(english["status.hostOk"], /Host/i);
  assert.doesNotMatch(english["status.fatal"], /backend/i);
  assert.equal(chinese["nav.temporarySessions"], "临时对话");
  assert.equal(chinese["settings.providers"], "AI 服务");
  assert.equal(chinese["menu.refreshMarket"], "刷新插件市场");
});

test("Plan mode and Auto permission copy stay explicit in both locales", () => {
  assert.equal(english["settings.modePlan"], "Plan");
  assert.equal(chinese["settings.modePlan"], "规划");
  assert.equal(chinese["chat.permissionAcceptEdits"], "允许编辑");
  assert.equal(english["plan.approvalRegion"], "Plan approval");
  assert.equal(
    english["plan.readyAnnouncement"],
    "Plan ready. The plan is open in the Work Panel.",
  );
  assert.equal(english["plan.approveAsk"], "Approve (Ask)");
  assert.equal(english["plan.approveAcceptEdits"], "Approve (Accept edits)");
  assert.equal(english["plan.approveAuto"], "Approve (Auto)");
  assert.equal(english["plan.chooseApprovalMode"], "Choose approval mode");
  assert.equal(chinese["plan.approvalRegion"], "规划审批");
  assert.equal(
    chinese["plan.readyAnnouncement"],
    "规划已就绪，已在工作面板中打开。",
  );
  assert.equal(chinese["plan.approveAsk"], "批准（每次询问）");
  assert.equal(chinese["plan.approveAcceptEdits"], "批准（自动接受编辑）");
  assert.equal(chinese["plan.approveAuto"], "批准（全自动）");
  assert.equal(chinese["plan.chooseApprovalMode"], "选择批准权限");
  assert.match(english["plan.autoWarning"], /may change files/);
  assert.match(chinese["plan.autoWarning"], /可能修改文件/);
});

/**
 * E2E-024X: a page may not restate its own title as a subtitle, and a setting
 * may not explain an obvious control. These keys were rendered once and are
 * gone; keep them gone in every locale.
 */
const REMOVED_EXPLANATORY_KEYS = [
  "project.subtitle",
  "project.archiveSubtitle",
  "project.emptyIndexBody",
  "scheduled.emptyBody",
  "chat.emptyHint",
  "panel.empty.body",
  "panel.review.noChangesHint",
  "settings.languageDesc",
  "settings.devToolsDesc",
  "settings.themeLightDesc",
  "settings.themeDarkDesc",
  "settings.themeSystemDesc",
  "settings.applicationDesc",
  "settings.logsDesc",
  "settings.fontDesc",
  "settings.shortcutDescription",
  "settings.importScanDesc",
  "settings.linkOpenTargetDesc",
  "settings.commandShellDesc",
  "settings.contextUsageDisplayDesc",
  "settings.closeBehaviorTrayDesc",
  "settings.closeBehaviorQuitDesc",
  "settings.capabilityNoMatchesHint",
  "settings.fullAccessDesc",
  "settings.autoReviewDesc",
  "settings.defaultPermissionsDesc",
  "settings.apiKeyHint",
  "settings.baseUrlHint",
  "settings.apiStyleDesc",
  "plugins.newFromTemplateHint",
  "plugins.newFromTemplateBody",
  "plugins.selectVersion",
  "extensions.mcp.labelHint",
  "extensions.mcp.transportStdioHint",
  "extensions.mcp.transportHttpHint",
  "extensions.mcp.descriptionHint",
];

test("removed explanatory copy stays removed", () => {
  for (const key of REMOVED_EXPLANATORY_KEYS) {
    assert.equal(english[key], undefined, `en still defines ${key}`);
    assert.equal(chinese[key], undefined, `zh-CN still defines ${key}`);
  }
});

test("font size presets use Starbucks-style cup names", () => {
  assert.equal(english["settings.fontSizeSmall"], "Tall");
  assert.equal(english["settings.fontSizeDefault"], "Grande");
  assert.equal(english["settings.fontSizeLarge"], "Venti");
  assert.equal(english["settings.fontSizeXl"], "Trenta");
  assert.equal(chinese["settings.fontSizeSmall"], "中杯");
  assert.equal(chinese["settings.fontSizeDefault"], "大杯");
  assert.equal(chinese["settings.fontSizeLarge"], "超大杯");
  assert.equal(chinese["settings.fontSizeXl"], "超超大杯");
});

test("chat context-menu copy stays user-facing", () => {
  assert.equal(english["chat.copyFailed"], "Couldn't copy to the clipboard");
  assert.equal(english["chat.messageMenu"], "Message actions");
  assert.equal(english["chat.copyConversation"], "Copy conversation");
  assert.equal(chinese["chat.copyFailed"], "复制到剪贴板失败");
  assert.equal(chinese["chat.copyConversation"], "复制整个对话");
  assert.equal(chinese["chat.selectMessageText"], "选中消息文本");
});
