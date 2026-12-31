import { memo, useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokenCount, summarizeModelCalls, type MessageUsage, type TaskModelUsage } from "@pi-desktop/shared";
import { IconChevronRight, IconZap } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { calculateCacheRate, turnUsageBreakdown } from "../../../lib/context-usage";
import type { RequestUsage } from "../../../lib/request-usage-history";
import { formatToolDuration } from "../../../lib/tool-display";
import { formatSessionBytes } from "../../../lib/session-storage";
import type { UsageCostText } from "./usage-cost-text";

type Tone = "input" | "output" | "hit" | "miss" | "write";

function Metric({ label, children, tone, sub = false }: {
  label: string;
  children?: ReactNode;
  tone?: Tone;
  sub?: boolean;
}) {
  return (
    <div className="usage-metric" data-sub={sub}>
      <span>{tone && <i data-tone={tone} />}{label}</span>
      <span>{children}</span>
    </div>
  );
}

const reasonKeys = {
  stop: "chat.usageStopped", toolUse: "chat.usageToolUse", length: "chat.usageLength",
  aborted: "chat.usageAborted", error: "chat.usageFailed", deferred: "chat.usageDeferred",
} as const;

function ModelCallDetails({ usage }: { usage: MessageUsage }) {
  const { t, i18n } = useTranslation();
  const calls = useMemo(() => summarizeModelCalls(usage), [usage]);
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  if (!calls) return null;
  const { latency, reasons, rates, average } = calls;
  const count = (amount: number) => t("chat.usageCallCount", { amount: amount.toLocaleString(i18n.language) });
  const seconds = (ms: number) => (ms / 1000).toLocaleString(i18n.language, {
    style: "unit", unit: "second", maximumFractionDigits: ms > 0 && ms < 10 ? 3 : 2,
  });
  const speed = (value: number) => t("chat.usageThroughput", {
    count: value.toLocaleString(i18n.language, { maximumFractionDigits: 1 }),
  });
  return (
    <>
      <Button type="button" variant="ghost" className="usage-call-toggle"
        aria-expanded={expanded} aria-controls={id}
        onClick={() => setExpanded(!expanded)}
      >
        <span>{t(calls.complete ? "chat.usageCalls" : "chat.usageMeasuredCalls")}</span>
        <span>{count(calls.count)}{!expanded && ` · ${seconds(calls.durationMs)}`}<IconChevronRight size={13} /></span>
      </Button>
      <div id={id} className="usage-call-body" aria-hidden={!expanded}>
        <div>
          <Metric label={t("chat.usageDuration")}>{seconds(calls.durationMs)}</Metric>
          {average !== undefined && <Metric label={t("chat.usageAverageSpeed")}>{speed(average)}</Metric>}
          {rates && <>
            <Metric sub label={t("chat.usageFastest")}>{speed(rates.fastest)}</Metric>
            <Metric sub label={t("chat.usageSlowest")}>{speed(rates.slowest)}</Metric>
          </>}
          {latency && <Metric label={t("chat.usageFirstToken")}>
            {latency.count < calls.count && `${count(latency.count)} · `}{seconds(latency.average)}
          </Metric>}
          {latency && latency.count > 1 && <Metric sub label={t("chat.usageLatencyRange")}>
            {seconds(latency.earliest)} – {seconds(latency.latest)}
          </Metric>}
          {reasons.size > 0 && <Metric label={t("chat.usageStopReasons")} />}
          {[...reasons].map(([reason, amount]) => reasonKeys[reason] && (
            <Metric sub key={reason} label={t(reasonKeys[reason])}>{count(amount)}</Metric>
          ))}
        </div>
      </div>
    </>
  );
}

