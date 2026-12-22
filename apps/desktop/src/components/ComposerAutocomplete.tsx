import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ComposerCommand } from "@pi-desktop/shared";
import type {
  CompletionController,
  CompletionGroup,
  CompletionItem,
} from "../features/chat/composer/hooks/useComposerCompletions";
import {
  IconBookOpen,
  IconBot,
  IconChevronLeft,
  IconChevronRight,
  IconFileText,
  IconFolder,
  IconGlobe,
  IconListChecks,
  IconNewSession,
  IconPanelRestore,
  IconPlug,
  IconSlash,
  IconSparkles,
  IconTarget,
  IconZap,
} from "./icons";
import { AnchoredMenu } from "./settings/AnchoredMenu";
import { Button } from "./ui";

function Highlighted({
  text,
  ranges,
}: {
  text: string;
  ranges: Array<[number, number]>;
}) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push(<span key={`t${at}`}>{text.slice(at, start)}</span>);
    parts.push(
      <span key={`h${start}`} className="composer-ac-hl">
        {text.slice(start, end)}
      </span>,
    );
    at = end;
  }
  if (at < text.length) parts.push(<span key={`t${at}`}>{text.slice(at)}</span>);
  return <>{parts}</>;
}

type SlashVisualGroup = "task" | ComposerCommand["kind"];

const GROUP_KEYS: Record<SlashVisualGroup | CompletionGroup, string> = {
  task: "chat.slashGroupTasks",
  template: "chat.slashGroupTemplates",
  builtin: "chat.slashGroupApp",
  plugin: "chat.slashGroupPlugins",
  extension: "chat.slashGroupExtensions",
  skill: "chat.slashGroupSkills",
  mcp: "chat.slashGroupMcp",
  phrase: "settings.quickPhrases",
  agent: "chat.mentionGroupAgents",
  path: "chat.mentionGroupFiles",
  browser: "chat.mentionGroupBrowserTabs",
};

const BUILTIN_I18N: Record<string, { titleKey: string; descKey: string; tone?: string }> = {
  "builtin.task.plan": {
    titleKey: "chat.slashCmdPlanTitle",
    descKey: "chat.slashCmdPlanDesc",
    tone: "is-plan",
  },
  "builtin.task.goal": {
    titleKey: "chat.slashCmdGoalTitle",
    descKey: "chat.slashCmdGoalDesc",
    tone: "is-goal",
  },
  "builtin.session.new": {
    titleKey: "chat.slashCmdNewTitle",
    descKey: "chat.slashCmdNewDesc",
  },
  "builtin.agent.compact": {
    titleKey: "chat.slashCmdCompactTitle",
    descKey: "chat.slashCmdCompactDesc",
  },
  "builtin.session.fast": {
    titleKey: "chat.slashCmdFastTitle",
    descKey: "chat.slashCmdFastDesc",
    tone: "is-fast",
  },
};

function commandVisualGroup(command: ComposerCommand): SlashVisualGroup {
  if (command.id === "builtin.task.plan" || command.id === "builtin.task.goal") {
    return "task";
  }
  return command.kind;
}

function CommandIcon({ command }: { command: ComposerCommand }) {
  if (command.id === "builtin.task.plan") return <IconListChecks size={14} />;
  if (command.id === "builtin.task.goal") return <IconTarget size={14} />;
  if (command.id === "builtin.session.new") return <IconNewSession size={14} />;
  if (command.id === "builtin.agent.compact") return <IconPanelRestore size={14} />;
  if (command.id === "builtin.session.fast") return <IconZap size={14} />;
  if (command.kind === "template") return <IconSlash size={14} />;
  if (command.kind === "skill") return <IconBookOpen size={14} />;
  if (command.kind === "plugin" || command.kind === "extension" || command.kind === "mcp") {
    return <IconPlug size={14} />;
  }
  return <IconSparkles size={14} />;
}

