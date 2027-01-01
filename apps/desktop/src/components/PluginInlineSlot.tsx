import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  PluginInlineNode, PluginInlineSupervisionContext, PluginInlineTurnContext,
  PluginInlineViewContext, PluginInlineViewMeta, PluginInlineViewRequest,
} from "@pi-desktop/shared";
import { api } from "../lib/api";
import { subscribeInlineTurn, usePluginInlineViews } from "../lib/plugin-inline-views";
import { useDisclosureAnchorNotifier } from "../lib/disclosure-anchor-context";
import { IconStop } from "./icons";
import { TooltipButton } from "./ui";
import "../styles/plugin-inline.css";

function InlineContent({ node, disabled, onAction }: {
  node: PluginInlineNode;
  disabled: boolean;
  onAction: (action: string) => void;
}): ReactNode {
  const notifyAnchor = useDisclosureAnchorNotifier();
  const children = node.children?.map((child, index) => (
    <InlineContent key={child.key ?? index} node={child} disabled={disabled} onAction={onAction} />
  ));
  switch (node.kind) {
    case "row": return <div className="plugin-inline-row" data-inline-key={node.key} title={node.title}>{children}</div>;
    case "column": return <div className="plugin-inline-column" data-inline-key={node.key} title={node.title}>{children}</div>;
    case "text": return <span data-inline-key={node.key} title={node.title}>{node.text}</span>;
    case "pre": return <pre className="selectable" title={node.title}>{node.text}</pre>;
    case "list": return <ol>{children}</ol>;
    case "item": return <li>{children}</li>;
    case "details": return (
      <details>
        <summary onClick={(event) => { notifyAnchor?.(event.currentTarget); }}>{node.text}</summary>
        <div className="plugin-inline-column">{children}</div>
      </details>
    );
    case "action": return (
      <TooltipButton type="button" className={`plugin-inline-action${node.icon === "stop" ? " is-destructive is-icon" : ""}`} tooltip={node.title ?? node.text ?? ""}
        data-inline-key={node.key}
        data-refreshing={disabled && !node.disabled ? "true" : undefined}
        aria-label={node.text} disabled={disabled || node.disabled}
        onClick={(event) => { event.stopPropagation(); if (node.action) onAction(node.action); }}>
        {node.icon === "stop" ? <IconStop size={12} aria-hidden /> : node.text}
      </TooltipButton>
    );
  }
}

function InlineView({ view, context, completed }: {
  view: PluginInlineViewMeta; context: PluginInlineViewContext; completed: number;
}) {
  const payload = useMemo<PluginInlineViewRequest>(() => {
    const { pluginId, viewId } = view;
    return "turnId" in context ? { pluginId, viewId, slot: "chat.turn", context }
      : { pluginId, viewId, slot: "subagent.supervision", context };
  }, [view, context]);
  const [model, setModel] = useState<{ node: PluginInlineNode | null; context: PluginInlineViewContext }>();
  const [renderError, setRenderError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const active = useRef(false);
  const acting = useRef(false);
  const generation = useRef(0);
  const currentContext = useRef(context);
  currentContext.current = context;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; generation.current += 1; };
  }, []);

  useEffect(() => {
    if (!("turnId" in context)) return;
    return subscribeInlineTurn(view.pluginId, context.sessionId, context.turnId, () => {
      if (!acting.current) setRefresh((value) => value + 1);
    });
  }, [view.pluginId, context]);

  // 工具开始时卡片可能尚未登记。即使错过刷新通知，工具结束也要再读一次。
  useEffect(() => {
    if (acting.current) return;
    const request = ++generation.current;
    let cancelled = false;
    void api.pluginInlineView(payload).then((node) => {
      if (!cancelled && request === generation.current) {
        setModel({ node, context });
        setRenderError("");
      }
    }).catch((failure) => {
      if (!cancelled && request === generation.current) {
        setModel({ node: null, context });
        setRenderError(failure instanceof Error ? failure.message : String(failure));
      }
    });
    return () => { cancelled = true; };
  }, [payload, context, refresh, completed]);

  const onAction = async (action: string) => {
    if (acting.current || model?.context !== context) return;
    acting.current = true;
    generation.current += 1;
    setBusy(true);
    setError("");
    try {
      const node = await api.pluginInlineView({ ...payload, action });
      if (active.current && currentContext.current === context) setModel({ node, context });
    } catch (failure) {
      if (active.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      acting.current = false;
      if (active.current) { setBusy(false); setRefresh((value) => value + 1); }
    }
  };

  if (!model?.node && !error && !renderError) return null;
  return (
    <div className={`plugin-inline-view${"compact" in context && context.compact ? " compact" : ""}`} aria-busy={busy}>
      {model?.node ? <InlineContent node={model.node} disabled={busy || model.context !== context} onAction={onAction} /> : null}
      {renderError || error ? <div role="alert">{renderError || error}</div> : null}
    </div>
  );
}

/** 仅负责贡献生命周期和声明式节点，观测业务逻辑由插件实现。 */
export function PluginInlineSlot(props:
  | { slot: "subagent.supervision"; context: PluginInlineSupervisionContext }
  | { slot: "chat.turn"; context: PluginInlineTurnContext; completedByTool: ReadonlyMap<string, number> }
) {
  const catalog = usePluginInlineViews();
  const { context } = props;
  const identity = "turnId" in context ? context.turnId : `${context.delegationId}:${context.execution ?? ""}`;
  const views = catalog.views.filter((view) => props.slot === "chat.turn"
    ? view.slot === "chat.turn" && view.toolNames.some((name) => props.completedByTool.has(name))
    : view.slot === props.slot);
  return <>
    {catalog.error ? <div role="alert">{catalog.error}</div> : null}
    {views.map((view) => (
      <InlineView key={JSON.stringify([catalog.revision, view.pluginId, view.viewId, context.sessionId, identity])}
        view={view} context={context} completed={props.slot === "chat.turn" && view.slot === "chat.turn"
          ? view.toolNames.reduce((sum, name) => sum + (props.completedByTool.get(name) ?? 0), 0) : 0} />
    ))}
  </>;
}