function TokenMetrics({ usage }: { usage: MessageUsage }) {
  const { t, i18n } = useTranslation();
  const number = new Intl.NumberFormat(i18n.language).format;
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = turnUsageBreakdown(usage);
  const input = inputTokens + cacheReadTokens + cacheWriteTokens;
  const reasoning = usage.reasoningTokens;
  return (
    <>
      <div className="usage-group">
        <Metric tone="input" label={t("chat.usageInput")}>{number(input)}</Metric>
        {usage.cacheReadTokens !== undefined && <>
          <Metric sub tone="hit" label={t("chat.usageCacheRead")}>{number(cacheReadTokens)}</Metric>
          <Metric sub tone="miss" label={t("chat.usageCacheMiss")}>{number(inputTokens)}</Metric>
        </>}
        {usage.cacheWriteTokens !== undefined && <Metric sub tone="write" label={t("chat.usageCacheWrite")}>{number(cacheWriteTokens)}</Metric>}
      </div>
      <div className="usage-group">
        <Metric tone="output" label={t("chat.usageOutput")}>{number(outputTokens)}</Metric>
        {reasoning !== undefined && reasoning >= 0 && reasoning <= outputTokens && <>
          <Metric sub label={t("chat.usageReasoning")}>{number(reasoning)}</Metric>
          <Metric sub label={t("chat.usageReply")}>{number(outputTokens - reasoning)}</Metric>
        </>}
      </div>
    </>
  );
}

