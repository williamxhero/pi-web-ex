import { useEffect, useMemo, useRef, useState } from "react";
import { streamRateStart, streamTokensPerSecond, type StreamRateStart } from "@/lib/stream-token-rate";
import type { AssistantContentBlock } from "@/lib/types";

// CJK chars ~1 token each (GLM/DeepSeek/GPT-o200k); other chars ~4 chars/token.
const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u;
function estimateTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++;
    else rest++;
  }
  return cjk + rest / 4;
}

interface TokenEstimateCacheEntry {
  text: string;
  tokens: number;
}

export function getTokenEstimateText(block: AssistantContentBlock): string | null {
  if (block.type === "text") return block.text;
  if (block.type === "thinking") return block.thinking;
  if (block.type === "toolCall") return block.rawInput ?? JSON.stringify(block.input ?? {}) ?? "";
  return null;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function estimateUpdatedTokens(previous: TokenEstimateCacheEntry | undefined, text: string): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text);

  let baseTokens = previous.tokens;
  let suffixStart = previous.text.length;
  // A streamed delta can complete a surrogate pair that was counted as two
  // non-CJK code points in the previous update.
  if (
    suffixStart > 0
    && suffixStart < text.length
    && isHighSurrogate(previous.text.charCodeAt(suffixStart - 1))
    && isLowSurrogate(text.charCodeAt(suffixStart))
  ) {
    baseTokens -= 1 / 4;
    suffixStart--;
  }
  return baseTokens + estimateTokens(text.slice(suffixStart));
}

/** The count follows chunks. The rate samples the count every 300 ms. */
export function useStreamingMetrics(content: AssistantContentBlock[] | undefined, rateKey: string | null, sampleRate = true) {
  const cache = useRef(new Map<number, TokenEstimateCacheEntry>());
  const tokens = useMemo(() => {
    const next = new Map<number, TokenEstimateCacheEntry>();
    let total = 0;
    content?.forEach((block, index) => {
      const text = getTokenEstimateText(block);
      if (text === null) return;
      const tokens = estimateUpdatedTokens(cache.current.get(index), text);
      next.set(index, { text, tokens });
      total += tokens;
    });
    cache.current = next;
    return total;
  }, [content]);
  const latest = useRef(tokens);
  latest.current = tokens;
  const [rate, setRate] = useState<{ key: string | null; value: number } | null>(null);
  const sampling = sampleRate && tokens > 0;

  useEffect(() => {
    setRate(null);
    if (!sampling) return;
    let start: StreamRateStart | undefined;
    const timer = setInterval(() => {
      const now = Date.now();
      const tokens = latest.current;
      start ??= streamRateStart(rateKey, tokens, now);
      const value = streamTokensPerSecond(start, tokens, now);
      if (value === null) return;
      setRate((previous) =>
        previous?.key === rateKey && Object.is(previous.value, value) ? previous : { key: rateKey, value },
      );
    }, 300);
    return () => clearInterval(timer);
  }, [rateKey, sampling]);

  return { estimatedTokens: Math.round(tokens), tps: sampling && rate?.key === rateKey ? rate.value : null };
}