export function ComposerAutocomplete({
  anchorRef,
  ac,
  onAccept,
}: {
  anchorRef: React.RefObject<HTMLElement | null>;
  ac: CompletionController;
  onAccept: (index: number, browse?: boolean) => void;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ac.open) return;
    const list = listRef.current;
    if (!list) return;
    if (ac.highlight === 0) list.scrollTop = 0;
    else list.querySelector(`[data-ac-index="${ac.highlight}"]`)?.scrollIntoView({ block: "nearest" });
  }, [ac.open, ac.highlight, ac.group, ac.directory]);

  if (!ac.open) return null;

  const renderRow = (item: CompletionItem, index: number) => {
    const active = index === ac.highlight;
    const commonProps = {
      type: "button" as const,
      role: "option" as const,
      "aria-selected": active,
      "data-ac-index": index,
      className: `composer-plus-item composer-ac-item ${active ? "kb-active" : ""}`,
      // 保留编辑器焦点和光标，避免接收补全前触发失焦。
      onMouseDown: (e: React.MouseEvent) => {
        e.preventDefault();
        if (e.button === 0) onAccept(index);
      },
      onMouseMove: () => ac.setHighlight(index),
    };
    if (item.kind === "phrase") {
      return (
        <button key={`q:${item.phrase.id}`} {...commonProps}>
          <span className="composer-ac-icon"><IconFileText size={14} /></span>
          <span className="composer-ac-name">
            <Highlighted text={item.phrase.title} ranges={item.match.ranges} />
          </span>
        </button>
      );
    }
    if (item.kind === "command") {
      const builtinCopy = item.command.id ? BUILTIN_I18N[item.command.id] : undefined;
      const localizedTitle = builtinCopy ? t(builtinCopy.titleKey) : null;
      const description = builtinCopy ? t(builtinCopy.descKey) : item.command.description;
      return (
        <button
          key={`c:${item.command.kind}:${item.command.name}`}
          {...commonProps}
          data-command-id={item.command.id ?? undefined}
          data-command-name={item.command.name}
        >
          <span className={`composer-ac-icon${builtinCopy?.tone ? ` ${builtinCopy.tone}` : ""}`}>
            <CommandIcon command={item.command} />
          </span>
          <span className="composer-ac-name">
            /<Highlighted text={item.command.name} ranges={item.match.ranges} />
          </span>
          {localizedTitle ? (
            <span className="composer-ac-label">{localizedTitle}</span>
          ) : (item.command.kind === "skill" || item.command.kind === "mcp") &&
            item.command.title !== item.command.name ? (
            <span className="composer-ac-hint">{item.command.title}</span>
          ) : null}
          {item.command.argumentHint ? (
            <span className="composer-ac-hint">{item.command.argumentHint}</span>
          ) : null}
          {description ? (
            <span className="composer-ac-desc">{description}</span>
          ) : null}
        </button>
      );
    }
    if (item.kind === "agent") {
      return (
        <button key={`a:${item.agent.name}`} {...commonProps} aria-label={`@${item.agent.name}`} title={item.agent.description}>
          <span className="composer-ac-icon"><IconBot size={14} /></span>
          <span className="composer-ac-name">
            @<Highlighted text={item.agent.name} ranges={item.match.ranges} />
          </span>
          {item.agent.description ? (
            <span className="composer-ac-desc">{item.agent.description}</span>
          ) : null}
        </button>
      );
    }
    if (item.kind === "browser") {
      return (
        <button key={`b:${item.tab.sourceId}:${item.tab.tabId}`} {...commonProps} title={`${item.tab.title}\n${item.tab.url}`}>
          <span className="composer-ac-icon"><IconGlobe size={14} /></span>
          <span className="composer-ac-name">{item.tab.title || item.tab.url}</span>
          <span className="composer-ac-path">{item.tab.url}</span>
        </button>
      );
    }
    if (item.kind === "plugin") {
      return (
        <button key={`pl:${item.pluginId}:${index}`} {...commonProps} title={item.row.detail}>
          <span className="composer-ac-icon"><IconPlug size={14} /></span>
          <span className="composer-ac-name">{item.row.label}</span>
          {item.row.detail ? <span className="composer-ac-desc">{item.row.detail}</span> : null}
        </button>
      );
    }
    const isDir = item.entry.kind === "dir";
    const name = item.entry.path.split("/").pop() ?? item.entry.path;
    const displayName = `${name}${isDir ? "/" : ""}`;
    const option = (
      <button
        key={`f:${item.entry.path}`}
        {...commonProps}
        aria-label={item.entry.path}
        title={item.entry.path}
      >
        <span className="composer-ac-icon">
          {isDir ? <IconFolder size={14} /> : <IconFileText size={14} />}
        </span>
        <span className="composer-ac-name">{displayName}</span>
        <span className="composer-ac-path">{item.entry.path}</span>
      </button>
    );
    if (item.directoryAction !== "select-or-browse") return option;
    const browseLabel = t("chat.browseDirectory", { name: item.entry.path });
    return (
      <div key={`d:${item.entry.path}`} className="composer-ac-directory">
        {option}
        <Button type="button" variant="ghost" className="composer-ac-browse" tabIndex={-1}
          title={browseLabel} aria-label={browseLabel}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onAccept(index, true)}>
          {t("chat.browseDirectoryKey")} <IconChevronRight size={14} />
        </Button>
      </div>
    );
  };

  const rows: React.ReactNode[] = [];
  let lastGroup: string | null = null;
  ac.items.forEach((item, index) => {
    const group = item.kind === "command" ? commandVisualGroup(item.command) : item.kind;
    const heading = item.kind === "plugin" ? item.pluginName : t(GROUP_KEYS[group]);
    if (heading !== lastGroup && !ac.directory && (!ac.group || item.kind === "plugin")) {
      lastGroup = heading;
      rows.push(<div key={`g:${index}`} className="composer-model-group-label">{heading}</div>);
    }
    rows.push(renderRow(item, index));
  });

  const emptyKey = ac.directoryLoading ? "common.loading" : ac.mode === "file"
    ? ac.noWorkspace ? "chat.fileNoWorkspace" : "chat.fileEmpty"
    : "chat.slashEmpty";
  const current = ac.items[ac.highlight];
  const overFolder = current?.kind === "path" && current.entry.kind === "dir";
  return (
    <AnchoredMenu
      className="composer-autocomplete-anchor"
      open={ac.open}
      onClose={ac.close}
      anchorRef={anchorRef}
      menuClassName="composer-autocomplete"
      label={t(ac.mode === "file" ? "chat.fileMenu" : ac.mode === "plugin" ? "chat.pluginTriggerMenu" : "chat.slashMenu")}
      role="listbox"
      side="top"
      matchAnchorWidth
      initialFocus="none"
      trigger={() => null}
    >
      {ac.directory ? (
        <div className="composer-ac-categories">
          <button type="button" title={t("chat.acParentDirectory")} aria-label={t("chat.acParentDirectory")}
            onMouseDown={e => e.preventDefault()} onClick={() => ac.browseDirectory()}>
            <IconChevronLeft size={15} />
          </button>
          <span className="composer-ac-path" title={ac.directory}>{ac.directory}/</span>
        </div>
      ) : ac.mode !== "plugin" && (ac.groups.length > 1 || ac.group) ? (
        <div className="composer-ac-categories">
          {[null, ...ac.groups].map(group => (
            <button type="button" key={group ?? "all"} aria-pressed={ac.group === group}
              onMouseDown={e => e.preventDefault()} onClick={() => ac.selectGroup(group)}>
              {t(group ? GROUP_KEYS[group] : "chat.acAll")}
            </button>
          ))}
        </div>
      ) : null}
      <div className="composer-ac-list" ref={listRef}>
        {rows.length > 0 ? rows : (
          <div className="composer-model-empty">{ac.directoryError ?? t(emptyKey)}</div>
        )}
      </div>
      <div className="composer-ac-footer">
        <span>{t(overFolder ? "chat.acDirectoryHint" : "chat.acHint")}</span>
        {ac.truncated ? (
          <span className="composer-ac-truncated">{t("chat.fileTruncated")}</span>
        ) : null}
      </div>
    </AnchoredMenu>
  );
}