function ModelUsageDetails({ models, total }: { models: readonly TaskModelUsage[]; total: number }) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState<string>();
  const rows = models.map((usage) => ({ usage, tokens: turnUsageBreakdown(usage).totalTokens }))
    .filter(({ tokens }) => tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  if (!rows.length) return null;
  const attributed = rows.reduce((sum, row) => sum + row.tokens, 0);
  const percent = new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 1 }).format;
  return (
    <div className="usage-models">
      <Metric label={t("chat.usageByModel")}>
        {attributed !== total && `${t("chat.taskDelivery.incomplete")} · `}
        {rows.length > 1 && t("chat.usageModelCount", { amount: rows.length })}
      </Metric>
      {rows.map(({ usage, tokens }, index) => {
        const open = expanded === usage.modelId;
        const modelName = usage.modelId.replace(/^mcp:[^/]+\//, "");
        const panel = `${id}-${index}`;
        const exact = tokens.toLocaleString(i18n.language);
        return (
          <div key={usage.modelId}>
            <Button type="button" variant="ghost" className="usage-call-toggle usage-model-toggle"
              aria-expanded={open} aria-controls={panel}
              onClick={() => setExpanded(open ? undefined : usage.modelId)}
            >
              <span className="usage-model-name" title={usage.modelId}>
                {modelName}{usage.thinkingLevels?.length ? <> <small>{usage.thinkingLevels.join("/")}</small></> : null}
              </span>
              <span title={exact}>{open ? exact : formatCompactTokenCount(tokens)}<IconChevronRight size={13} /></span>
              {attributed <= total && <span className="usage-model-share">
                <span className="usage-cache-bar" aria-hidden="true">
                  <span data-tone="input" style={{ width: `${tokens / total * 100}%` }} />
                </span>
                {percent(tokens / total)}
              </span>}
            </Button>
            <div id={panel} className="usage-call-body" aria-hidden={!open}>
              <div><TokenMetrics usage={usage} /></div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function transferTotals(usage: MessageUsage) {
  const totals = { fullBytes: 0, sentBytes: 0, full: 0, incremental: 0, reused: 0, fallback: 0 };
  for (const record of usage.operations?.length ? usage.operations : [usage]) {
    const transfer = record.modelCall?.responsesTransfer;
    if (!transfer) continue;
    totals.fullBytes += transfer.fullBytes;
    totals.sentBytes += transfer.sentBytes;
    totals.full += transfer.full;
    totals.incremental += transfer.incremental;
    totals.reused += transfer.reused;
    totals.fallback += transfer.fallback;
  }
  return totals.fullBytes > 0 ? totals : undefined;
}

export const UsageDetails = memo(function UsageDetails({ usage, mainUsage, cost, usageByModel, replyStreamTps, taskSegments }: {
  usage: MessageUsage;
  mainUsage?: MessageUsage;
  cost?: UsageCostText;
  usageByModel?: readonly TaskModelUsage[];
  replyStreamTps?: number;
  taskSegments?: RequestUsage["taskSegments"];
}) {
  const { t, i18n } = useTranslation();
  const number = new Intl.NumberFormat(i18n.language).format;
  const percent = new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 1 }).format;
  const { inputTokens, cacheReadTokens, cacheWriteTokens, totalTokens } = turnUsageBreakdown(usage);
  const mainTokens = mainUsage && turnUsageBreakdown(mainUsage).totalTokens;
  const transfer = transferTotals(mainUsage ?? usage);
  const input = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheRate = calculateCacheRate(inputTokens, usage.cacheReadTokens, cacheWriteTokens);
  const cache = [
    { tone: "hit", label: t("chat.usageHit"), tokens: usage.cacheReadTokens },
    { tone: "write", label: t("chat.usageWrite"), tokens: usage.cacheWriteTokens },
    { tone: "miss", label: t("chat.usageMiss"), tokens: inputTokens },
  ] as const;
  return (
    <section className="usage-details">
      <div className="usage-details-heading">
        <span>{t("chat.usageDetails")}</span>
        <span><small>{t("chat.usageTotal")}</small><strong>{number(totalTokens)}</strong></span>
      </div>
      {mainTokens !== undefined && mainTokens < totalTokens && (
        <div className="usage-group">
          <Metric label={t("chat.usageMainAgent")}>{number(mainTokens)}</Metric>
          <Metric label={t("chat.usageOtherAgents")}>{number(totalTokens - mainTokens)}</Metric>
        </div>
      )}
      {taskSegments && taskSegments.length > 1 && <div className="usage-group">
        {taskSegments.map(({ durationMs, estimated, tokens, status }, index) => (
          <Metric key={index} label={t("chat.usageSegment", { index: index + 1 })}>
            {status === "failed" || status === "aborted" ? `${t(`chat.taskDelivery.${status}`)} · ` : ""}
            {durationMs !== undefined && `${estimated ? "≈ " : ""}${formatToolDuration(Math.round(durationMs / 1000))} · `}
            {tokens === undefined ? t("chat.taskDelivery.tokensUnknown") : number(tokens)}
          </Metric>
        ))}
      </div>}
      {usageByModel && <ModelUsageDetails models={usageByModel} total={totalTokens} />}
      <TokenMetrics usage={usage} />
      {replyStreamTps !== undefined && <Metric label={t("chat.usageReplyStreamSpeed")}>
        {t("chat.usageThroughputEstimated", { count: replyStreamTps.toLocaleString(i18n.language) })}
      </Metric>}
      {cacheRate !== undefined && <div className="usage-group">
        <div className="usage-metric usage-cache-rate">
          <span><IconZap size={14} />{t("chat.usageCacheRate")}</span>
          <strong>{percent(cacheRate / 100)}</strong>
        </div>
        <div className="usage-cache-bar" aria-hidden="true">
          {cache.map(({ tone, tokens }) => tokens !== undefined && tokens > 0 && (
            <span key={tone} data-tone={tone} style={{ flexGrow: tokens }} />
          ))}
        </div>
        <div className="usage-cache-legend">
          {cache.map(({ tone, tokens, label }) => tokens !== undefined && (
            <span key={tone}><i data-tone={tone} />{label} {percent(tokens / input)}</span>
          ))}
        </div>
      </div>}
      {transfer && <div className="usage-group">
        <Metric label={t("chat.usageWsSavings")}><strong>{percent(1 - transfer.sentBytes / transfer.fullBytes)}</strong></Metric>
        <Metric sub label={t("chat.usageFullPayload")}>{formatSessionBytes(transfer.fullBytes)}</Metric>
        <Metric sub label={t("chat.usageSentPayload")}>{formatSessionBytes(transfer.sentBytes)}</Metric>
        <Metric sub label={t("chat.usageWsSends")}>{number(transfer.full)} / {number(transfer.incremental)}</Metric>
        <Metric sub label={t("chat.usageWsReuse")}>{number(transfer.reused)}</Metric>
        <Metric sub label={t("chat.usageHttpFallback")}>{number(transfer.fallback)}</Metric>
      </div>}
      {cost && <div className="usage-group turn-usage-cost">
        <Metric label={t("chat.usageCost")}><strong>{cost.text}</strong></Metric>
        <p className="turn-usage-cost-help">{cost.help}</p>
      </div>}
      <ModelCallDetails usage={mainUsage ?? usage} />
    </section>
  );
});
