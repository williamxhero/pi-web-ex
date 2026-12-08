import { getModelDisplayName } from "./MessageView";
import { cacheMissSummaryText } from "./TranscriptNotices";
import { useStreamingMetrics } from "@/hooks/useStreamingMetrics";
import type { Translate } from "@/lib/i18n/types";
import { streamRateKey } from "@/lib/stream-token-rate";
import type { CacheMissSummary } from "@/lib/transcript-notices";
import { formatTurnDuration } from "@/lib/turn-duration";
import type { AssistantMessage } from "@/lib/types";
import styles from "./ProcessMetrics.module.css";

export { styles as processMetricsStyles };

export function LiveProcessMetrics({ message, modelNames, ratePaused, t }: {
  message: AssistantMessage;
  modelNames: Record<string, string>;
  ratePaused?: boolean;
  t: Translate;
}) {
  const { estimatedTokens, tps } = useStreamingMetrics(message.content, streamRateKey(message), !ratePaused);
  const model = message.provider && message.model ? getModelDisplayName(message.provider, message.model, modelNames) : undefined;
  if (!model && estimatedTokens === 0) return null;
  return (
    <span className={styles.metrics}>
      {model && <span className={styles.model} title={model}><span>{model}</span></span>}
      {estimatedTokens > 0 && <span className={styles.count} title={t("i18n.estimatedTokens")}>{estimatedTokens}</span>}
      {estimatedTokens > 0 && tps !== null && <span className={styles.rate}><span>{t("chat.tokensPerSecond", { rate: tps.toFixed(1) })}</span></span>}
    </span>
  );
}

export function CompletedProcessMetrics({ toolCallCount, durationMs, cost, cacheMisses, t }: {
  toolCallCount: number;
  durationMs?: number;
  cost?: number;
  cacheMisses?: CacheMissSummary;
  t: Translate;
}) {
  if (toolCallCount === 0 && durationMs === undefined && cost === undefined && !cacheMisses) return null;
  const cacheText = cacheMisses && cacheMissSummaryText(t, cacheMisses);
  return (
    <span className={styles.metrics}>
      {toolCallCount > 0 && <span>{toolCallCount} {t(toolCallCount === 1 ? "chat.toolCall" : "chat.toolCalls")}</span>}
      {durationMs !== undefined && <span>{t("chat.turnDuration", { time: formatTurnDuration(durationMs) })}</span>}
      {cost !== undefined && <span>${cost.toFixed(4)}</span>}
      {cacheText && <span className={styles.cache} title={cacheText}><span>{cacheText}</span></span>}
    </span>
  );
}
