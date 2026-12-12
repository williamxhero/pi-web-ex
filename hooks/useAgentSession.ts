"use client";

import type { AgentWireEvent, QueuedMessages } from "@/lib/agent-events";
export type { QueuedMessages } from "@/lib/agent-events";
import { useExtensionUi, type ExtensionUiDialogRequest } from "./useExtensionUi";
import { useNoticeQueue } from "./useNoticeQueue";
import { useSessionEventStream, type EventStreamGraceCheck } from "./useSessionEventStream";
import { useSessionModels, type NewSessionChoices, type SelectedModel, type ThinkingLevelOption } from "./useSessionModels";
export type { NewSessionChoices, ThinkingLevelOption } from "./useSessionModels";
import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import { stripAnsi } from "@/lib/ansi";
import type {
  AgentMessage,
  BlockingExtensionUiRequest,
  ExtensionStatusItem,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionContext,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UserMessage,
} from "@/lib/types";
import { normalizeToolCalls } from "@/lib/normalize";
import { AgentEventConnectionError } from "@/lib/agent-event-connection";
import { AgentCommandError, agentStatusUrl, EXTENSION_REPORTED_CODE, isManagedRunConflict, isPromptRejectedError, sendAgentCommand } from "@/lib/agent-client";
import { createSideChat, SIDE_REFUSAL_MESSAGES } from "@/lib/side-chat-client";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import { forkFailureMessage } from "@/lib/sidebar-actions";
import {
  deleteSessionViewSnapshot,
  getSessionQueue,
  getSessionViewSnapshot,
  saveSessionQueue,
  sessionViewCacheEpoch,
  setSessionViewSnapshot,
  snapshotCoversLoadedEntries,
  updateSessionViewToolPolicy,
} from "@/lib/session-view-cache";
import type { SessionToolPolicy } from "@/lib/chat-only";
import { clearDraft, getDraft, holdStoredDraft, parkedNewSessionDraftKey, rekeyDraft, restoreDraftSubmission, setDraft, type ChatDraft } from "@/lib/draft-store";
import { getPreferredToolPreset, setPreferredToolPreset } from "@/lib/tool-preset-preference";
import { CONFIGURED_TOOL_PRESET, getPresetFromToolNames, getPresetFromTools, getToolNamesForPreset, type ToolEntry, type ToolPreset } from "@/lib/tool-presets";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { mergeSessionStats, type SessionFileStats } from "@/lib/session-stats";
import { formatSessionSummary } from "@/lib/session-stats-format";
import { userMessageKey } from "@/lib/prompt-recovery";
import { carryMessageKeys, messageRenderKeys, remainingLiveMessages, withLiveUserEntryId, type DeliveredUserMessage } from "@/lib/message-keys";
import { createIdleMessageReads, entriesAfter } from "@/lib/idle-message-read";
import { isHiddenCustomMessage } from "@/lib/message-display";
import type { DebugClientSession } from "@/lib/debug-types";
import { peekPageId } from "@/lib/page-debug";
import type { Translate } from "@/lib/i18n/types";
import { isNestedToolExecutionEvent, isSystemMessageEvent, toolResultFromExecutionEnd } from "@/lib/agent-event-wire";
import { runStatePhase } from "@/lib/chat-phase-label";
import { getToolExecutionProgress } from "@/lib/tool-execution-progress";
import { CODEMODE_TOOL_NAME, getCodemodeProgress } from "@/lib/codemode-view";
import { extensionErrorMessage } from "@/lib/startup-issues";
import { bareMcpOpensSettings } from "@/lib/mcp-command";
import { copyText } from "@/lib/clipboard";
import { errorMessage } from "@/lib/errors";
import type { SettingsSection } from "@/lib/settings-navigation";
import { withTranscriptNotices } from "@/lib/transcript-notices";
import { applyToolClockEvent, endedToolClocks, NO_TOOL_CLOCKS, withoutToolClock, type ToolClocks } from "@/lib/tool-clock";
import {
  createStreamingStore,
} from "@/lib/streaming-message";

function isChatOnlySession(policy?: SessionToolPolicy | null): boolean {
  // Older normal-session and disk-only responses have just the persisted pin.
  return policy?.chatOnly ?? (policy?.toolNames?.length === 0);
}

export interface SessionData extends SessionToolPolicy {
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  /** Opaque freshness token for the session view cache (summary tree reads). */
  snapshotRevision?: string | null;
  diskRevision?: string | null;
  hasBranches?: boolean;
  /** Saved user/assistant history, including inherited side-chat turns outside this page. */
  hasConversation?: boolean;
  preservesLeaf?: boolean;
  requestedLeafExists?: boolean;
  /** "summary" when `tree` carries the body-free navigation format. */
  treeFormat?: "summary";
  context: SessionContext;
  /** Cumulative usage over ALL session-file entries (incl. compacted history). */
  stats?: SessionFileStats;
  /** True when GET ?force=1 dropped a stale live wrapper and rebuilt from disk. */
  wrapperRebuilt?: boolean;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

type AgentStateResponse = {
  model?: { provider: string; id: string };
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  /** Active time over the live wrapper's entries (the snapshot carries the same field). */
  totalActiveMs?: number;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  autoCompactionEnabled?: boolean;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  extensionFooter?: string[] | null;
  extensionHeader?: string[] | null;
  queuedMessages?: Partial<QueuedMessages> | null;
};

/** The messages without that one (by identity, its last occurrence); the same array when it is absent. */
function withoutMessage(messages: AgentMessage[], message: AgentMessage): AgentMessage[] {
  const index = messages.lastIndexOf(message);
  return index === -1 ? messages : [...messages.slice(0, index), ...messages.slice(index + 1)];
}

function countUserMessages(messages: readonly AgentMessage[], key: string): number {
  return messages.reduce((count, message) => (
    message.role === "user" && userMessageKey(message) === key ? count + 1 : count
  ), 0);
}

// The subscription and unmount cleanup must see the latest update even when
// React batches an incoming event with the switch to another session.
function withoutToolPartialOutput(outputs: ReadonlyMap<string, ToolResultMessage["content"]>, callId: string) {
  if (!outputs.has(callId)) return outputs;
  const next = new Map(outputs);
  next.delete(callId);
  return next;
}

function useTranscriptState<T>(initial: T) {
  const [value, render] = useState(initial);
  const ref = useRef(value);
  const set = useCallback((update: T | ((previous: T) => T)) => {
    const next = typeof update === "function" ? (update as (previous: T) => T)(ref.current) : update;
    ref.current = next;
    render(next);
  }, []);
  return [value, set, ref] as const;
}

function normalizeQueuedMessages(q?: Partial<QueuedMessages> | null): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [] };
}

export type AgentPhase =
  | { kind: "sending_prompt" }
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string; progress?: string }[]; finished?: number }
  | null;

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  showInSuggestions?: boolean;
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats" | "openSettings" | "compact" | "openSideChat" };

/**
 * A `!` command on its way into the transcript: running, or finished during a run, whose
 * result pi holds until the run ends (`recordBashResult`) and writes before `agent_settled`.
 * The first session read after the run's end has it, and the card goes then.
 */
export interface PendingBash {
  command: string;
  excludeFromContext: boolean;
  /** When it started, the card's identity (its expanded state is per card). */
  startedAt: number;
  /** What the command printed so far, the tail of the wrapper's `bash_output` snapshots; the result replaces it. */
  liveOutput?: string;
  result?: { output: string; exitCode?: number; cancelled?: boolean; truncated?: boolean; fullOutputPath?: string };
}

/** How a run ended, for the completion sound and notifications. */
export interface AgentEndInfo {
  /** The run was stopped (Esc, Stop, another client's abort), not finished: nothing to announce. */
  aborted: boolean;
  /**
   * Subagents of this session are still at work and will report back with a run of their own:
   * the task is not done yet, so nothing to announce either (#1434).
   */
  subagentsActive?: boolean;
}

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  newSessionDraftKey: string | null;
  /** A run ended; `aborted` when it was stopped rather than finished (pi's `agent_settled.aborted`). */
  onAgentEnd?: (end: AgentEndInfo) => void;
  /** An extension's `ctx.shutdown()` ended this session's runtime, as pi quits. Its file may remain. */
  onSessionEnded?: (sessionId: string) => void;
  /** A top-level tool call finished; the files it touched may have changed. */
  onToolEnd?: (toolName: string) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  /** A fork to open. `session` is its row when it may belong to another project (a fork into another folder). */
  onSessionForked?: (newSessionId: string, session?: SessionInfo) => void;
  /** `/side`: a side chat was forked from this session; open its tab. The
   *  prompt argument, if any, seeds the new chat's composer. */
  onSideSession?: (session: SessionInfo, prompt: string | null) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void, locked: boolean, hasBranches?: boolean) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  /** Registers an action that lazily starts the session and loads its prompt and tools. */
  onSystemInfoLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  /** Registers the debug panel's reader of this page's stream and lease: it reads refs only, never a request. */
  onDebugSnapshotReaderChange?: (reader: (() => DebugClientSession) | null) => void;
  onSessionStatsPanelOpen?: () => void;
  sessionDetailsRequested?: boolean;
  /** Opens Settings on a section; a bare `/mcp` the built-in MCP extension owns opens Settings › MCP. */
  onOpenSettings?: (section: SettingsSection) => void;
  setToolPreset?: (preset: ToolPreset) => void;
  deferInitialScroll?: boolean;
  /** Main chat lifts Tasks out of the normal extension widget shelf. */
  projectTasks?: boolean;
  /** A prompt was sent: the transcript anchors its message (useTranscriptScroll's `anchorPrompt`). */
  onPromptSent?: () => void;
  /** Streamed output arrived: the transcript follows it at the tail (`followLiveOutput`). */
  onStreamOutput?: () => void;
  /** A fresh composer's model and reasoning picks to start with: the composer it replaces had them. */
  initialNewSessionChoices?: NewSessionChoices | null;
  /** A fresh composer reports its own model and reasoning picks, on mount and as they change. */
  onNewSessionChoicesChange?: (choices: NewSessionChoices) => void;
  /** The page's translator, for the notices the hook writes itself. */
  t: Translate;
}

// Session id -> user entry being edited. ChatWindow remounts per session, so a
// pending edit lives here as long as that session's in-memory draft does.
const pendingHistoryEdits = new Map<string, string>();
// The target lives only in this page, so its draft text is never stored: after
// a reload the rewritten message would join the branch instead of forking it.
const historyEditDraftHolds = new Map<string, () => void>();

function setPendingHistoryEdit(sessionId: string, entryId: string | null): void {
  if (entryId) {
    pendingHistoryEdits.set(sessionId, entryId);
    if (!historyEditDraftHolds.has(sessionId)) historyEditDraftHolds.set(sessionId, holdStoredDraft(sessionId));
    return;
  }
  pendingHistoryEdits.delete(sessionId);
  historyEditDraftHolds.get(sessionId)?.();
  historyEditDraftHolds.delete(sessionId);
}

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
const BASH_STATE_RECONCILE_MS = 1_000;
// This page's id, the `?holder=` of its event streams: lib/page-debug.ts.
export { peekPageId };
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  setText: (text: string) => void;
  pasteText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  replaceMessage: (message: UserMessage) => void;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  restoreSubmission: (text: string, images?: Array<{ data: string; mimeType: string }>, targetDraftKey?: string) => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

/**
 * A normal send whose prompt request failed without the server's refusal (#1432):
 * what to give back should the server turn out never to have got it.
 */
type UnconfirmedSend = {
  runId: number;
  sid: string;
  message: string;
  images?: AttachedImage[];
  draftKey: string | undefined;
  /** A fresh composer's: the cwd's parked draft, which the next fresh composer there takes back. */
  parkedDraftKey: string | null;
  /** The view's last saved entry when the prompt was sent: the prompt can only show up after it. */
  lastEntryIdAtSend: string | null;
  /** User messages with the same text the view already had after that entry (sent before, not saved yet when read). */
  sameTextAfterSend: number;
  /** The optimistic bubble, dropped with its text's return once a read shows the prompt is not there. */
  bubble: AgentMessage;
  /** userMessageKey() of the optimistic bubble: the user message the prompt becomes. */
  key: string;
  /** A slash command: an extension command or template need not become that user message. */
  command: boolean;
};
// A POST can finish after a different instance of the same chat has opened.
const sendRecoveryViews = new Set<{
  sid: string;
  dropBubble: (bubble: AgentMessage) => void;
  restoreSubmission: ChatInputHandle["restoreSubmission"];
}>();

/** `clear_queue` and `abort`: queued texts, plus the images of prompts parked behind a compaction. */
type RecalledPrompts = { steering?: string[]; followUp?: string[]; images?: Array<{ data: string; mimeType: string }> };

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

/** A session's state read with its history (`loadSession(…, includeState)`). */
type LoadedAgentState = { running: boolean; state?: AgentStateResponse };

/**
 * What a session read came to: its history `loaded` (with the state read, when asked for and
 * answered), the session `missing` (404), `stale` (the hook moved to another session while it
 * ran), or an `error`. A caller that acts on a read having happened checks `loaded`.
 */
type SessionLoad =
  | { status: "loaded"; agentState: LoadedAgentState | null }
  | { status: "missing" | "stale" | "error" };

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, newSessionDraftKey, onAgentEnd, onSessionEnded, onToolEnd, onAttentionNeeded, onSessionCreated, onSessionForked, onSideSession,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsPanelOpen,
    onOpenSettings, onDebugSnapshotReaderChange, onPromptSent, onStreamOutput,
  } = opts;

  const isNew = session === null && newSessionCwd !== null;
  const initialChoices = isNew ? opts.initialNewSessionChoices ?? null : null;

  const [initialSnapshot] = useState(() => session ? getSessionViewSnapshot(session.id) : null);
  const lastCacheWriteEpoch = useRef(sessionViewCacheEpoch());
  const [data, setData] = useState<SessionData | null>(() => initialSnapshot ? {
    sessionId: initialSnapshot.sessionId,
    filePath: session?.path ?? "",
    totalActiveMs: initialSnapshot.totalActiveMs ?? 0,
    tree: (initialSnapshot.summaryTree ?? []) as SessionData["tree"],
    leafId: initialSnapshot.leafId,
    context: initialSnapshot,
    hasBranches: initialSnapshot.hasBranches,
    hasConversation: initialSnapshot.hasConversation,
    toolNames: initialSnapshot.toolNames,
    chatOnly: initialSnapshot.chatOnly,
    stats: initialSnapshot.stats as SessionData["stats"],
  } : null);
  const [loading, setLoading] = useState(!isNew && !initialSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(initialSnapshot?.leafId ?? null);
  const [messages, setMessages, messagesRef] = useTranscriptState<AgentMessage[]>(initialSnapshot?.messages ?? []);
  const [activeToolResults, setActiveToolResults] = useState<Map<string, ToolResultMessage>>(new Map());
  // Keep the last output snapshot for a failure after the canonical error arrives.
  const [toolPartialOutputs, setToolPartialOutputs] = useState<ReadonlyMap<string, ToolResultMessage["content"]>>(() => new Map());
  // Running tool calls' clocks, on `performance.now()` (lib/tool-clock.ts).
  const [toolClocks, setToolClocks] = useState<ToolClocks>(NO_TOOL_CLOCKS);
  const [entryIds, setEntryIds, entryIdsRef] = useTranscriptState<string[]>(initialSnapshot?.entryIds ?? []);
  // Entry ids that took over a run's message keys when the file was read again (lib/message-keys.ts).
  const [messageKeyAliases, setMessageKeyAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Entry ids of user messages sent during the run, for their "New session" only (withLiveUserEntryId()).
  const [liveUserEntryIds, setLiveUserEntryIds] = useState<ReadonlyMap<AgentMessage, string>>(() => new Map());
  const [historyCursor, setHistoryCursor] = useState<string | null>(initialSnapshot?.oldestEntryId ?? null);
  const [hasEarlierMessages, setHasEarlierMessages] = useState(initialSnapshot?.hasMore ?? false);
  const [earlierTurnCount, setEarlierTurnCount] = useState(initialSnapshot?.turnsBefore ?? 0);
  // Outside React state: a streamed chunk must not re-render the whole chat (see StreamingStore).
  const [streamingStore] = useState(createStreamingStore);
  const dispatch = streamingStore.dispatch;
  const [agentRunning, setAgentRunning] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<PendingBash | null>(null);
  const [toolPreset, setToolPreset] = useState<ToolPreset>(() => initialSnapshot?.toolNames === undefined
    ? CONFIGURED_TOOL_PRESET : getPresetFromToolNames(initialSnapshot.toolNames));
  const [promptMissingCwd, setPromptMissingCwd] = useState<string | null>(null);
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  // Active time read from the live state, with the session it belongs to: the
  // panel's snapshot is older than the transcript on screen, and this is what
  // keeps the value current while a run appends entries (#1334).
  const [liveTotalActiveMs, setLiveTotalActiveMs] = useState<{ sessionId: string; value: number } | null>(null);
  const contextUsageRequestIdRef = useRef(0);
  // Highest request id whose reply was applied. A reply applies only when it
  // is newer, so a failed newer read never discards an older good one.
  const contextUsageAppliedIdRef = useRef(0);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const [autoCompactionEnabled, setAutoCompactionEnabled] = useState(true);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [compactCancelled, setCompactCancelled] = useState(false);
  const compactionEventVersion = useRef(0);
  const pendingManualCompaction = useRef<{ sid: string; eventVersion: number; historyRead?: Promise<SessionLoad> } | null>(null);
  const [agentPhase, setAgentPhase, agentPhaseRef] = useTranscriptState<AgentPhase>(null);
  // Display the last observed wait on this view while the new subscription starts.
  // Only the server determines whether a run actually owns the composer.
  const [restoredPhase, setRestoredPhase] = useState(initialSnapshot?.liveTailPhase ?? null);
  const restoringLiveTail = useRef(initialSnapshot?.liveTailPhase !== undefined);
  const restoredPhaseRef = useRef(restoredPhase);
  restoredPhaseRef.current = restoredPhase;
  const [checkingLiveHistory, setCheckingLiveHistory] = useState(false);
  const [liveBranchMismatch, setLiveBranchMismatch] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const { notices, addNotice, setNoticePaused } = useNoticeQueue();
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const extensionWidgetEventVersion = useRef(0);
  const tasksEventVersion = useRef(0);
  const tasksSnapshotAppliedId = useRef(0);
  const [tasksWidget, setTasksWidget] = useState<ExtensionWidgetItem>();
  const projectTasks = opts.projectTasks === true;
  const [initialQueue] = useState(() => normalizeQueuedMessages(session ? getSessionQueue(session.id) : undefined));
  const [queuedMessages, setQueuedMessages, queuedMessagesRef] = useTranscriptState(initialQueue);
  const queueEventVersion = useRef(0);
  const queueSnapshotAppliedId = useRef(0);
  const applyQueueEvent = useCallback((queue?: Partial<QueuedMessages>) => {
    queueEventVersion.current++;
    setQueuedMessages(normalizeQueuedMessages(queue));
  }, [setQueuedMessages]);
  const applyQueueSnapshot = useCallback((queue: AgentStateResponse["queuedMessages"], requestId: number, eventVersion: number) => {
    if (queue === undefined || queueEventVersion.current !== eventVersion || requestId <= queueSnapshotAppliedId.current) return;
    queueSnapshotAppliedId.current = requestId;
    setQueuedMessages(normalizeQueuedMessages(queue));
  }, [setQueuedMessages]);

  const isCompactingRef = useRef(false);
  const extensionUiCountRef = useRef(0);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const {
    openExtensionUiCount, extensionUiWaiting, extensionDialog, waitingExtensionDialogCount, waitingCustomUis, longLivedCustomUis,
    extensionStatuses, extensionWidgets, extensionFooter, extensionHeader, webCardWaits, webCardFallbacks, webCardsRevision,
    handleExtensionUiRequest: handleExtensionUi, removeExtensionDialog, extensionUiConnected, dropExtensionUiRequests, applyExtensionStatusRead, applyExtensionWidgets, applyExtensionDisplays,
    sendExtensionCustomInput, answerWebCard, messageWebCard, fallBackWebCard,
  } = useExtensionUi({ sessionIdRef, stateRequestIdRef: contextUsageRequestIdRef, addNotice, onAttentionNeeded, chatInputRef: opts.chatInputRef });
  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    if (request.method === "setWidget") {
      if (projectTasks && request.widgetKey === "tasks") {
        if (!sessionHookMountedRef.current || !sessionIdRef.current) return;
        tasksEventVersion.current++;
        setTasksWidget(request.widgetLines === undefined ? undefined : {
          key: request.widgetKey, lines: request.widgetLines, placement: request.widgetPlacement ?? "aboveEditor",
        });
        return;
      }
      extensionWidgetEventVersion.current++;
    }
    handleExtensionUi(request);
  }, [handleExtensionUi, projectTasks]);
  // The id commands go to, as state: a fresh composer's session has one before the page's
  // `session` does (its first prompt may still be out, held by a command's custom UI).
  const [commandSessionId, setCommandSessionId] = useState<string | null>(session?.id ?? null);
  const endedSessionRef = useRef<string | null>(null);
  const sessionPropIdRef = useRef<string | null>(session?.id ?? null);
  // The saved resource policy is independent of the picker's live tool display.
  const toolPolicyRef = useRef<SessionToolPolicy>({ toolNames: initialSnapshot?.toolNames, chatOnly: initialSnapshot?.chatOnly });
  const [chatOnly, setChatOnly] = useState(() => isChatOnlySession(initialSnapshot));
  // History policy and live tool/state reads have different freshness rules.
  const toolPolicyGeneration = useRef(0);
  const toolChangeGeneration = useRef(0);
  const toolChangePending = useRef(false);
  const pendingSystemInfoRead = useRef<AbortController | null>(null);
  const agentRunningRef = useRef(false);
  const sdkAgentActiveRef = useRef(false);
  const rpcPromptPendingRef = useRef(false);
  const notifiedPromptRunIdRef = useRef(-1);
  const bashRunningRef = useRef(false);
  /** The session read under way when a `!` result was held for the run's end (`PendingBash`). */
  const deferredBashReadSeqRef = useRef(0);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentWireEvent) => void) | null>(null);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const handleNavigateRef = useRef<((entryId: string) => Promise<boolean>) | undefined>(undefined);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  // The command list as last loaded, and the get_commands request under way, if
  // any. A bare /mcp reads them to tell whose /mcp it is (handleBuiltinSlashCommand).
  // The generation moves on with every request and every clear, and only a request
  // still current writes its answer: one that set_tools outdated (or a newer request)
  // would otherwise put back the list of a session that is no longer there.
  const slashCommandsRef = useRef<SlashCommandInfo[]>([]);
  const slashCommandsLoadRef = useRef<Promise<SlashCommandInfo[] | null> | null>(null);
  const slashCommandsGenerationRef = useRef(0);
  const newSessionPromotedRef = useRef(false);
  const promptRunIdRef = useRef(0);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  // The optimistic bubble itself, set with its key.
  const optimisticUserMessageRef = useRef<AgentMessage | null>(null);
  // The last user message_end shown, until the wrapper's user_message_entry names its entry.
  const deliveredUserMessageRef = useRef<DeliveredUserMessage | null>(null);
  // A queued acknowledgement may arrive after the stream has delivered its bubble.
  const deliveredOptimisticBubbles = useRef(new WeakSet<AgentMessage>());
  // The run whose prompt the server is known to have got: one of its events
  // (agent_start, prompt_done, queue_update, its user message) arrived, maybe
  // before its request failed. Later ones clear the unconfirmed record itself.
  const landedPromptRunIdRef = useRef<number | null>(null);
  const unconfirmedSendRef = useRef<UnconfirmedSend | null>(null);
  // The context the newest session read found, and the order its request
  // started in: only a read started after the run settled can settle it.
  const presentationRef = useRef({
    generation: 0,
    explicitLeaf: initialSnapshot?.historyView === "branch",
    paged: initialSnapshot?.historyView === "paged" || Boolean(opts.deferInitialScroll),
  });
  const liveStateGeneration = useRef(0);
  const stateReadSequence = useRef(0);
  const diskPreviewRef = useRef(initialSnapshot?.diskRevision ? initialSnapshot : null);
  const sessionReadSeqRef = useRef(0);
  // Unlike the prompt id, this also moves when the transcript advances within a run.
  const liveTranscriptVersionRef = useRef(0);
  // After reconnect, completed events may advance beyond what the page has
  // loaded. The catch-up read owns that committed suffix until it is contiguous.
  const liveHistorySyncRef = useRef<{ sid: string; runId: number; pending: boolean; controller: AbortController } | null>(null);
  const historyReadyRef = useRef(Boolean(initialSnapshot));
  const cancelLiveHistorySync = useCallback(() => {
    liveHistorySyncRef.current?.controller.abort();
    liveHistorySyncRef.current = null;
  }, []);
  const liveBranchMismatchRef = useRef(false);
  const updateLiveBranchMismatch = useCallback((mismatch: boolean) => {
    liveBranchMismatchRef.current = mismatch;
    setLiveBranchMismatch(mismatch);
  }, []);
  // Reads started up to this one predate a run's end (invalidateSessionReads()).
  const readsBeforeRunEndRef = useRef(0);
  const lastReadContextRef = useRef<{ sid: string; seq: number; messages: AgentMessage[]; entryIds: string[] } | null>(null);
  const markPromptLanded = useCallback(() => {
    landedPromptRunIdRef.current = promptRunIdRef.current;
    if (unconfirmedSendRef.current?.runId === promptRunIdRef.current) unconfirmedSendRef.current = null;
    if (agentPhaseRef.current?.kind === "sending_prompt") setAgentPhase({ kind: "waiting_model" });
  }, [agentPhaseRef, setAgentPhase]);
  const draftKeyAliasesRef = useRef(new Map<string, string>());
  const sessionHookMountedRef = useRef(true);
  // Set once loadSession exists below: a model switch reloads the session.
  const loadSessionRef = useRef<(sid: string, showLoading?: boolean, includeState?: boolean) => Promise<unknown>>(async () => false);
  const {
    modelNames, modelList, modelError, modelsMissingCwd, modelScopeWarnings, isModelScopeActive, allModelList,
    modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, newSessionThinkingLevel,
    newSessionDefaultModel, savedDefaultThinkingLevel, currentModel, displayModel, displayThinkingLevel, modelSwitching,
    newSessionModelOverrideRef, thinkingLevelOverrideRef,
    setPendingModel, syncLiveModel, applySessionRead, applyNewSessionStartState,
    loadModels, loadAllModels, handleModelChange, handleSetDefaultModel, handleThinkingLevelChange, handleSetDefaultThinkingLevel,
  } = useSessionModels({
    isNew,
    session,
    newSessionCwd,
    context: data
      ? { model: data.context.model, thinkingLevel: data.context.thinkingLevel, messageCount: data.context.messages.length }
      : undefined,
    initialChoices,
    modelsRefreshKey,
    onNewSessionChoicesChange: opts.onNewSessionChoicesChange,
    addNotice,
    sessionIdRef,
    ensuringNewSessionRef,
    agentRunningRef,
    bashRunningRef,
    sessionHookMountedRef,
    loadSessionRef,
  });
  const missingCwd = promptMissingCwd ?? modelsMissingCwd;
  // In-flight session reads, keyed by session id (or force:<id> for fresh reads).
  const loadFlightsRef = useRef(new Map<string, { promise: Promise<SessionLoad>; runId: number; version: number; presentation: number; settled: boolean }>());
  // Latest settled view state, readable from the unmount cleanup without
  // re-subscribing it. Assigned every render like sessionPropIdRef below.
  const dataRef = useRef<SessionData | null>(null);
  // The server revision of the history window on screen: a cache restore or an
  // applied read sets it. The view cache can hold a snapshot this chat never
  // showed (a sidebar read-ahead landing after the chat mounted), so a read is
  // compared against this, not against the cache.
  const shownRevisionRef = useRef<{ sid: string; revision: string } | null>(null);
  const activeLeafIdRef = useRef<string | null>(null);
  const historyCursorRef = useRef<string | null>(null);
  const hasEarlierMessagesRef = useRef(false);
  const earlierTurnCountRef = useRef(0);

  sessionPropIdRef.current = session?.id ?? null;
  dataRef.current = data;
  activeLeafIdRef.current = activeLeafId;
  historyCursorRef.current = historyCursor;
  hasEarlierMessagesRef.current = hasEarlierMessages;
  earlierTurnCountRef.current = earlierTurnCount;
  isCompactingRef.current = isCompacting;
  extensionUiCountRef.current = openExtensionUiCount;

  // What the end of a left session's stream grace finds (useSessionEventStream):
  // a run under way shows here and keeps the stream; a compaction checks again.
  const checkGraceEnd = async (sid: string, isCurrent: () => boolean): Promise<EventStreamGraceCheck> => {
    const res = await fetch(agentStatusUrl(sid));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
    if (!isCurrent()) return "keep";
    const state = data.state;
    syncLiveModel(state);
    if (data.running && state && (state.isStreaming || state.isPromptRunning)) {
      sdkAgentActiveRef.current = Boolean(state.isStreaming);
      rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
      agentRunningRef.current = true;
      setAgentRunning(true);
      setAgentPhase((prev) => runStatePhase(prev, Boolean(state.isStreaming)));
      return "keep";
    }
    if (data.running && state?.isCompacting) {
      setIsCompacting(true);
      return "poll";
    }
    return "close";
  };
  const readAfterReattachRef = useRef<(sid: string) => void>(() => {});
  const {
    ensureEventsConnected, maintainEventsConnected, closeEvents,
    cancelEventStreamGrace, scheduleEventStreamClose, withSessionStartStream,
  } = useSessionEventStream({
    selectedSessionId: session?.id,
    idle: !agentRunning && !bashRunning && !isCompacting && openExtensionUiCount === 0,
    sessionIdRef,
    sessionPropIdRef,
    endedSessionRef,
    sessionHookMountedRef,
    agentRunningRef,
    bashRunningRef,
    isCompactingRef,
    extensionUiCountRef,
    onEvent: (event) => handleAgentEventRef.current?.(event),
    onInterrupted: () => dispatch({ type: "pause-rate" }),
    checkGraceEnd,
    onReattached: (sid) => readAfterReattachRef.current(sid),
    onDebugSnapshotReaderChange,
  });

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;
  const applyToolPolicy = useCallback((policy: SessionToolPolicy, syncPreset = true) => {
    const current = toolPolicyRef.current;
    const { toolNames, chatOnly } = policy;
    const changed = isChatOnlySession(policy) !== isChatOnlySession(current)
      || toolNames?.length !== current.toolNames?.length
      || toolNames?.some((name, index) => name !== current.toolNames?.[index]);
    toolPolicyRef.current = { toolNames, chatOnly };
    setChatOnly(isChatOnlySession(policy));
    if (changed || syncPreset) setToolPresetState(toolNames === undefined ? CONFIGURED_TOOL_PRESET : getPresetFromToolNames(toolNames));
    return changed;
  }, [setToolPresetState]);

  const persistToolPolicy = useCallback((sid: string) => {
    const policy = toolPolicyRef.current;
    setData((previous) => previous?.sessionId === sid ? { ...previous, ...policy } : previous);
    updateSessionViewToolPolicy(sid, policy);
  }, []);

  const invalidateRemoteToolReads = useCallback(() => {
    toolChangeGeneration.current++;
    // The panel RPCs may have reached either runtime. Retry only an active
    // panel load; an unopened panel must not issue requests on its own.
    pendingSystemInfoRead.current?.abort();
  }, []);

  useLayoutEffect(() => {
    if (isNew && !sessionIdRef.current) setToolPresetState(getPreferredToolPreset());
  }, [isNew, setToolPresetState]);

  const composerDraftKey = session?.id ?? newSessionDraftKey ?? undefined;

  const resolveComposerDraftKey = useCallback((key: string | undefined) => {
    if (!key) return undefined;
    let resolved = key;
    const visited = new Set<string>();
    while (!visited.has(resolved)) {
      visited.add(resolved);
      const next = draftKeyAliasesRef.current.get(resolved);
      if (!next) break;
      resolved = next;
    }
    return resolved;
  }, []);

  const restoreSubmission = useCallback((
    text: string,
    images: Array<{ data: string; mimeType: string }> | undefined,
    targetDraftKey: string | undefined,
  ) => {
    const draftImages = images?.map(({ data, mimeType }) => ({ data, mimeType }));
    const destinationDraftKey = resolveComposerDraftKey(targetDraftKey);
    if (
      !sessionHookMountedRef.current
      && !newSessionPromotedRef.current
      && targetDraftKey === newSessionDraftKey
    ) return;
    const input = opts.chatInputRef?.current;
    if (input) {
      input.restoreSubmission(text, draftImages, destinationDraftKey);
    } else if (destinationDraftKey) {
      restoreDraftSubmission(destinationDraftKey, text, draftImages);
    }
  }, [newSessionDraftKey, opts.chatInputRef, resolveComposerDraftKey]);

  // Editing a past message only prefills the composer; the branch moves when it is sent,
  // so cancelling or reloading never hides the rest of the conversation.
  const [editEntryId, setEditEntryId] = useState(() => {
    const sid = session?.id;
    if (sid && !getDraft(sid)) setPendingHistoryEdit(sid, null);
    return (sid && pendingHistoryEdits.get(sid)) || null;
  });
  const setEdit = useCallback((entryId: string | null) => {
    if (!session?.id) return;
    setPendingHistoryEdit(session.id, entryId);
    setEditEntryId(entryId);
  }, [session?.id]);
  const handleEditContent = useCallback((message: UserMessage, entryId: string) => {
    if (!session?.id) return;
    opts.chatInputRef?.current?.replaceMessage(message);
    setEdit(entryId);
  }, [opts.chatInputRef, session?.id, setEdit]);
  const cancelEdit = useCallback(() => setEdit(null), [setEdit]);

  const sessionStats = useMemo(() => {
    // Active time is a monotone sum over the session's entries, so of the two
    // readings the larger one is the newer one: the live state leads while a run
    // appends entries behind the panel's snapshot, and the snapshot leads after
    // a compaction or a reload, which install a newer one without reading the
    // state (#1334).
    const snapshotActiveMs = data?.totalActiveMs;
    const liveActiveMs = liveTotalActiveMs && liveTotalActiveMs.sessionId === data?.sessionId
      ? liveTotalActiveMs.value
      : undefined;
    const totalActiveMs = snapshotActiveMs === undefined && liveActiveMs === undefined
      ? undefined
      : Math.max(snapshotActiveMs ?? 0, liveActiveMs ?? 0);
    if (sessionStatsOverride) {
      return {
        ...sessionStatsOverride,
        totalActiveMs,
        ...(contextUsage ? { contextUsage } : {}),
      };
    }
    const fileStats = data?.stats;
    const stats = mergeSessionStats(fileStats, data?.context.messages ?? [], messages);
    if (stats.tokens.total === 0 && messages.length === 0 && !fileStats) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      ...stats,
      totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, liveTotalActiveMs, data?.sessionId, data?.context.messages, data?.filePath, data?.totalActiveMs, data?.stats, session?.id, session?.name]);

  const applyLiveUsage = useCallback((state: AgentStateResponse | undefined, sid: string, runId: number, requestId: number) => {
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid
      || promptRunIdRef.current !== runId || requestId <= contextUsageAppliedIdRef.current) return;
    contextUsageAppliedIdRef.current = requestId;
    if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
    if (typeof state?.totalActiveMs === "number") setLiveTotalActiveMs({ sessionId: sid, value: state.totalActiveMs });
  }, []);

  const applyTasksSnapshot = useCallback((state: AgentStateResponse | undefined, sid: string, version: number, requestId: number) => {
    // An unrelated widget doesn't supersede Tasks. A live Tasks event (even a
    // removal), or a newer applied snapshot, wins over an in-flight read.
    if (!projectTasks || state?.extensionWidgets === undefined || !sessionHookMountedRef.current
      || sessionIdRef.current !== sid || endedSessionRef.current === sid
      || version !== tasksEventVersion.current || requestId <= tasksSnapshotAppliedId.current) return;
    tasksSnapshotAppliedId.current = requestId;
    setTasksWidget(state.extensionWidgets?.find((widget) => widget.key === "tasks"));
  }, [projectTasks]);

  const applyWidgetSnapshot = useCallback((state: AgentStateResponse | undefined, widgetVersion: number) => {
    if (widgetVersion === extensionWidgetEventVersion.current) {
      applyExtensionWidgets(state?.extensionWidgets?.filter((widget) => !projectTasks || widget.key !== "tasks"));
    }
  }, [applyExtensionWidgets, projectTasks]);

  const refreshContextUsage = useCallback(async (sid: string, includeWidgets = false, readQueue = false) => {
    const runId = promptRunIdRef.current;
    const requestId = ++contextUsageRequestIdRef.current;
    const widgetVersion = extensionWidgetEventVersion.current;
    const tasksVersion = tasksEventVersion.current;
    const queueVersion = queueEventVersion.current;
    try {
      const res = await fetch(agentStatusUrl(sid));
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      applyLiveUsage(data.state, sid, runId, requestId);
      // Widgets do not have a connected snapshot; keep their existing read path.
      if (includeWidgets && sessionHookMountedRef.current && sessionIdRef.current === sid && endedSessionRef.current !== sid) {
        applyExtensionStatusRead(data.state?.extensionStatuses, requestId, true);
        applyWidgetSnapshot(data.state, widgetVersion);
        applyTasksSnapshot(data.state, sid, tasksVersion, requestId);
        if (readQueue && promptRunIdRef.current === runId) {
          applyQueueSnapshot(data.running === false ? null : data.state?.queuedMessages, requestId, queueVersion);
        }
      }
    } catch {
      // A later message or the running-state poll retries the usage read.
    }
  }, [applyExtensionStatusRead, applyLiveUsage, applyQueueSnapshot, applyTasksSnapshot, applyWidgetSnapshot]);

  const loadSelectedState = useCallback(async (sid: string) => {
    const runId = promptRunIdRef.current;
    const stateGeneration = liveStateGeneration.current;
    const stateRead = ++stateReadSequence.current;
    const widgetVersion = extensionWidgetEventVersion.current;
    const tasksVersion = tasksEventVersion.current;
    const queueVersion = queueEventVersion.current;
    const usageRequestId = ++contextUsageRequestIdRef.current;
    try {
      const stateRes = await fetch(`/api/sessions/${encodeURIComponent(sid)}/state`);
      if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
      const agentState = await stateRes.json() as { running: boolean; state?: AgentStateResponse };
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid || endedSessionRef.current === sid
        || promptRunIdRef.current !== runId || liveStateGeneration.current !== stateGeneration
        || stateReadSequence.current !== stateRead) return null;
      const liveState = agentState.state;
      if (!liveState?.isStreaming && !liveState?.isPromptRunning) setRestoredPhase(null);
      syncLiveModel(liveState);
      if (!liveState) {
        if (!agentState.running) applyQueueSnapshot(null, usageRequestId, queueVersion);
        return agentState;
      }
      applyLiveUsage(liveState, sid, runId, usageRequestId);
      if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
      applyExtensionStatusRead(liveState.extensionStatuses, usageRequestId);
      applyWidgetSnapshot(liveState, widgetVersion);
      applyTasksSnapshot(liveState, sid, tasksVersion, usageRequestId);
      applyQueueSnapshot(liveState.queuedMessages, usageRequestId, queueVersion);
      if (liveState.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(liveState.autoCompactionEnabled ?? true);
      return agentState;
    } catch (e) {
      console.error("Failed to load agent state:", e);
      return null;
    }
  }, [applyExtensionStatusRead, applyLiveUsage, applyQueueSnapshot, applyTasksSnapshot, applyWidgetSnapshot, syncLiveModel]);

  const rereadAfterRunEnd = (sid: string, showLoading: boolean, includeState: boolean) => (
    loadSessionRef.current(sid, showLoading, includeState) as Promise<SessionLoad>
  );

  // A run's end makes every read already out stale: the end's own read, and any
  // caller after it, must not share one started before (the reconnect's read,
  // #2070). Those still out read again when they return.
  const invalidateSessionReads = (sid: string) => {
    readsBeforeRunEndRef.current = sessionReadSeqRef.current;
    loadFlightsRef.current.delete(sid);
    loadFlightsRef.current.delete(`force:${sid}`);
  };

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, options?: { force?: boolean; checkDisk?: boolean; metadataOnly?: boolean; restoreHistory?: boolean; settled?: boolean; afterAttach?: boolean }) => {
    const runId = promptRunIdRef.current;
    const presentation = presentationRef.current.generation;
    let policyGeneration = toolPolicyGeneration.current;
    const flightKey = options?.force ? `force:${sid}` : options?.afterAttach ? `attach:${sid}` : options?.checkDisk ? `check:${sid}` : options?.metadataOnly ? `metadata:${sid}` : sid;
    const inflight = options?.force || options?.afterAttach ? undefined : loadFlightsRef.current.get(flightKey);
    if (inflight?.runId === runId && inflight.version === liveTranscriptVersionRef.current
      && inflight.presentation === presentation && (!options?.settled || inflight.settled)) {
      const load = await inflight.promise;
      return includeState && load.status === "loaded" && !load.agentState ? { status: "loaded" as const, agentState: await loadSelectedState(sid) } : load;
    }
    // A settled run or a newly attached stream may cover events the earlier
    // request missed. Do not wait for it or let it replace the newer history.
    if (options?.settled || options?.afterAttach) liveTranscriptVersionRef.current++;
    const version = liveTranscriptVersionRef.current;
    const catchUp = options?.afterAttach ? liveHistorySyncRef.current : null;
  const flight = (async (): Promise<SessionLoad> => {
    let messagesLoaded = false;
    const readSeq = ++sessionReadSeqRef.current;
    const cacheEpoch = sessionViewCacheEpoch();
    const preview = diskPreviewRef.current;
    const current = () => sessionHookMountedRef.current && sessionIdRef.current === sid && endedSessionRef.current !== sid;
    const branchAtStart = presentationRef.current.explicitLeaf;
    const requestedLeaf = activeLeafIdRef.current;
    const ownsSelection = () => current() && runId === promptRunIdRef.current && !catchUp?.controller.signal.aborted
      && (presentation === presentationRef.current.generation || (catchUp && liveHistorySyncRef.current === catchUp
        && branchAtStart === presentationRef.current.explicitLeaf && requestedLeaf === activeLeafIdRef.current));
    const ownsPresentation = () => ownsSelection() && version === liveTranscriptVersionRef.current;
    // Preflight compaction can finish before pi inserts the optimistic prompt
    // into its history. Only settlement may replace that still-pending bubble.
    const awaitingPrompt = !options?.settled && optimisticUserMessageKeyRef.current !== null;
    // pi writes a `!` result held during a run before the run settles: a read
    // started once the run is over has it, and the card that showed it goes.
    const afterRun = !agentRunningRef.current;
    try {
      if (showLoading) setLoading(true);
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tree: "summary" });
      if (options?.force) params.set("force", "1");
      if (options?.checkDisk && preview?.diskRevision) {
        params.set("ifDiskRevision", preview.diskRevision);
        if (preview.leafId) params.set("ifDiskLeaf", preview.leafId);
      }
      const localPrompt = runId !== 0 && !liveBranchMismatchRef.current;
      const restoringHistory = requestedLeaf !== null && ((options?.restoreHistory
        && (branchAtStart || presentationRef.current.paged)) || (options?.settled
        && (presentationRef.current.paged || (!localPrompt && branchAtStart))));
      const preservedLeaf = preview?.leafId ?? (restoringHistory ? requestedLeaf : null);
      if (preservedLeaf) params.set("preserveLeaf", preservedLeaf);
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`, { signal: catchUp?.controller.signal });
      if (!current()) return { status: "stale" };
      const rebuilt = sessionReadSeqRef.current === readSeq && res.headers.get("x-pi-wrapper-rebuilt") === "1";
      if (rebuilt) {
        if (policyGeneration === toolPolicyGeneration.current) {
          policyGeneration = ++toolPolicyGeneration.current;
          invalidateRemoteToolReads();
        }
        closeEvents("rebuilt");
        maintainEventsConnected(sid);
      }
      if (!ownsPresentation()) return { status: "stale" };
      // The run may have ended while this read was out: its snapshot predates the
      // final messages, so read again instead of installing it.
      if (readSeq <= readsBeforeRunEndRef.current) return await rereadAfterRunEnd(sid, showLoading, includeState);
      if (res.status === 204) {
        historyReadyRef.current = true;
        if (catchUp && catchUp === liveHistorySyncRef.current) {
          liveHistorySyncRef.current = null;
          updateLiveBranchMismatch(false);
          setCheckingLiveHistory(false);
        }
        return { status: "loaded", agentState: includeState ? await loadSelectedState(sid) : null };
      }
      if (res.status === 404) {
        if (sessionReadSeqRef.current !== readSeq || awaitingPrompt) return { status: "stale" };
        if (showLoading || options?.checkDisk) {
          setData(null);
          setActiveLeafId(null);
          setMessages([]);
          setEntryIds([]);
          setHistoryCursor(null);
          setHasEarlierMessages(false);
          setEarlierTurnCount(0);
          setError(null);
          shownRevisionRef.current = null;
        }
        deleteSessionViewSnapshot(sid);
        return { status: "missing" };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as SessionData;
      if (!ownsPresentation() || d.sessionId !== sid || (lastReadContextRef.current?.seq ?? 0) >= readSeq) return { status: "stale" };
      if (options?.checkDisk && d.diskRevision) {
        // A changed, unowned transcript returns only its verified persisted page.
        d.filePath = dataRef.current?.filePath ?? "";
        d.tree = [];
        d.totalActiveMs = 0;
        d.snapshotRevision = d.diskRevision;
      }
      if (d.wrapperRebuilt && !rebuilt && policyGeneration === toolPolicyGeneration.current) {
        policyGeneration = ++toolPolicyGeneration.current;
        invalidateRemoteToolReads();
        closeEvents("rebuilt");
        maintainEventsConnected(sid);
      }
      // The pin is session-wide: even a response that cannot replace a saved
      // branch can update it. Ignore policy from reads predating a change.
      if (policyGeneration === toolPolicyGeneration.current && applyToolPolicy(d)) {
        policyGeneration = ++toolPolicyGeneration.current;
        invalidateRemoteToolReads();
        persistToolPolicy(sid);
      }
      Object.assign(d, toolPolicyRef.current);
      const busy = agentRunningRef.current || bashRunningRef.current || isCompactingRef.current;
      const revalidating = Boolean(options?.checkDisk || restoringHistory);
      const sameBranch = Boolean(preservedLeaf && (d.preservesLeaf === true || d.leafId === preservedLeaf));
      const keepPages = revalidating && presentationRef.current.paged;
      // Use the server's leaf to page backwards across any gap. Only an
      // overlapping entry ID proves where the old view meets the live tail.
      let history = d.context;
      const anchor = entryIdsRef.current.at(-1);
      let added = anchor && sameBranch ? entriesAfter(anchor, d.context) : null;
      if (keepPages && anchor && sameBranch && !added && d.leafId && d.context.hasMore && !awaitingPrompt && !options?.metadataOnly
        && (!options?.checkDisk || !busy || !d.diskRevision)) {
        const pages = [history];
        let before = history.oldestEntryId;
        while (before && pages.at(-1)?.hasMore && pages.length < 20 && !added) {
          const query = new URLSearchParams({ leafId: d.leafId, before, deferThinking: "1", deferMedia: "1" });
          const page = await fetch(`/api/sessions/${encodeURIComponent(sid)}/context?${query}`, { signal: catchUp?.controller.signal });
          if (!page.ok || !ownsPresentation()) break;
          const value = await page.json() as { leafId?: string | null; context: SessionData["context"] };
          if (!ownsPresentation() || value.leafId !== d.leafId || value.context.oldestEntryId === before) break;
          pages.push(value.context);
          before = value.context.oldestEntryId;
          const prefix = entriesAfter(anchor, value.context);
          if (prefix) {
            const tail = pages.slice(0, -1).reverse();
            added = { messages: [...prefix.messages, ...tail.flatMap((item) => item.messages)], entryIds: [...prefix.entryIds, ...tail.flatMap((item) => item.entryIds)] };
          }
        }
        if (!ownsPresentation()) return { status: "stale" };
      }
      const retainPrefix = keepPages && added && entryIdsRef.current.at(-1) === anchor
        && messagesRef.current.length >= entryIdsRef.current.length;
      if (retainPrefix && added) {
        history = { ...d.context, messages: [...messagesRef.current.slice(0, entryIdsRef.current.length), ...added.messages],
          entryIds: [...entryIdsRef.current, ...added.entryIds], oldestEntryId: historyCursorRef.current,
          earlierPrompt: dataRef.current?.context.earlierPrompt,
          hasMore: hasEarlierMessagesRef.current, turnsBefore: earlierTurnCountRef.current };
      }
      // A live manager or a racing full read cannot invalidate a saved leaf.
      const historyInvalid = revalidating && !busy && Boolean(preservedLeaf && d.diskRevision)
        && d.requestedLeafExists === false;
      // A live snapshot can advance the normal warm view during a run. A disk
      // page cannot: the wrapper, not the disk scan, owns the active transcript.
      const preservePresentation = awaitingPrompt || options?.metadataOnly || (options?.checkDisk && busy && Boolean(d.diskRevision))
        || (!historyInvalid && ((presentationRef.current.explicitLeaf && revalidating && !sameBranch)
          || (preservedLeaf && !sameBranch && !keepPages)));
      const confirmsMismatch = revalidating && !options?.metadataOnly && branchAtStart
        && !sameBranch && !historyInvalid && Boolean(preservedLeaf) && !d.diskRevision;
      if (confirmsMismatch) updateLiveBranchMismatch(true);
      if (options?.settled && (!preservePresentation || confirmsMismatch)) {
        cancelLiveHistorySync();
        setCheckingLiveHistory(false);
      }
      if (catchUp && catchUp === liveHistorySyncRef.current) {
        updateLiveBranchMismatch(branchAtStart && !sameBranch && !historyInvalid);
        liveHistorySyncRef.current = null;
        setCheckingLiveHistory(false);
      }
      if (preservePresentation) {
        if (!options?.checkDisk) setData((previous) => previous?.sessionId === sid ? {
          ...previous, tree: d.tree, stats: d.stats, hasConversation: d.hasConversation ?? previous.hasConversation,
          totalActiveMs: d.totalActiveMs, filePath: d.filePath,
        } : previous);
        return { status: "loaded", agentState: includeState ? await loadSelectedState(sid) : null };
      }
      if (historyInvalid || (!catchUp && !keepPages && !revalidating && !options?.metadataOnly && !busy && !options?.checkDisk)) {
        // A full foreground read (e.g. after a run or navigation) owns its new cursor.
        // A deliberate navigation keeps its explicit leaf, but drops older pages.
        presentationRef.current = { generation: presentation + 1, explicitLeaf: !historyInvalid && presentationRef.current.explicitLeaf, paged: false };
      }
      if (historyInvalid || (sameBranch && !d.diskRevision)) updateLiveBranchMismatch(false);
      if (preview && (!options?.checkDisk || !d.diskRevision)) diskPreviewRef.current = null;
      if ((lastReadContextRef.current?.seq ?? 0) < readSeq) {
        lastReadContextRef.current = { sid, seq: readSeq, messages: d.context.messages, entryIds: d.context.entryIds ?? [] };
      }
      // Freshness check: when the window on screen has the disk's revision,
      // keep any history the user already paged in instead of collapsing back
      // to the fresh 50-entry window. The state hooks then only need the
      // server's tree/leaf/stats — never a history reset.
      const shown = shownRevisionRef.current;
      const revisionUnchanged = Boolean(
        !historyInvalid && d.snapshotRevision
        && shown?.sid === sid
        && shown.revision === d.snapshotRevision && activeLeafIdRef.current === d.leafId
        && entryIdsRef.current.length >= (d.context.entryIds ?? []).length,
      );
      shownRevisionRef.current = d.snapshotRevision ? { sid, revision: d.snapshotRevision } : null;
      const previous = { messages: messagesRef.current, entryIds: entryIdsRef.current };
      const remainder = restoringLiveTail.current && !options?.settled && !historyInvalid
        && !(d.context.hasMore && !previous.entryIds.length)
        ? remainingLiveMessages(previous, { messages: history.messages, entryIds: history.entryIds ?? [] }) : [];
      restoringLiveTail.current = remainder.length > 0;
      const displayedMessages = remainder.length ? [...history.messages, ...remainder] : history.messages;
      // Paging to bridge a gap can await more reads while the policy changes.
      if (policyGeneration !== toolPolicyGeneration.current) Object.assign(d, toolPolicyRef.current);
      setData(revisionUnchanged
        ? {
            ...d,
            context: {
              ...d.context,
              messages: messagesRef.current,
              entryIds: entryIdsRef.current,
              oldestEntryId: historyCursorRef.current,
              hasMore: hasEarlierMessagesRef.current,
              turnsBefore: earlierTurnCountRef.current,
              earlierPrompt: dataRef.current?.context.earlierPrompt,
            },
          }
        : { ...d, context: history });
      setActiveLeafId(d.leafId);
      if (!revisionUnchanged || (options?.settled && previous.messages.length > previous.entryIds.length)) {
        const next = { messages: displayedMessages, entryIds: history.entryIds ?? [] };
        setMessageKeyAliases((aliases) => carryMessageKeys({ ...previous, aliases }, next));
        // The read has their entry ids in `entryIds`.
        setLiveUserEntryIds(new Map());
        setMessages(next.messages);
        setEntryIds(next.entryIds);
        setHistoryCursor(history.oldestEntryId);
        setHasEarlierMessages(history.hasMore);
        setEarlierTurnCount(history.turnsBefore ?? 0);
      }
      // Without the live state, the read's own reasoning level shows.
      applySessionRead(includeState ? null : d.context.thinkingLevel);
      setError(null);
      if ((d.treeFormat === "summary" || options?.checkDisk) && d.snapshotRevision && sessionViewCacheEpoch() === cacheEpoch) {
        lastCacheWriteEpoch.current = cacheEpoch;
        // Refresh metadata without replacing a same-revision cached page with
        // the server tail. Use the cached page, not the potentially unbounded
        // window on screen: older pages are restored via the scroll anchor.
        const cached = revisionUnchanged ? getSessionViewSnapshot(sid, false) : null;
        const samePage = cached && cached.revision === d.snapshotRevision && cached.leafId === d.leafId
          && cached.entryIds.length >= (d.context.entryIds ?? []).length ? cached : null;
        const page = samePage ?? d.context;
        const snapshot = {
          sessionId: sid,
          revision: d.snapshotRevision,
          diskRevision: d.diskRevision ?? undefined,
          historyView: presentationRef.current.explicitLeaf ? "branch" as const : presentationRef.current.paged ? "paged" as const : undefined,
          hasBranches: d.hasBranches,
          hasConversation: d.hasConversation,
          toolNames: d.toolNames,
          chatOnly: d.chatOnly,
          messages: remainder.length ? [...page.messages.slice(0, page.entryIds?.length), ...remainder] : page.messages,
          liveTailPhase: remainder.length ? restoredPhaseRef.current : undefined,
          entryIds: page.entryIds ?? [],
          leafId: d.leafId,
          oldestEntryId: page.oldestEntryId,
          hasMore: page.hasMore,
          turnsBefore: page.turnsBefore ?? 0,
          earlierPrompt: page.earlierPrompt,
          summaryTree: undefined,
          thinkingLevel: d.context.thinkingLevel,
          model: d.context.model,
          stats: d.stats,
          totalActiveMs: d.totalActiveMs,
          loadedEntryIds: samePage?.loadedEntryIds ?? history.entryIds ?? [],
        };
        setSessionViewSnapshot(snapshot);
        if (options?.checkDisk && d.diskRevision) diskPreviewRef.current = { ...snapshot, savedAt: Date.now() };
      }

      messagesLoaded = true;
      historyReadyRef.current = true;
      if (afterRun && readSeq > deferredBashReadSeqRef.current) setPendingBash((pending) => (pending?.result ? null : pending));
      if (showLoading) setLoading(false);
      if (!includeState) return { status: "loaded", agentState: null };

      return { status: "loaded", agentState: await loadSelectedState(sid) };
    } catch (e) {
      if (ownsPresentation() && !catchUp && !options?.checkDisk && !options?.metadataOnly) setError(String(e));
      return { status: "error" };
    } finally {
      if (showLoading && !messagesLoaded) setLoading(false);
    }
    })();
    loadFlightsRef.current.set(flightKey, { promise: flight, runId, version, presentation, settled: Boolean(options?.settled) });
    flight.finally(() => {
      if (loadFlightsRef.current.get(flightKey)?.promise === flight) loadFlightsRef.current.delete(flightKey);
    });
    return flight;
  }, [applySessionRead, applyToolPolicy, cancelLiveHistorySync, closeEvents, entryIdsRef, invalidateRemoteToolReads, loadSelectedState, maintainEventsConnected, messagesRef, persistToolPolicy, setEntryIds, setMessages, updateLiveBranchMismatch]);
  loadSessionRef.current = loadSession;

  const loadCompactedHistory = useCallback((sid: string) => {
    // The SDK has saved the summary. Any GET started before completion may
    // still carry the pre-compaction history, even if it finishes later.
    liveTranscriptVersionRef.current++;
    return loadSession(sid);
  }, [loadSession]);

  const loadContext = useCallback(async (sid: string, leafId: string | null, before?: string | null, options?: { tail?: number; signal?: AbortSignal }) => {
    const cacheEpoch = sessionViewCacheEpoch();
    if (!before) {
      cancelLiveHistorySync();
      setCheckingLiveHistory(false);
      updateLiveBranchMismatch(false);
    }
    if (before) {
      const base = getSessionViewSnapshot(sid, false);
      if (base && !base.historyView) setSessionViewSnapshot({ ...base, historyView: "paged" });
      presentationRef.current.paged = true;
      presentationRef.current.generation++;
    }
    const generation = presentationRef.current.generation;
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set("leafId", leafId);
      // Page upward: ask the server for the `tail` ancestors preceding `before`,
      // then prepend them. Omitting `before` fetches the most-recent `tail`.
      if (before) params.set("before", before);
      if (options?.tail) params.set("tail", String(options.tail));
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url, { signal: options?.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: SessionData["context"]; leafId?: string | null };
      if (sessionIdRef.current !== sid || options?.signal?.aborted || !sessionHookMountedRef.current
        || generation !== presentationRef.current.generation) return;
      const chosenLeaf = d.leafId ?? leafId;
      if (before && historyCursorRef.current !== before) return;
      if (!before) diskPreviewRef.current = null;
      historyCursorRef.current = d.context.oldestEntryId;
      hasEarlierMessagesRef.current = d.context.hasMore;
      earlierTurnCountRef.current = d.context.turnsBefore ?? 0;
      setHistoryCursor(d.context.oldestEntryId);
      setHasEarlierMessages(d.context.hasMore);
      setEarlierTurnCount(d.context.turnsBefore ?? 0);
      setData((prev) => {
        if (!prev || prev.sessionId !== sid) return prev;
        const context = before ? {
          ...prev.context,
          messages: [...d.context.messages, ...prev.context.messages],
          entryIds: [...d.context.entryIds, ...prev.context.entryIds],
          oldestEntryId: d.context.oldestEntryId,
          hasMore: d.context.hasMore,
          turnsBefore: d.context.turnsBefore,
          earlierPrompt: d.context.earlierPrompt,
        } : d.context;
        return before ? { ...prev, context } : {
          ...prev, context, leafId: chosenLeaf, snapshotRevision: null, diskRevision: null,
        };
      });
      if (before) {
        // Older page: prepend so scroll position stays anchored.
        setMessages((prev) => [...d.context.messages, ...prev]);
        setEntryIds((prev) => [...d.context.entryIds, ...prev]);
        // Track loaded IDs without storing older bodies. Scroll restoration
        // can load the same page again, so keep each ID only once.
        const addedEntryIds = d.context.entryIds ?? [];
        const snapshot = getSessionViewSnapshot(sid, false);
        if (snapshot && addedEntryIds.length > 0 && sessionViewCacheEpoch() === cacheEpoch) {
          setSessionViewSnapshot({
            ...snapshot,
            loadedEntryIds: [...new Set([...addedEntryIds, ...snapshot.loadedEntryIds])],
          });
        }
      } else {
        restoringLiveTail.current = false;
        setActiveLeafId(chosenLeaf);
        setRestoredPhase(null);
        setMessages(d.context.messages);
        setEntryIds(d.context.entryIds ?? []);
        const base = getSessionViewSnapshot(sid, false);
        if (base && chosenLeaf && sessionViewCacheEpoch() === cacheEpoch) {
          setSessionViewSnapshot({
            // An ordinary context read did not validate either token from the old view.
            ...base, ...d.context, earlierPrompt: d.context.earlierPrompt, leafId: chosenLeaf, revision: null, diskRevision: undefined, liveTailPhase: undefined,
            historyView: presentationRef.current.explicitLeaf ? "branch" : undefined,
            summaryTree: undefined,
            loadedEntryIds: d.context.entryIds, turnsBefore: d.context.turnsBefore ?? 0,
          });
        }
      }
      return d.context;
    } catch (e) {
      if (!options?.signal?.aborted) console.error("Failed to load context:", e);
    }
  }, [cancelLiveHistorySync, setEntryIds, setMessages, updateLiveBranchMismatch]);

  const loadTools = useCallback(async (sid: string, signal?: AbortSignal) => {
    const generation = toolChangeGeneration.current;
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" }, { signal });
      if (!tools || signal?.aborted || !sessionHookMountedRef.current || sessionIdRef.current !== sid
        || generation !== toolChangeGeneration.current) return null;
      const policy = toolPolicyRef.current;
      const livePreset = getPresetFromTools(tools);
      if (policy.toolNames === undefined) setToolPresetState(CONFIGURED_TOOL_PRESET);
      else if (!isChatOnlySession(policy) && livePreset !== "none") setToolPresetState(livePreset);
      onSystemToolsChange?.(tools);
      return tools;
    } catch (e) {
      if (!signal?.aborted) console.error("Failed to load tools:", e);
      return null;
    }
  }, [onSystemToolsChange, setToolPresetState]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    const provisionalDraftKey = newSessionDraftKey;
    if (!provisionalDraftKey) return;
    if (provisionalDraftKey !== sid) {
      draftKeyAliasesRef.current.set(provisionalDraftKey, sid);
      const input = opts.chatInputRef?.current;
      if (input) input.rekeyDraft(provisionalDraftKey, sid);
      else rekeyDraft(provisionalDraftKey, sid);
    }
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      transient: true,
    }, provisionalDraftKey);
  }, [isNew, newSessionCwd, newSessionDraftKey, onSessionCreated, opts.chatInputRef]);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew || !newSessionCwd) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      // Only send explicit user overrides. The server resolves the current
      // enabledModels scope atomically with AgentSession construction.
      const selectedModel = newSessionModelOverrideRef.current;
      const selectedThinkingLevel = thinkingLevelOverrideRef.current;
      if (selectedModel) setPendingModel(selectedModel);
      // Undefined means the user never overrode the loadout: omit the field entirely
      // so pi resolves settings.json defaultTools instead of being pinned to ours (#700).
      const toolNames = getToolNamesForPreset(toolPreset);
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: newSessionCwd,
          type: "ensure_session",
          ...(toolNames !== undefined ? { toolNames } : {}),
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
        }),
      });
      if (!res.ok) {
        // The server's reason (a project folder that no longer exists, a model Chat only
        // cannot load) beats a bare status.
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        const message = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
        const cwdGone = missingCwdFromBody(body);
        throw cwdGone ? new AgentCommandError(message, res.status, undefined, undefined, cwdGone) : new Error(message);
      }
      const result = await res.json() as {
        sessionId: string;
        model?: SelectedModel | null;
        thinkingLevel?: ThinkingLevelOption;
      };
      const realId = result.sessionId;
      sessionIdRef.current = realId;
      setCommandSessionId(realId);
      applyToolPolicy({ toolNames });
      applyNewSessionStartState(result, selectedModel, selectedThinkingLevel);
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [applyNewSessionStartState, applyToolPolicy, isNew, newSessionCwd, toolPreset, newSessionModelOverrideRef, setPendingModel, thinkingLevelOverrideRef]);

  // Opening the System or Tools panel may initialize an otherwise dormant
  // session. This is deliberately a non-prompt command: it creates no message
  // or model run, but lets users inspect the exact prompt before sending one.
  const loadSystemInfo = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return;
    const current = () => sessionHookMountedRef.current && sessionIdRef.current === sid && endedSessionRef.current !== sid;
    while (current()) {
      const generation = toolChangeGeneration.current;
      const read = new AbortController();
      pendingSystemInfoRead.current = read;
      try {
        const [state] = await Promise.all([
          sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }, { signal: read.signal }),
          loadTools(sid, read.signal),
        ]);
        if (read.signal.aborted) continue;
        if (current() && generation === toolChangeGeneration.current) {
          syncLiveModel(state);
          setSystemPrompt(state.systemPrompt ?? "");
        }
        return;
      } catch (e) {
        if (!read.signal.aborted) throw e;
      } finally {
        if (pendingSystemInfoRead.current === read) pendingSystemInfoRead.current = null;
      }
    }
  }, [ensureNewSession, loadTools, syncLiveModel]);

  useEffect(() => () => pendingSystemInfoRead.current?.abort(), []);

  const replaceSlashCommands = useCallback((commands: SlashCommandInfo[]) => {
    slashCommandsRef.current = commands;
    setSlashCommands(commands);
  }, []);

  // The session's tools changed (set_tools may have rebuilt it as Chat only): forget the
  // list and the request under way, so the next reader asks the session as it is now.
  const clearSlashCommands = useCallback(() => {
    slashCommandsGenerationRef.current += 1;
    slashCommandsLoadRef.current = null;
    replaceSlashCommands([]);
  }, [replaceSlashCommands]);

  // Null when get_commands failed, which an empty list (a Chat-only session's) must not be mistaken for.
  const requestSlashCommands = useCallback((): Promise<SlashCommandInfo[] | null> => {
    const generation = ++slashCommandsGenerationRef.current;
    const current = () => slashCommandsGenerationRef.current === generation;
    const load = (async () => {
      const sid = sessionIdRef.current ?? await ensureNewSession();
      if (!sid) {
        if (current()) replaceSlashCommands([]);
        return [] as SlashCommandInfo[];
      }
      setSlashCommandsLoading(true);
      try {
        const data = await withSessionStartStream(sid, () => sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" }));
        const commands = data?.commands ?? [];
        if (current()) replaceSlashCommands(commands);
        return commands;
      } catch (e) {
        console.error("Failed to load slash commands:", e);
        if (current()) replaceSlashCommands([]);
        return null;
      } finally {
        // A newer request under way keeps the palette's "Loading" until it answers.
        if (current() || !slashCommandsLoadRef.current) setSlashCommandsLoading(false);
      }
    })();
    slashCommandsLoadRef.current = load;
    const settle = () => {
      if (slashCommandsLoadRef.current === load) slashCommandsLoadRef.current = null;
    };
    load.then(settle, settle);
    return load;
  }, [ensureNewSession, replaceSlashCommands, withSessionStartStream]);

  const loadSlashCommands = useCallback(async () => (await requestSlashCommands()) ?? [], [requestSlashCommands]);

  const requestArgumentCompletions = useCallback(async (name: string, prefix: string, signal: AbortSignal) => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid || signal.aborted || sid !== sessionIdRef.current) return null;
    const data = await withSessionStartStream(sid, () => sendAgentCommand<Array<{ value: string; label: string; description?: string }> | null>(sid, {
      type: "get_argument_completions",
      name,
      prefix,
    }, { signal }));
    return signal.aborted || sid !== sessionIdRef.current ? null : data;
  }, [ensureNewSession, withSessionStartStream]);

  // The list a bare /mcp is decided by: the request under way (the palette starts
  // one as "/mcp" is typed, often still unanswered at Enter), else the list already
  // loaded, else a new request. Null when it cannot be read: guessing would either
  // swallow another extension's /mcp or send one Settings should have taken.
  const slashCommandsForMcp = useCallback(async (): Promise<SlashCommandInfo[] | null> => {
    const pending = slashCommandsLoadRef.current;
    const known = slashCommandsRef.current;
    if (!pending && known.length > 0) return known;
    const loaded = await (pending ?? requestSlashCommands()).catch(() => null);
    return loaded ?? (known.length > 0 ? known : null);
  }, [requestSlashCommands]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    removeExtensionDialog(request.id);
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
      return;
    }
    // A fresh composer heard its model from /api/agent/new, which may have answered while a
    // session_start handler waited on this dialog (#1678); the handler may pick the model next.
    // get_state answers once session_start has finished (or waits on another dialog).
    if (sessionPropIdRef.current !== null) return;
    const selectedModel = newSessionModelOverrideRef.current;
    const selectedThinkingLevel = thinkingLevelOverrideRef.current;
    try {
      const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid || sessionPropIdRef.current !== null) return;
      applyNewSessionStartState({
        model: state.model ? { provider: state.model.provider, modelId: state.model.id } : null,
        thinkingLevel: state.thinkingLevel,
      }, selectedModel, selectedThinkingLevel);
      // Extensions may have changed the prompt the System panel shows as session_start went on.
      if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt);
    } catch {
      // The composer keeps the model it shows; the first run's state corrects it.
    }
  }, [applyNewSessionStartState, newSessionModelOverrideRef, removeExtensionDialog, thinkingLevelOverrideRef]);

  const translateRef = useRef(opts.t);
  translateRef.current = opts.t;
  const translate = useCallback<Translate>((key, params) => translateRef.current(key, params), []);
  // A steer or follow-up whose request failed without the server's refusal (the
  // network dropped, a proxy answered) may still have been accepted. Its text
  // goes back to the composer all the same (restoreSubmission merges it in front
  // of anything typed since) and is never sent again on its own; this notice
  // says the send is unconfirmed rather than failed.
  const addUnconfirmedSendNotice = useCallback(() => {
    addNotice({ type: "warning", message: translate("chat.sendUnconfirmed") });
  }, [addNotice, translate]);

  // A normal send keeps its bubble while unconfirmed (#1432). Once the server is
  // idle, a session read started after that settles it: the prompt arrived only
  // if the read shows it, one more user message with its text past the view's
  // last saved entry at the send than the view already had there. Otherwise
  // the text goes back, as not received when the read ends on that entry, else
  // as unconfirmed: a read that moved on (messages the view had not saved, or
  // more than its window), failed, or a command, whose prompt need not become
  // that user message. Any of the run's events clears the record first
  // (markPromptLanded()).
  // The text is back in the composer and the prompt is not in the transcript:
  // its bubble goes, from the view and from the session's cached view. A read of
  // a file the prompt never changed keeps the view's messages (the snapshot
  // revision is the same), so it would never drop the bubble itself.
  const dropBubbleFromView = useCallback((bubble: AgentMessage) => {
    const displayed = messagesRef.current;
    if (displayed.at(-1) === bubble) {
      restoredPhaseRef.current = null;
      setRestoredPhase(null);
    }
    if (optimisticUserMessageRef.current === bubble) {
      optimisticUserMessageKeyRef.current = null;
      optimisticUserMessageRef.current = null;
    }
    if (displayed.includes(bubble)) setMessages(withoutMessage(displayed, bubble));
  }, [messagesRef, setMessages]);
  useLayoutEffect(() => {
    if (!session?.id) return;
    const view = { sid: session.id, dropBubble: dropBubbleFromView, restoreSubmission };
    sendRecoveryViews.add(view);
    return () => { sendRecoveryViews.delete(view); };
  }, [session?.id, dropBubbleFromView, restoreSubmission]);
  const dropUnconfirmedBubble = useCallback((sid: string | null, bubble: AgentMessage) => {
    if (sessionHookMountedRef.current) dropBubbleFromView(bubble);
    if (!sid) return;
    for (const view of sendRecoveryViews) {
      if (view.sid === sid && view.dropBubble !== dropBubbleFromView) view.dropBubble(bubble);
    }
    const snapshot = getSessionViewSnapshot(sid, false);
    if (!snapshot?.messages.includes(bubble)) return;
    const messages = withoutMessage(snapshot.messages, bubble);
    const liveTailPhase = messages.length <= snapshot.entryIds.length ? undefined
      : snapshot.messages.at(-1) === bubble ? null : snapshot.liveTailPhase;
    setSessionViewSnapshot({ ...snapshot, messages, liveTailPhase });
  }, [dropBubbleFromView]);
  const restoreSendDraft = useCallback((sid: string | null, message: string, images: AttachedImage[] | undefined,
    draftKey: string | undefined, parkedDraftKey: string | null) => {
    if (!sessionHookMountedRef.current) {
      for (const view of sendRecoveryViews) {
        if (view.sid === sid) {
          view.restoreSubmission(message, images, sid ?? undefined);
          return;
        }
      }
      if (parkedDraftKey) {
        restoreDraftSubmission(parkedDraftKey, message, images?.map(({ data, mimeType }) => ({ data, mimeType })));
        return;
      }
    }
    restoreSubmission(message, images, draftKey);
  }, [restoreSubmission]);
  const cancelPromptBeforePost = useRef<(() => void) | null>(null);
  const settleUnconfirmedSend = useCallback((sid: string, runId: number, readSeqBefore: number) => {
    const pending = unconfirmedSendRef.current;
    if (!pending || pending.runId !== runId || pending.sid !== sid) return;
    unconfirmedSendRef.current = null;
    const read = lastReadContextRef.current;
    const reread = read?.sid === sid && read.seq > readSeqBefore ? read : null;
    // Where the read goes past the send's last entry; -1 when that entry fell out of its window.
    const start = !reread ? -1
      : pending.lastEntryIdAtSend === null ? 0
        : reread.entryIds.indexOf(pending.lastEntryIdAtSend) + 1 || -1;
    if (reread && start >= 0) {
      const sameText = countUserMessages(reread.messages.slice(start), pending.key);
      if (sameText > pending.sameTextAfterSend) return;
    }
    restoreSubmission(pending.message, pending.images, pending.draftKey);
    // A failed read leaves the view stale: the bubble stays with "could not confirm".
    if (reread) dropUnconfirmedBubble(pending.sid, pending.bubble);
    addNotice(reread && !pending.command && start === reread.entryIds.length
      ? { type: "error", message: translate("chat.sendNotReceived") }
      : { type: "warning", message: translate("chat.sendUnconfirmed") });
  }, [addNotice, dropUnconfirmedBubble, restoreSubmission, translate]);
  // The hook unmounts (a session switch) with a send still unconfirmed: nothing
  // here will settle it, so its text goes back unless one of the run's events
  // cleared the record. With the stream closed, a prompt that did arrive is
  // given back too, without a notice. A fresh composer's goes to its cwd's
  // parked draft: its session has no row and no draft of its own until a
  // prompt reaches it (getRpcSessionInfos()). The cached view loses the bubble:
  // coming back, a read of an unchanged file keeps that view, and a changed
  // one replaces it with the prompt if it did arrive.
  const releaseUnconfirmedSend = useCallback(() => {
    const pending = unconfirmedSendRef.current;
    unconfirmedSendRef.current = null;
    if (!pending) return;
    restoreSendDraft(pending.sid, pending.message, pending.images, pending.draftKey, pending.parkedDraftKey);
    dropUnconfirmedBubble(pending.sid, pending.bubble);
  }, [dropUnconfirmedBubble, restoreSendDraft]);
  const releaseUnconfirmedSendRef = useRef(releaseUnconfirmedSend);
  releaseUnconfirmedSendRef.current = releaseUnconfirmedSend;

  const settleUiStage = useCallback(() => {
    const wasRunning = agentRunningRef.current;
    setRestoredPhase(null);
    agentRunningRef.current = false;
    setAgentRunning(false);
    setAgentPhase(null);
    setRetryInfo(null);
    setActiveToolResults(new Map());
    setToolClocks(NO_TOOL_CLOCKS);
    dispatch({ type: "end" });
    return wasRunning;
  }, [dispatch, setAgentPhase]);

  const notifyPromptStage = useCallback((runId: number, aborted = false, subagentsActive = false) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    onAgentEnd?.({ aborted, ...(subagentsActive ? { subagentsActive } : {}) });
    return true;
  }, [onAgentEnd]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (promptRunIdRef.current !== runId) return;
    const readSeqBefore = sessionReadSeqRef.current;
    try {
      if (sid) await loadSession(sid, false, false, { settled: true });
    } finally {
      if (promptRunIdRef.current !== runId) return;
      // The server is idle: an unconfirmed send of this run either is in the
      // read just made or never arrived.
      if (sid) settleUnconfirmedSend(sid, runId, readSeqBefore);
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageKeyRef.current = null;
      const wasRunning = settleUiStage();
      if (promptWasPending) {
        notifyPromptStage(runId);
      } else if (agentWasActive && wasRunning) {
        onAgentEnd?.({ aborted: false });
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyPromptStage, onAgentEnd, scheduleEventStreamClose, settleUiStage, settleUnconfirmedSend]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(agentStatusUrl(sid));
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          syncLiveModel(state);
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream, syncLiveModel]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(agentStatusUrl(sid));
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        syncLiveModel(data.state);
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession, syncLiveModel]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current || sessionIdRef.current !== sid) return;
    const runId = promptRunIdRef.current;
    const usageRequestId = ++contextUsageRequestIdRef.current;
    const tasksVersion = tasksEventVersion.current;
    const widgetVersion = extensionWidgetEventVersion.current;
    const queueVersion = queueEventVersion.current;
    try {
      const res = await fetch(agentStatusUrl(sid));
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (!sessionHookMountedRef.current || endedSessionRef.current === sid || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
      const state = data.state;
      applyLiveUsage(state, sid, runId, usageRequestId);
      syncLiveModel(state);
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      setAutoCompactionEnabled(state?.autoCompactionEnabled ?? true);
      applyQueueSnapshot(state ? state.queuedMessages : null, usageRequestId, queueVersion);
      applyExtensionStatusRead(state?.extensionStatuses, usageRequestId);
      applyWidgetSnapshot(state, widgetVersion);
      applyTasksSnapshot(state, sid, tasksVersion, usageRequestId);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy) {
        sdkAgentActiveRef.current = Boolean(state.isStreaming);
        rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
        return;
      }
      if (!agentRunningRef.current) return;
      if (state) {
        // The poll leaves the prompt out: read the one the run ended with once, as agent_end does.
        fetch(`/api/agent/${encodeURIComponent(sid)}`)
          .then((r) => r.ok ? r.json() : null)
          .then((d: { state?: AgentStateResponse } | null) => {
            if (!d || !sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
            if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
          })
          .catch(() => {});
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [applyExtensionStatusRead, applyLiveUsage, applyQueueSnapshot, applyTasksSnapshot, applyWidgetSnapshot, finishPromptWithoutStream, syncLiveModel]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back.
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, reconcileAgentState]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  /**
   * A message an extension posted while idle: the branch's newest entries (a
   * tail read) appended after the loaded window, so the pages the reader loaded
   * above stay. A read that does not reach back to the window's last entry, or a
   * window holding messages no entry backs, takes the full read.
   */
  const idleMessageReadWanted = useCallback((sid: string) => (
    sessionHookMountedRef.current && sessionIdRef.current === sid && !agentRunningRef.current
      && !presentationRef.current.explicitLeaf
  ), []);
  // The leaf an append moved the view to. activeLeafId stays the last full
  // read's, as the tree the navigator finds it in does; /clone copies this one
  // while the view still ends with that append and no read moved the leaf.
  const appendedLeafRef = useRef<{ base: string | null; lastEntryId: string; leafId: string } | null>(null);
  // A `!` command's record a tail read found before the command's own read.
  const idleReadAfterBashRef = useRef<string | null>(null);
  const readIdleMessages = useCallback(async (sid: string) => {
    // `tail` counts user and assistant entries: 1 reads from the newest of them to the leaf.
    const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tail: "1" });
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { context, leafId } = await res.json() as { context: SessionData["context"]; leafId?: string | null };
    // A run started meanwhile shows its own messages, and its end reads them all.
    if (!idleMessageReadWanted(sid)) return;
    // The window as it is now: a read that landed meanwhile started after the
    // message, so nothing follows its last entry then.
    const anchor = entryIdsRef.current.at(-1);
    const anchorMessage = messagesRef.current.at(-1);
    const added = anchor !== undefined && messagesRef.current.length === entryIdsRef.current.length
      ? entriesAfter(anchor, { messages: context.messages, entryIds: context.entryIds ?? [] })
      : null;
    if (!added) {
      await loadSession(sid, false, false, { restoreHistory: true });
      return;
    }
    if (added.entryIds.length === 0) return;
    // A `!` command's record ahead of the command's own read would show beside its
    // pending card: that read shows it, and this one comes again after the command.
    if (bashRunningRef.current && added.messages.some((message) => message.role === "bashExecution")) {
      idleReadAfterBashRef.current = sid;
      return;
    }
    // The refs move with the state: a read landing before the render appends after these.
    setEntryIds((prev) => (prev.at(-1) === anchor ? [...prev, ...added.entryIds] : prev));
    setMessages((prev) => (prev.at(-1) === anchorMessage ? [...prev, ...added.messages] : prev));
    if (leafId) appendedLeafRef.current = { base: activeLeafIdRef.current, lastEntryId: added.entryIds.at(-1)!, leafId };
    // A paged reader restores the bounded cache directly on return. Retain the
    // received rows as well as their IDs when the same anchor ends that page.
    const snapshot = getSessionViewSnapshot(sid);
    if (snapshot && snapshot.entryIds.at(-1) === anchor && snapshot.messages.length === snapshot.entryIds.length) {
      setSessionViewSnapshot({ ...snapshot, revision: null, diskRevision: undefined,
        leafId: leafId ?? snapshot.leafId, messages: [...snapshot.messages, ...added.messages],
        entryIds: [...snapshot.entryIds, ...added.entryIds], loadedEntryIds: [...snapshot.loadedEntryIds, ...added.entryIds] });
    }
  }, [entryIdsRef, idleMessageReadWanted, loadSession, messagesRef, setEntryIds, setMessages]);
  const readIdleMessagesRef = useRef(readIdleMessages);
  readIdleMessagesRef.current = readIdleMessages;
  const idleMessageReadsRef = useRef<((sid: string) => void) | null>(null);
  idleMessageReadsRef.current ??= createIdleMessageReads({
    pendingReads: (sid) => [loadFlightsRef.current.get(sid)?.promise, loadFlightsRef.current.get(`force:${sid}`)?.promise, loadFlightsRef.current.get(`attach:${sid}`)?.promise],
    read: (sid) => readIdleMessagesRef.current(sid),
    wanted: idleMessageReadWanted,
    onError: (error) => console.error("Failed to read a message sent while idle:", error),
  });

  const catchUpLiveHistory = useCallback((sid: string, afterHandshake = false) => {
    // An older attachment can have a perfectly valid reply from before this gap.
    if (afterHandshake) cancelLiveHistorySync();
    const sync = liveHistorySyncRef.current ??= { sid, runId: promptRunIdRef.current, pending: false, controller: new AbortController() };
    const wanted = () => liveHistorySyncRef.current === sync && sessionHookMountedRef.current
      && sessionIdRef.current === sid && endedSessionRef.current !== sid && sync.runId === promptRunIdRef.current;
    const refresh = async () => {
      if (sync.pending || sync.sid !== sid || !wanted()) return;
      sync.pending = true;
      setCheckingLiveHistory(true);
      // A conditional check needs a leaf to compare with the wrapper's leaf.
      let checkDisk = afterHandshake && Boolean(diskPreviewRef.current?.leafId);
      let retryMs = 1_000;
      try {
        while (wanted()) {
          const read = loadSession(sid, false, false, { checkDisk, restoreHistory: true, afterAttach: true });
          const version = liveTranscriptVersionRef.current;
          const result = await read;
          if (!wanted() || result.status === "loaded") break;
          checkDisk = false;
          // A completion invalidated the response: read its committed entry now.
          if (result.status === "stale" && liveTranscriptVersionRef.current !== version) continue;
          // No further event is guaranteed (the run may already be idle).
          await delay(retryMs);
          retryMs = Math.min(2 * retryMs, 15_000);
        }
      } finally {
        sync.pending = false;
      }
    };
    // The cold mount also hydrates runtime state. Let it finish, then check the
    // subscription gap. A message_end needn't wait: it calls refresh via this
    // same sync and supersedes the older history just as on a warm mount.
    const opening = afterHandshake && !historyReadyRef.current && loadFlightsRef.current.get(`force:${sid}`);
    if (opening) void opening.promise.then(refresh);
    else void refresh();
  }, [cancelLiveHistorySync, loadSession]);

  const handleAgentEvent = useCallback((event: AgentWireEvent) => {
    if (endedSessionRef.current) return;
    if (event.type === "agent_start" || event.type === "agent_end" || event.type === "agent_settled"
      || event.type === "prompt_done" || event.type === "queue_update" || event.type === "compaction_start"
      || event.type === "compaction_end"
      || (event.type === "connected" && event.isStreaming === true)) liveStateGeneration.current++;
    switch (event.type) {
      case "session_ended": {
        const sid = sessionIdRef.current;
        if (!sid || event.sessionId !== sid) return;
        // The owner leaves the session (a fresh composer, or the tab closes) and this view
        // unmounts; until then nothing reconnects, which would start the runtime again.
        endedSessionRef.current = sid;
        pendingSystemInfoRead.current?.abort();
        cancelEventStreamGrace();
        closeEvents();
        deleteSessionViewSnapshot(sid);
        onSessionEnded?.(sid);
        return;
      }
      case "connected": {
        const sid = sessionIdRef.current;
        if (event.queuedMessages !== undefined) applyQueueEvent(event.queuedMessages);
        // Start the post-subscription read before applying the handshake policy:
        // history fills the transcript, but cannot undo the stream's confirmed pin.
        if (sid && !optimisticUserMessageKeyRef.current && (sessionPropIdRef.current === sid
          || (event.isStreaming && historyReadyRef.current))) catchUpLiveHistory(sid, true);
        const policy = event.toolPolicy;
        if (sid && typeof policy?.chatOnly === "boolean") {
          // Even an unchanged handshake supersedes policy from older history,
          // but it must not discard live reads for the newly confirmed policy.
          toolPolicyGeneration.current++;
          if (applyToolPolicy(policy, false)) {
            invalidateRemoteToolReads();
            persistToolPolicy(sid);
          }
        }
        dispatch({ type: "end" });
        extensionUiConnected(Array.isArray(event.pendingExtensionUiIds) ? event.pendingExtensionUiIds : undefined, event.extensionStatuses);
        // The replay that follows brings each running call's start with its elapsed time.
        setToolClocks(endedToolClocks);
        if (event.isStreaming === true) {
          cancelEventStreamGrace();
          sdkAgentActiveRef.current = true;
          agentRunningRef.current = true;
          setAgentRunning(true);
          // The server replays every tool call still running right after this
          // event, so start from none: a call that ended while the stream was
          // down must not stay listed.
          setAgentPhase({ kind: "waiting_model" });
        }
        // Opening the stream is what resumes an idle-reaped session, so the
        // mount's state read may have found no runtime and no usage to show.
        if (sid) void refreshContextUsage(sid, true, event.queuedMessages === undefined);
        break;
      }
      case "agent_start":
        markPromptLanded();
        cancelEventStreamGrace();
        sdkAgentActiveRef.current = true;
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        // A retry's wait is over once its run starts, as pi's TUI shows it: the
        // successful auto_retry_end comes only with the retry's first complete
        // reply, which can stream for minutes.
        setRetryInfo(null);
        dispatch({ type: "start" });
        break;
      case "agent_end":
        // One logical prompt can emit multiple agent_end events before retrying,
        // compacting, or continuing messages queued by extension handlers.
        // Keep the stream open until prompt_done/agent_settled and the idle grace.
        if (!agentRunningRef.current) break;
        setAgentPhase(null);
        setRetryInfo(null);
        dispatch({ type: "end" });
        if (sessionIdRef.current) {
          const sid = sessionIdRef.current;
          invalidateSessionReads(sid);
          const runId = promptRunIdRef.current;
          const usageRequestId = ++contextUsageRequestIdRef.current;
          const tasksVersion = tasksEventVersion.current;
          const widgetVersion = extensionWidgetEventVersion.current;
          const queueVersion = queueEventVersion.current;
          loadSession(sid);
          fetch(`/api/agent/${encodeURIComponent(sid)}`)
            .then((r) => r.ok ? r.json() : null)
            .then((d: { state?: AgentStateResponse } | null) => {
              if (!d || !sessionHookMountedRef.current || endedSessionRef.current === sid || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
              syncLiveModel(d.state);
              applyLiveUsage(d.state, sid, runId, usageRequestId);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              applyExtensionStatusRead(d.state?.extensionStatuses, usageRequestId);
              applyWidgetSnapshot(d.state, widgetVersion);
              applyTasksSnapshot(d.state, sid, tasksVersion, usageRequestId);
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              applyQueueSnapshot(d.state ? d.state.queuedMessages : null, usageRequestId, queueVersion);
            })
            .catch(() => {});
        }
        break;
      case "agent_settled": {
        const agentWasActive = sdkAgentActiveRef.current;
        sdkAgentActiveRef.current = false;
        if (!agentWasActive || rpcPromptPendingRef.current) break;

        const sid = sessionIdRef.current;
        const wasRunning = settleUiStage();
        setIsCompacting(false);
        if (sid) {
          void loadSession(sid, false, false, { settled: true });
          scheduleEventStreamClose(sid);
        }
        if (wasRunning) {
          onAgentEnd?.({ aborted: event.aborted === true, ...(event.subagentsActive === true ? { subagentsActive: true } : {}) });
        }
        break;
      }
      case "prompt_done":
        {
          markPromptLanded();
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          optimisticUserMessageKeyRef.current = null;
          const firstNotification = notifyPromptStage(runId, event.aborted === true, event.subagentsActive === true);
          if (!promptWasPending && !firstNotification) break;

          const sid = sessionIdRef.current;
          // An extension-injected agent may already have started before the
          // command's prompt_done. Its agent_settled will read the finished history.
          if (!sdkAgentActiveRef.current) {
            if (sid) {
              // agent_end already let go of the older reads, and the read it started
              // came after the end: only with none since does one predate it.
              if (sessionReadSeqRef.current === readsBeforeRunEndRef.current) invalidateSessionReads(sid);
              void loadSession(sid, false, false, { settled: true });
            }
            settleUiStage();
            if (sid) scheduleEventStreamClose(sid);
          }
        }
        break;
      case "prompt_error":
        addNotice({ type: "error", message: event.errorMessage || "Command failed" });
        break;
      case "history_omitted": {
        // The server omitted these from the model's context, so the rows go too. The
        // read that would do it is the one loadSession refuses while this tab's own
        // prompt is in flight (preservePresentation), which is exactly when this fires.
        const omitted = new Set(event.entryIds);
        const ids = entryIdsRef.current;
        if (!omitted.size || !ids.some((id) => omitted.has(id))) break;
        const keep = ids.map((id) => !omitted.has(id));
        // Rows past the loaded ids belong to a streaming tail and have no id to match.
        setMessages((previous) => previous.filter((_, index) => index >= ids.length || keep[index]));
        setEntryIds(ids.filter((id) => !omitted.has(id)));
        break;
      }
      case "extension_error":
        addNotice({
          type: "error",
          message: extensionErrorMessage(event.extensionPath, event.error || "Extension command failed"),
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current || liveBranchMismatchRef.current) break;
        // Transcript system messages (prompt and tool loadout) are filtered
        // server-side; keep them out of the chat should one arrive.
        if (isSystemMessageEvent(event)) break;
        if (event.type === "message_start") {
          const msg = event.message;
          if (msg.role === "user") break;
          if ("content" in msg && msg.role === "assistant") {
            dispatch({ type: "snapshot", message: msg });
            if (msg.content.length > 0) setAgentPhase(null);
          } else {
            setAgentPhase(null);
          }
        } else {
          const delta = event.assistantMessageEvent;
          dispatch({ type: "delta", event: delta });
          if (delta.type !== "toolcall_start" && delta.type !== "toolcall_delta") {
            setAgentPhase(null);
          }
        }
        onStreamOutput?.();
        break;
      }
      case "user_message_entry": {
        // The entry pi appended for the user message_end just before (#1746).
        const delivered = deliveredUserMessageRef.current;
        deliveredUserMessageRef.current = null;
        setLiveUserEntryIds((ids) => withLiveUserEntryId(ids, delivered, event));
        break;
      }
      case "message_end": {
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) {
          // An extension's sendMessage({ display: true }) while idle (a timer, a
          // watcher): pi appends it to the session before this event, so a session
          // read (the live wrapper's SessionManager) shows it, as pi's TUI prints it at once.
          const idle = event.message;
          if (idle.role === "custom" && !isHiddenCustomMessage(idle) && sessionIdRef.current) {
            // A cold attach waiting for the opening read hasn't issued its GET.
            // This later anchored read covers that gap, preserving the loaded
            // prefix (and falling back to full history if the anchor is absent).
            const sync = liveHistorySyncRef.current;
            if (sync && !sync.pending && !presentationRef.current.explicitLeaf) {
              cancelLiveHistorySync();
              setCheckingLiveHistory(false);
            }
            idleMessageReadsRef.current?.(sessionIdRef.current);
          }
          break;
        }
        if (isSystemMessageEvent(event)) break;
        const completed = event.message as AgentMessage | undefined;
        if (completed) liveTranscriptVersionRef.current++;
        const historySync = liveHistorySyncRef.current;
        const needsInitialHistory = !historyReadyRef.current && promptRunIdRef.current === 0;
        const reconcileHistory = completed && (liveBranchMismatchRef.current || historySync || needsInitialHistory);
        if (reconcileHistory) {
          // Do not place a newer completion after a transcript with a gap, or
          // guess whether the next snapshot already includes it. Its persisted
          // entry is recovered by the read following this event instead.
          const sid = sessionIdRef.current;
          if (sid && (needsInitialHistory || historySync) && !historySync?.pending) catchUpLiveHistory(sid);
        } else if (completed?.role === "user") {
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. Consume only the still-adjacent
          // optimistic bubble; later same-text queue deliveries must render.
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          const bubble = optimisticKey === deliveredKey ? optimisticUserMessageRef.current : null;
          if (bubble && messagesRef.current.at(-1) === bubble) deliveredOptimisticBubbles.current.add(bubble);
          deliveredUserMessageRef.current = { timestamp: delivered.timestamp, messages: bubble ? [bubble, delivered] : [delivered] };
          // While the run's own bubble waits, a delivered user message is its prompt.
          if (optimisticKey) markPromptLanded();
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              return optimisticKey === deliveredKey
                ? prev
                : [...prev.slice(0, -1), delivered];
            }
            return [...prev, delivered];
          });
        } else if (completed) {
          // pi's notices.* (#1265): the wrapper sends them beside the message.
          const notices = event.transcriptNotices;
          setMessages((prev) => [...prev, withTranscriptNotices(normalizeToolCalls(completed), notices)]);
        }
        if (completed) {
          if (completed.role === "toolResult") {
            const { toolCallId: callId, isError } = completed as ToolResultMessage;
            if (!isError) setToolPartialOutputs((prev) => withoutToolPartialOutput(prev, callId));
            setToolClocks((prev) => withoutToolClock(prev, callId));
            setActiveToolResults((prev) => {
              if (!prev.has(callId)) return prev;
              const next = new Map(prev);
              next.delete(callId);
              return next;
            });
          }
          if (completed.role === "assistant") {
            const sid = sessionIdRef.current;
            if (sid) void refreshContextUsage(sid);
          }
        }
        dispatch({ type: "end" });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start": {
        // A call a tool made itself (a codemode script's) belongs to its
        // parent's card; listed here it would show as a top-level running tool,
        // and a call cut off by its script can end after the parent did.
        if (isNestedToolExecutionEvent(event)) break;
        dispatch({ type: "pause-rate" });
        const id = event.toolCallId;
        const name = event.toolName;
        const startedAt = performance.now();
        setToolClocks((prev) => applyToolClockEvent(prev, event, startedAt));
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools, finished: prev?.kind === "running_tools" ? prev.finished : undefined };
        });
        break;
      }
      case "tool_execution_update": {
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId;
        const name = event.toolName;
        const partialResult = event.partialResult as Partial<ToolResultMessage> | undefined;
        const content = partialResult?.content;
        if (Array.isArray(content)) {
          if (content.length > 0) {
            setToolPartialOutputs((prev) => new Map(prev).set(id, content));
          }
          setActiveToolResults((prev) => {
            const next = new Map(prev);
            next.set(id, {
              role: "toolResult",
              toolCallId: id,
              toolName: name,
              content,
              isError: partialResult?.isError,
              details: partialResult?.details,
            });
            return next;
          });
        }
        const progress = name === CODEMODE_TOOL_NAME
          ? getCodemodeProgress(event.partialResult)
          : getToolExecutionProgress(event.partialResult);
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          const existing = tools.find((tool) => tool.id === id);
          const updated = {
            id,
            name: name || existing?.name || "tool",
            progress: progress ?? existing?.progress,
          };
          return {
            kind: "running_tools",
            tools: [...tools.filter((tool) => tool.id !== id), updated],
            finished: prev?.kind === "running_tools" ? prev.finished : undefined,
          };
        });
        break;
      }
      case "tool_execution_end": {
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId;
        onToolEnd?.(event.toolName);
        const endedAt = performance.now();
        setToolClocks((prev) => applyToolClockEvent(prev, event, endedAt));
        const result = toolResultFromExecutionEnd(event);
        if (event.isError === false) setToolPartialOutputs((prev) => withoutToolPartialOutput(prev, id));
        setActiveToolResults((prev) => {
          if (!result && !prev.has(id)) return prev;
          const next = new Map(prev);
          if (result) next.set(id, result);
          else next.delete(id);
          return next;
        });
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === prev.tools.length) return prev;
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools, finished: (prev.finished ?? 0) + 1 };
        });
        break;
      }
      case "queue_update":
        markPromptLanded();
        applyQueueEvent(event);
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt, maxAttempts: event.maxAttempts, errorMessage: event.errorMessage });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      // A compaction's or branch summary's summarizer call failed and waits to try
      // again, on the same retry budget as a turn: pi's TUI shows the error and the
      // countdown, here the retry banner does for the wait, as for a turn's retry.
      case "summarization_retry_scheduled":
        setRetryInfo({ attempt: event.attempt, maxAttempts: event.maxAttempts, errorMessage: event.errorMessage });
        break;
      case "summarization_retry_attempt_start":
      case "summarization_retry_finished":
        setRetryInfo(null);
        break;
      case "compaction_start":
        compactionEventVersion.current++;
        if (event.reason === "manual" && pendingManualCompaction.current?.sid === sessionIdRef.current
          && !pendingManualCompaction.current.historyRead) {
          pendingManualCompaction.current.eventVersion = compactionEventVersion.current;
        }
        isCompactingRef.current = true;
        setIsCompacting(true);
        setCompactCancelled(false);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "compaction_end": {
        const sid = sessionIdRef.current;
        const pending = pendingManualCompaction.current;
        const localManual = event.reason === "manual" && pending?.sid === sid
          && pending.eventVersion === compactionEventVersion.current;
        compactionEventVersion.current++;
        isCompactingRef.current = false;
        setIsCompacting(false);
        setCompactCancelled(Boolean(event.aborted && !event.errorMessage));
        // pi sends summarization_retry_finished first; a stream down for that
        // retry missed it, and its banner would stay above an idle composer.
        setRetryInfo(null);
        if (event.errorMessage) {
          setCompactError(event.errorMessage);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, event.reason ?? "auto"));
          if (sid) {
            if (localManual) pending.historyRead ??= loadCompactedHistory(sid);
            else void loadCompactedHistory(sid);
          }
        }
        break;
      }
      case "bash_output": {
        // The wrapper's snapshot of a running `!` command's output tail.
        const output = event.output;
        if (!bashRunningRef.current || typeof output !== "string") break;
        // A slow stream may still carry the previous command's last snapshot.
        setPendingBash((pending) => (
          pending && !pending.result && pending.command === event.command ? { ...pending, liveOutput: output } : pending
        ));
        break;
      }
      case "editor_paste":
        if (typeof event.text === "string") opts.chatInputRef?.current?.pasteText(stripAnsi(event.text));
        break;
      case "extension_footer":
        applyExtensionDisplays({ extensionFooter: event.lines });
        break;
      case "extension_header":
        applyExtensionDisplays({ extensionHeader: event.lines });
        break;
      case "extension_ui_request":
        handleExtensionUiRequest(event);
        break;
      case "extension_ui_closed":
        removeExtensionDialog(event.id);
        break;
    }
  }, [markPromptLanded, cancelEventStreamGrace, setAgentPhase, dispatch, addNotice, opts.chatInputRef, handleExtensionUiRequest, removeExtensionDialog, closeEvents, onSessionEnded, extensionUiConnected, cancelLiveHistorySync, catchUpLiveHistory, refreshContextUsage, applyToolPolicy, invalidateRemoteToolReads, persistToolPolicy, loadSession, syncLiveModel, applyLiveUsage, applyExtensionStatusRead, applyExtensionDisplays, applyQueueEvent, applyQueueSnapshot, applyWidgetSnapshot, applyTasksSnapshot, settleUiStage, scheduleEventStreamClose, onAgentEnd, notifyPromptStage, onStreamOutput, messagesRef, setMessages, entryIdsRef, setEntryIds, onToolEnd, loadCompactedHistory]);
  handleAgentEventRef.current = handleAgentEvent;

  const handleSend = useCallback(async (message: string, images?: AttachedImage[]) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return;
    const isBashCommand = !images?.length && trimmedMessage.startsWith("!");
    // A `!` command may run beside a run, as in pi's TUI; one at a time.
    if (bashRunningRef.current || (agentRunningRef.current && !isBashCommand)) {
      // pi's TUI says why a second command waits.
      if (bashRunningRef.current && isBashCommand) addNotice({ type: "warning", message: translate("chat.bashAlreadyRunning") });
      restoreSubmission(message, images, composerDraftKey);
      return;
    }
    if (editEntryId) {
      // Navigate and prompt are two RPCs: a prompt rejected after navigating
      // keeps the new leaf until the server can apply both atomically.
      const entryId = editEntryId;
      setEdit(null);
      if (!(await handleNavigateRef.current?.(entryId))) {
        setEdit(entryId);
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
    }
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      await executeBashRef.current?.(bashCmd, isExcluded);
      return;
    }

    const promptRunId = promptRunIdRef.current + 1;
    cancelLiveHistorySync();
    setCheckingLiveHistory(false);
    updateLiveBranchMismatch(false);
    cancelEventStreamGrace();
    rpcPromptPendingRef.current = true;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    // What the view holds before the bubble: its last saved entry, and the same
    // text already sent since (the run messages the stream added), for #1432.
    const userKey = userMessageKey(userMsg);
    const savedViewIds = entryIdsRef.current;
    const lastEntryIdAtSend = savedViewIds.at(-1) ?? null;
    const sameTextAfterSend = countUserMessages(messagesRef.current.slice(savedViewIds.length), userKey);
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userKey;
    optimisticUserMessageRef.current = userMsg;
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "sending_prompt" });
    dispatch({ type: "start" });
    onPromptSent?.();

    const parkedDraftKey = isNew && newSessionCwd ? parkedNewSessionDraftKey(newSessionCwd) : null;
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    let sentSessionId = session?.id ?? null;
    let promptRequestStarted = false;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      cancelPromptBeforePost.current = null;
      dropUnconfirmedBubble(sentSessionId, userMsg);
      restoreSendDraft(sentSessionId, message, images, composerDraftKey, parkedDraftKey);
      rpcPromptPendingRef.current = false;
      settleUiStage();
    };
    cancelPromptBeforePost.current = cancel;

    try {
      if (isNew && newSessionCwd) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        if (cancelled) return;
        const sid = existingSid ?? await ensureNewSession();
        if (cancelled) return;
        if (!sid) throw new Error("Unable to create a session for the prompt");
        sentSessionId = sid;
        if (selectedModel) {
          setPendingModel(selectedModel);
          if (existingSid) {
            await sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
          }
        }
      }
      if (!sentSessionId) throw new Error("No active session for the prompt");
      if (cancelled) return;
      // A session switch closes the sending view's stream during its handshake.
      // Its one submitted POST still belongs to the original session.
      if (sessionHookMountedRef.current) {
        try {
          await ensureEventsConnected(sentSessionId);
        } catch (error) {
          if (sessionHookMountedRef.current || !(error instanceof AgentEventConnectionError) || error.status !== "closed") throw error;
        }
      }
      if (cancelled) return;
      if (endedSessionRef.current === sentSessionId) throw new Error("Session ended");
      cancelPromptBeforePost.current = null;
      promptRequestStarted = true;
      const ack = await sendAgentCommand<{ queued?: boolean }>(sentSessionId, {
        type: "prompt", message, ...(piImages?.length ? { images: piImages } : {}),
      });
      if (promptRunIdRef.current === promptRunId) markPromptLanded();
      if (ack?.queued && !deliveredOptimisticBubbles.current.has(userMsg)) dropUnconfirmedBubble(sentSessionId, userMsg);
      if (isNew && endedSessionRef.current !== sentSessionId) promoteNewSession(1, message);
      if (!sessionHookMountedRef.current || endedSessionRef.current === sentSessionId) return;
      setPromptMissingCwd(null);
      if (isSlashCommandPrompt) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
    } catch (e) {
      if (cancelled) return;
      console.error("Failed to send message:", e);
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e);
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // and the bubble until server state confirms the run is idle; the text
      // goes back only if the server never got it (settleUnconfirmedSend).
      // Nothing is sent again (#1432).
      if (!definitivelyRejected && sentSessionId) {
        if (landedPromptRunIdRef.current !== promptRunId) {
          unconfirmedSendRef.current = {
            runId: promptRunId,
            sid: sentSessionId,
            message,
            images,
            draftKey: composerDraftKey,
            parkedDraftKey,
            lastEntryIdAtSend,
            sameTextAfterSend,
            bubble: userMsg,
            key: userKey,
            command: isSlashCommandPrompt,
          };
          if (!sessionHookMountedRef.current || endedSessionRef.current === sentSessionId) releaseUnconfirmedSend();
        }
        if (sessionHookMountedRef.current && endedSessionRef.current !== sentSessionId) void waitForPromptSettlement(sentSessionId, promptRunId);
        return;
      }
      dropUnconfirmedBubble(sentSessionId, userMsg);
      restoreSendDraft(sentSessionId, message, images, composerDraftKey, parkedDraftKey);
      if (!sessionHookMountedRef.current || (sentSessionId && endedSessionRef.current === sentSessionId)) return;
      if (promptRunIdRef.current === promptRunId) rpcPromptPendingRef.current = false;
      // A folder that no longer exists never reached the model: the composer's
      // banner names it (translated) instead of the server's English notice.
      if (e instanceof AgentCommandError && e.missingCwd) setPromptMissingCwd(e.missingCwd);
      else addNotice({ type: "error", message: isManagedRunConflict(e) ? translate("chat.managedRunConflict") : e instanceof Error ? e.message : String(e) });
      // Rejection only describes this submission. Another tab or an event we
      // missed may still have a real run active for the same session, so keep
      // its SSE connection until server state says the wrapper is idle.
      if (sentSessionId) {
        void reconcileAgentState(sentSessionId);
        return;
      }
      agentRunningRef.current = false;
      closeEvents("send_failed");
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
    } finally {
      if (cancelPromptBeforePost.current === cancel) cancelPromptBeforePost.current = null;
    }
  }, [editEntryId, cancelLiveHistorySync, updateLiveBranchMismatch, cancelEventStreamGrace, entryIdsRef, messagesRef, setMessages, setAgentPhase, dispatch, onPromptSent, isNew, newSessionCwd, session?.id, addNotice, translate, restoreSubmission, composerDraftKey, setEdit, dropUnconfirmedBubble, restoreSendDraft, settleUiStage, promoteNewSession, newSessionModel, ensureNewSession, setPendingModel, ensureEventsConnected, waitForPromptSettlement, closeEvents, releaseUnconfirmedSend, reconcileAgentState, markPromptLanded]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    const startedAt = Date.now();
    setPendingBash({ command, excludeFromContext, startedAt });
    setBashRunning(true);
    let deferred: PendingBash | null = null;
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      // A `user_bash` handler's dialog (ctx.ui.confirm…) reaches the page only
      // through the stream, which a fresh composer has not opened yet. The
      // output streams through it too; without one it comes at the end.
      await ensureEventsConnected(sid).catch(() => {});
      const result = await sendAgentCommand<PendingBash["result"]>(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      if (agentRunningRef.current && result) {
        // pi writes it once the run ends; the card shows the output until then.
        deferred = { command, excludeFromContext, startedAt, result };
        // Only a read started after this one may take the card away.
        deferredBashReadSeqRef.current = sessionReadSeqRef.current;
      } else {
        await loadSession(sid);
        promoteNewSession(1, inputText);
      }
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      // A handler's error showed already, as the runner's extension_error.
      if (!(e instanceof AgentCommandError && e.code === EXTENSION_REPORTED_CODE)) {
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
      restoreSubmission(inputText, undefined, composerDraftKey);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(deferred);
      setBashRunning(false);
      const idleRead = idleReadAfterBashRef.current;
      idleReadAfterBashRef.current = null;
      if (idleRead) idleMessageReadsRef.current?.(idleRead);
    }
  }, [addNotice, composerDraftKey, ensureEventsConnected, ensureNewSession, loadSession, promoteNewSession, restoreSubmission, session]);
  executeBashRef.current = executeBash;

  // A `!` result held for the run's end (`PendingBash.result`): pi wrote it before the run
  // settled, so a read started now has it and the card goes (`afterRun`).
  // prompt_done and finishPromptWithoutStream() may start their history read
  // before clearing agentRunning, so make an afterRun read for the held card.
  const heldBashResult = pendingBash?.result;
  useEffect(() => {
    if (agentRunning || !heldBashResult) return;
    const sid = sessionIdRef.current;
    if (sid) void loadSession(sid, false, false, { force: true });
  }, [agentRunning, heldBashResult, loadSession]);


  /** Recall's and Stop's queued texts, and the images of prompts parked behind a compaction, back in the composer. */
  const restoreRecalledPrompts = useCallback((recalled: RecalledPrompts | null | undefined) => {
    const text = [...(recalled?.steering ?? []), ...(recalled?.followUp ?? [])].join("\n\n");
    if (recalled?.images?.length) restoreSubmission(text, recalled.images, composerDraftKey);
    else if (text) opts.chatInputRef?.current?.prependText(text);
  }, [composerDraftKey, opts.chatInputRef, restoreSubmission]);

  const handleAbort = useCallback(async () => {
    // Decide which operation Stop targets before withdrawing a pre-POST prompt.
    const stopBash = bashRunningRef.current && !agentRunningRef.current;
    cancelPromptBeforePost.current?.();
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (stopBash) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    const eventVersion = queueEventVersion.current;
    try {
      // Stop takes the queued messages back for the composer, as Esc does in pi's TUI,
      // with the prompts parked behind a compaction (and their images), as Recall does.
      const recalled = await sendAgentCommand<RecalledPrompts | null>(sid, { type: "abort" });
      // The server's queue_update only reaches us while SSE is connected; clear locally too.
      if (recalled && queueEventVersion.current === eventVersion) applyQueueEvent();
      restoreRecalledPrompts(recalled);
    } catch (e) {
      console.error("Failed to abort:", e);
    }
  }, [applyQueueEvent, restoreRecalledPrompts]);

  /** `draft` is what the new session's composer starts with: the forked message, as pi's /fork leaves it in the editor. */
  const handleFork = useCallback(async (entryId: string, draft?: ChatDraft) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork",
        entryId,
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        if (draft) setDraft(newSessionId, draft);
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      setForkingEntryId(null);
    }
  }, [addNotice, onSessionForked]);

  /**
   * pi's Fork for a session whose folder is gone (pi 1.5.2): the whole session
   * copied into `cwd`, a folder that exists (POST /api/sessions/[id]/fork
   * `{ cwd }`), then opened. The draft goes along, as the refused prompt was
   * given back to it. Resolves to an error to show, or null.
   */
  const forkIntoCwd = useCallback(async (cwd: string): Promise<string | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return translate("sidebar.forkNotFound");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd }),
      });
      const data = await res.json().catch(() => ({})) as { sessionId?: string; session?: SessionInfo; code?: string; error?: string };
      if (!res.ok || !data.sessionId || !data.session) {
        const { key, params } = forkFailureMessage(data.code, data.error ?? `HTTP ${res.status}`);
        return translate(key, params);
      }
      const input = opts.chatInputRef?.current;
      if (input) input.rekeyDraft(sid, data.sessionId);
      else rekeyDraft(sid, data.sessionId);
      onSessionForked?.(data.sessionId, data.session);
      return null;
    } catch (e) {
      return translate("sidebar.forkFailed", { error: e instanceof Error ? e.message : String(e) });
    }
  }, [onSessionForked, opts.chatInputRef, translate]);
  const canForkMissingCwd = Boolean(missingCwd) && !isNew && Boolean(session?.id)
    && session?.relation?.kind !== "subagent" && session?.relation?.kind !== "side";

  const handleNavigate = useCallback(async (entryId: string): Promise<boolean> => {
    if (bashRunningRef.current) return false;
    const sid = sessionIdRef.current;
    if (!sid) return false;
    cancelLiveHistorySync();
    setCheckingLiveHistory(false);
    updateLiveBranchMismatch(false);
    presentationRef.current = { generation: presentationRef.current.generation + 1, explicitLeaf: true, paged: false };
    diskPreviewRef.current = null;
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean }>(sid, {
        type: "navigate_tree",
        targetId: entryId,
      });
      if (result?.cancelled || sessionIdRef.current !== sid) return false;
      await loadSession(sid);
      return sessionIdRef.current === sid;
    } catch (e) {
      console.error("Failed to navigate:", e);
      return false;
    }
  }, [cancelLiveHistorySync, loadSession, updateLiveBranchMismatch]);
  handleNavigateRef.current = handleNavigate;

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    // pi refuses navigate_tree mid-run: it moves the one leaf the running agent
    // appends to. Switching only the view would render the live run under
    // another branch, so the switch waits for the run like the server does.
    if (bashRunningRef.current || agentRunningRef.current || isCompacting) return;
    // The branch shown already: nothing to switch. Since pi 1.8, navigating to the
    // leaf itself when it is a user or custom message moves the leaf to its parent,
    // as "Edit from here" means, which would drop that message from the context.
    if (leafId === activeLeafId) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    const previous = presentationRef.current;
    const generation = previous.generation + 1;
    presentationRef.current = { generation, explicitLeaf: Boolean(leafId), paged: false };
    const context = await loadContext(sid, leafId);
    if (presentationRef.current.generation !== generation) return;
    if (!context) {
      presentationRef.current = { ...previous, generation };
      return;
    }
    if (leafId) {
      sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId }).catch(() => {});
    }
  }, [activeLeafId, isCompacting, loadContext]);

  /**
   * Manual compaction (the Compact button and `/compact`). Never awaited by a
   * caller that holds the composer: the compact POST is blocking and lasts the
   * whole compaction, and `runBuiltinCommand` keeps the composer's fieldset
   * disabled until the command resolves. The compaction reports itself — the
   * Compacting status, Stop compaction, the result banner and its error.
   */
  /** Resolves false when the compaction failed. */
  const handleCompact = useCallback(async (customInstructions?: string): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid || isCompactingRef.current || pendingManualCompaction.current?.sid === sid) return true;
    const pending: NonNullable<typeof pendingManualCompaction.current> = { sid, eventVersion: compactionEventVersion.current };
    pendingManualCompaction.current = pending;
    const settleFromReply = () => {
      if (sessionIdRef.current !== sid || compactionEventVersion.current !== pending.eventVersion) return false;
      isCompactingRef.current = false;
      setIsCompacting(false);
      setRetryInfo(null);
      setCompactCancelled(false);
      return true;
    };
    try {
      await ensureEventsConnected(sid).catch(() => {});
      const result = await sendAgentCommand<CompactCommandResult>(sid, {
        type: "compact",
        ...(customInstructions ? { customInstructions } : {}),
      });
      // Normally the SDK events settle this. The command reply covers a missed
      // stream without changing the feedback from a more recent compaction.
      if (settleFromReply()) {
        setCompactError(null);
        setCompactResult(readCompactResult(result, "manual"));
      }
      if (sessionIdRef.current === sid) {
        // Share the post-save read with SSE. A successful POST also covers a
        // missed terminal event, without putting the composer in loading state.
        const history = await (pending.historyRead ??= loadCompactedHistory(sid));
        if (sessionIdRef.current === sid && history.status === "loaded") promoteNewSession();
      }
      return true;
    } catch (e) {
      if (settleFromReply()) {
        setCompactError(errorMessage(e));
        setCompactResult(null);
      }
      return false;
    } finally {
      if (pendingManualCompaction.current === pending) pendingManualCompaction.current = null;
    }
  }, [ensureEventsConnected, loadCompactedHistory, promoteNewSession]);

  // The banner otherwise stays until the next compaction, e.g. "Nothing to compact".
  const dismissCompactError = useCallback(() => setCompactError(null), []);


  /**
   * Fork this session into a side chat and open its tab: `/side` and the selected-text
   * popover. `prompt` is its first message, `name` what to call it instead of that
   * message's first line. Answers the refusal to show, or null.
   */
  const startSideChat = useCallback(async (prompt: string | null, name?: string): Promise<string | null> => {
    // The route refuses these too; a tab has nowhere to open another tab from.
    const relationKind = opts.session?.relation?.kind;
    if (relationKind === "side" || relationKind === "subagent") return translate(SIDE_REFUSAL_MESSAGES[relationKind]);
    // Unlike the other built-ins, no ensureNewSession(): forking a session
    // that does not exist yet has nothing to inherit.
    const sourceId = sessionIdRef.current;
    if (!sourceId) return translate("sideChat.error.noSession");
    const result = await createSideChat(sourceId, translate, name);
    if ("error" in result) return result.error;
    onSideSession?.(result.session, prompt);
    return null;
  }, [onSideSession, opts.session?.relation?.kind, translate]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (!result.action) {
        // A command that opens a panel says nothing: the panel is the answer.
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          // Detached on purpose. This must resolve now: runBuiltinCommand holds
          // the composer's fieldset disabled until the command resolves, and the
          // compact POST blocks for the whole compaction, which read as an input
          // box that stopped taking text until the session was switched away and
          // back. The compaction reports itself (Compacting status, Stop
          // compaction, result banner, error), so no completion notice here.
          // A failed compaction gives its instructions back, as the awaited command
          // left them in the composer.
          void handleCompact(args || undefined).then((compacted) => {
            if (!compacted && args) opts.chatInputRef?.current?.prependText(`/compact ${args}`);
          });
          return complete({ handled: true, action: "compact" });
        }

        case "auto-compact": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          // Read the live wrapper (this POST starts it if idle) so the toggle
          // follows settings.json, not the React default of `true`.
          const liveState = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
          const nextEnabled = !(liveState?.autoCompactionEnabled ?? true);
          await sendAgentCommand(sid, {
            type: "set_auto_compaction",
            enabled: nextEnabled,
          });
          setAutoCompactionEnabled(nextEnabled);
          return complete({
            handled: true,
            message: nextEnabled
              ? "Auto-compaction enabled"
              : "Auto-compaction disabled",
          });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if ((await loadSession(sid)).status === "loaded") promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          if (!onSessionStatsPanelOpen) return complete({ handled: true, message: formatSessionSummary(sessionStats, translate) });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "mcp": {
          // Only a bare /mcp, and only when pi's built-in MCP extension owns it or
          // nothing does (lib/mcp-command.ts): another extension's /mcp is sent as
          // before, and so is every subcommand, since `/mcp login`, `logout` and
          // `reconnect` act on this session's own connections. Returning before
          // onSend leaves no "/mcp" bubble and no sidebar row for a new chat; a
          // streaming run is not touched.
          if (args || !onOpenSettings) return { handled: false };
          const commands = await slashCommandsForMcp();
          if (!commands || !bareMcpOpensSettings(commands)) return { handled: false };
          onOpenSettings("mcp");
          return complete({ handled: true, action: "openSettings" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: "No assistant message to copy" });
          // copyText falls back to execCommand where navigator.clipboard is
          // missing: a page served over plain HTTP from a LAN address.
          await copyText(textToCopy);
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        case "clone": {
          if (!sid) return complete({ handled: true, error: "No active session to clone" });
          if (agentRunningRef.current || bashRunningRef.current) {
            return complete({ handled: true, error: "Cannot clone while the session is running" });
          }
          const appended = appendedLeafRef.current;
          const result = await sendAgentCommand<{ cancelled?: boolean; byExtension?: boolean; newSessionId?: string }>(sid, {
            type: "clone",
            leafId: appended?.base === activeLeafId && appended.lastEntryId === entryIdsRef.current.at(-1)
              ? appended.leafId
              : activeLeafId,
          });
          // A `session_before_fork` handler said no: as pi's /clone, nothing more is said
          // (the handler tells why, if it wants to).
          if (result?.cancelled && result.byExtension) return { handled: true };
          if (result?.cancelled || !result?.newSessionId) {
            return complete({ handled: true, error: "Cannot clone an empty or unsaved session" });
          }
          const completed = complete({ handled: true, message: "Cloned current session branch" });
          onSessionForked?.(result.newSessionId);
          return completed;
        }

        case "side": {
          const error = await startSideChat(args || null);
          return complete(error ? { handled: true, error } : { handled: true, action: "openSideChat" });
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    }
  }, [ensureNewSession, addNotice, isCompacting, handleCompact, opts.chatInputRef, loadSession, loadTools, loadSlashCommands, loadModels, promoteNewSession, onSessionStatsPanelOpen, sessionStats, translate, onOpenSettings, slashCommandsForMcp, activeLeafId, entryIdsRef, onSessionForked, startSideChat]);

  // Let AgentSession.prompt decide atomically whether to queue against the
  // current run or start a new turn if it settled while the request was in
  // flight. Direct steer/followUp calls can strand a message in an idle queue.
  const sendStreamingPrompt = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    const sid = sessionIdRef.current;
    const restore = () => restoreSubmission(message, images, composerDraftKey);
    // A pending history edit must branch when sent, never join the current run.
    if (editEntryId) {
      restore();
      return;
    }
    if (!sid) {
      restore();
      addNotice({ type: "error", message: "No active session for the queued message" });
      return;
    }
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        message,
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
    } catch (e) {
      console.error("Failed to submit streaming prompt:", e);
      restore();
      // A transport failure after dispatch is ambiguous: the server may have
      // accepted the queued prompt before the response was lost, so the notice
      // says the send is unconfirmed instead of failed (#1432).
      if (e instanceof AgentCommandError && e.missingCwd) {
        setPromptMissingCwd(e.missingCwd);
        return;
      }
      if (isPromptRejectedError(e)) addNotice({ type: "error", message: isManagedRunConflict(e) ? translate("chat.managedRunConflict") : e.message });
      else addUnconfirmedSendNotice();
    }
  }, [addNotice, addUnconfirmedSendNotice, composerDraftKey, editEntryId, restoreSubmission, translate]);

  const sendToolbarCommand = useCallback(async (command: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      // Verify that this is still an extension command (e.g. after /reload), not model input.
      const { commands } = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      if (!commands?.some((item) => item.source === "extension" && `/${item.name}` === command)) {
        addNotice({ type: "warning", message: translate("loopToDone.unconfirmed") });
        return;
      }
      await sendAgentCommand(sid, { type: "prompt", message: command, streamingBehavior: "followUp" });
      await refreshContextUsage(sid, true);
    } catch (error) {
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      if (isPromptRejectedError(error)) addNotice({ type: "error", message: isManagedRunConflict(error) ? translate("chat.managedRunConflict") : error.message });
      else addNotice({ type: "warning", message: translate("loopToDone.unconfirmed") });
    }
  }, [addNotice, refreshContextUsage, translate]);

  const handleSteer = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "steer", images);
  }, [sendStreamingPrompt]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    await sendStreamingPrompt(message, behavior, images);
  }, [sendStreamingPrompt]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "followUp", images);
  }, [sendStreamingPrompt]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, []);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const eventVersion = queueEventVersion.current;
    try {
      const result = await sendAgentCommand<RecalledPrompts>(sid, { type: "clear_queue" });
      if (sessionIdRef.current !== sid) return;
      // The stream can already show a prompt queued after this clear.
      if (queueEventVersion.current === eventVersion) applyQueueEvent();
      restoreRecalledPrompts(result);
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [addNotice, applyQueueEvent, restoreRecalledPrompts]);

  const handleToolPresetChange = useCallback(async (preset: ToolPreset) => {
    const toolNames = getToolNamesForPreset(preset);
    if (toolChangePending.current) return;
    toolChangePending.current = true;
    let activeSessionId: string;
    let generation: number;
    try {
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) {
        setPreferredToolPreset(preset);
        setToolPresetState(preset);
        return;
      }
      // Omitting toolNames retracts the pin. Only a successful change can
      // commit the new policy; a reconstructed wrapper may reuse the same id.
      const result = await sendAgentCommand<{ sessionId?: string; recreated?: boolean }>(sid, {
        type: "set_tools",
        ...(toolNames !== undefined ? { toolNames } : {}),
      });
      deleteSessionViewSnapshot(sid);
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      toolPolicyGeneration.current++;
      generation = ++toolChangeGeneration.current;
      const policy = { toolNames, chatOnly: isChatOnlySession({ toolNames }) };
      applyToolPolicy(policy);
      setPreferredToolPreset(preset);
      setData((previous) => previous?.sessionId === sid ? { ...previous, ...policy } : previous);
      activeSessionId = result?.sessionId ?? sid;
      if (activeSessionId !== sid || result?.recreated) {
        cancelEventStreamGrace();
        closeEvents("set_tools");
        // The old wrapper cancels its pending extension UI only after its stream has
        // closed, so those close events never arrive; drop the requests here instead
        // of leaving them queued in front of the new wrapper's.
        dropExtensionUiRequests();
        sessionIdRef.current = activeSessionId;
        setCommandSessionId(activeSessionId);
        if (result?.recreated && sessionPropIdRef.current === activeSessionId) {
          maintainEventsConnected(activeSessionId);
        }
      }
    } catch (e) {
      console.error("Failed to set tools:", e);
      return;
    } finally {
      toolChangePending.current = false;
    }
    // Hydration may wait for extension startup; it need not lock the picker.
    clearSlashCommands();
    applyExtensionDisplays({ extensionStatuses: [], extensionWidgets: [], extensionFooter: null, extensionHeader: null });
    if (projectTasks) setTasksWidget(undefined);
    const widgetVersion = ++extensionWidgetEventVersion.current;
    const tasksVersion = ++tasksEventVersion.current;
    const usageRequestId = ++contextUsageRequestIdRef.current;
    try {
      const [state] = await Promise.all([
        sendAgentCommand<AgentStateResponse>(activeSessionId, { type: "get_state" }),
        loadTools(activeSessionId),
      ]);
      if (sessionHookMountedRef.current && sessionIdRef.current === activeSessionId
        && generation === toolChangeGeneration.current) {
        setSystemPrompt(state.systemPrompt ?? "");
        applyExtensionStatusRead(state.extensionStatuses, usageRequestId);
        applyWidgetSnapshot(state, widgetVersion);
        applyTasksSnapshot(state, activeSessionId, tasksVersion, usageRequestId);
        syncLiveModel(state);
        // A tool change that kept the wrapper kept its extensions' displays too, and no event
        // will repeat them: the cleared ones come back from the state.
        applyExtensionDisplays(state);
      }
    } catch (e) {
      console.error("Failed to refresh state after changing tools:", e);
    }
  }, [applyExtensionStatusRead, applyExtensionDisplays, applyTasksSnapshot, applyToolPolicy, applyWidgetSnapshot, cancelEventStreamGrace, clearSlashCommands, closeEvents, dropExtensionUiRequests, loadTools, maintainEventsConnected, projectTasks, setToolPresetState, syncLiveModel]);

  // What a session read with its state (`loadSession(…, includeState)`) says is
  // under way on the server: a run or command, a `!` command, a compaction. The
  // mount and a hidden page's return show it the same way.
  const applyLoadedAgentState = useCallback((sid: string, agentState: LoadedAgentState | null) => {
    if (agentState?.running) {
      loadTools(sid);
      if (agentState.state?.isStreaming || agentState.state?.isPromptRunning) {
        sdkAgentActiveRef.current = Boolean(agentState.state.isStreaming);
        rpcPromptPendingRef.current = Boolean(agentState.state.isPromptRunning);
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase((prev) => runStatePhase(prev, agentState.state?.isStreaming === true));
        dispatch({ type: "resume" });
        if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
          void waitForPromptSettlement(sid, promptRunIdRef.current);
        }
      }
      if (agentState.state?.isBashRunning) {
        bashRunningRef.current = true;
        setBashRunning(true);
        void waitForBashSettlement(sid);
      }
    }
    if (agentState?.state?.isCompacting !== undefined) setIsCompacting(agentState.state.isCompacting);
  }, [dispatch, loadTools, setAgentPhase, waitForBashSettlement, waitForPromptSettlement]);

  // A released stream opened again, or a dropped one reconnected
  // (useSessionEventStream): read what it missed, shown as the mount shows it.
  readAfterReattachRef.current = (sid: string) => {
    void loadSession(sid, false, true, { restoreHistory: true }).then((load) => {
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      const agentState = load.status === "loaded" ? load.agentState : null;
      applyLoadedAgentState(sid, agentState);
      // A run that settled while the stream was down sent its end to nobody:
      // confirm with a fresh status read, then settle it as a missed end would.
      const live = agentState?.running && (agentState.state?.isStreaming || agentState.state?.isPromptRunning);
      if (load.status === "loaded" && !live && agentRunningRef.current) void waitForPromptSettlement(sid, promptRunIdRef.current);
    });
  };

  // A cached view is restored before the first paint. In a layout effect: a
  // passive one runs after the browser painted the "Loading session..." frame
  // whenever the mount did not come from a discrete event (a sidebar pick that
  // waited for its read, lib/session-view-prefetch.ts; a restore). The queue is
  // restored separately for display and refreshed when the stream connects.
  useLayoutEffect(() => {
    if (!session || !initialSnapshot) return;
    const cached = initialSnapshot;
    shownRevisionRef.current = cached.revision ? { sid: session.id, revision: cached.revision } : null;
    setData({
      sessionId: session.id,
      filePath: session.path ?? "",
      totalActiveMs: cached.totalActiveMs ?? 0,
      tree: (cached.summaryTree ?? []) as SessionData["tree"],
      hasBranches: cached.hasBranches,
      hasConversation: cached.hasConversation,
      toolNames: cached.toolNames,
      chatOnly: cached.chatOnly,
      leafId: cached.leafId,
      context: {
        messages: cached.messages,
        entryIds: cached.entryIds,
        oldestEntryId: cached.oldestEntryId,
        hasMore: cached.hasMore,
        turnsBefore: cached.turnsBefore,
        earlierPrompt: cached.earlierPrompt,
        thinkingLevel: cached.thinkingLevel,
        model: cached.model,
      },
      stats: cached.stats as SessionData["stats"],
    });
    activeLeafIdRef.current = cached.leafId;
    historyCursorRef.current = cached.oldestEntryId;
    hasEarlierMessagesRef.current = cached.hasMore;
    earlierTurnCountRef.current = cached.turnsBefore;
    setActiveLeafId(cached.leafId);
    setMessages(cached.messages);
    setEntryIds(cached.entryIds);
    setHistoryCursor(cached.oldestEntryId);
    setHasEarlierMessages(cached.hasMore);
    setEarlierTurnCount(cached.turnsBefore);
    setError(null);
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load session on mount
  useEffect(() => {
    sessionHookMountedRef.current = true;
    // Usage reads started before a remount are stale.
    contextUsageAppliedIdRef.current = contextUsageRequestIdRef.current;
    if (session) {
      sessionIdRef.current = session.id;
      const sid = session.id;
      const applyState = (value: LoadedAgentState | null) => {
        if (sessionHookMountedRef.current && sessionIdRef.current === sid && endedSessionRef.current !== sid) applyLoadedAgentState(sid, value);
      };
      if (initialSnapshot?.diskRevision) {
        if (initialSnapshot.toolNames !== undefined) setToolPresetState(getPresetFromToolNames(initialSnapshot.toolNames));
        // Runtime hydration belongs to the selected chat and never waits for a
        // history read. The latter is a cheap conditional check on a warm mount.
        void loadSelectedState(sid).then(applyState);
        void loadSession(sid, false, false, { checkDisk: true });
      } else if (initialSnapshot?.liveTailPhase !== undefined) {
        void loadSelectedState(sid).then(applyState);
        void loadSession(sid, false, false, { force: true, restoreHistory: true });
      } else {
        void loadSession(sid, !initialSnapshot, true, { force: true, restoreHistory: true })
          .then((load) => applyState(load.status === "loaded" ? load.agentState : null));
      }
    }
    return () => {
      sessionHookMountedRef.current = false;
      cancelLiveHistorySync();
      const abandonedDraftKey = isNew ? newSessionDraftKey : null;
      if (abandonedDraftKey) {
        queueMicrotask(() => {
          if (!sessionHookMountedRef.current && !newSessionPromotedRef.current) {
            clearDraft(abandonedDraftKey);
          }
        });
      }
      const sid = sessionIdRef.current;
      const saveQueue = sid && endedSessionRef.current !== sid && lastCacheWriteEpoch.current === sessionViewCacheEpoch();
      const currentData = dataRef.current;
      // Read at unmount, after the final batched event. These refs hold data, not DOM nodes.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const ids = entryIdsRef.current;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const displayed = messagesRef.current;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const lastQueue = queuedMessagesRef.current;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const lastPhase = agentPhaseRef.current?.kind;
      // A disk preview only describes the persisted prefix. Keep the messages
      // that came after it, even if the first history read is still in flight.
      if (sid && endedSessionRef.current !== sid && displayed.length > ids.length
        && !liveBranchMismatchRef.current && lastCacheWriteEpoch.current === sessionViewCacheEpoch()) {
        const base = getSessionViewSnapshot(sid, false);
        const sameEnd = base && base.leafId === activeLeafIdRef.current && base.entryIds.at(-1) === ids.at(-1);
        const prefix = sameEnd ? base.entryIds : ids;
        setSessionViewSnapshot({
          ...currentData?.context, ...(sameEnd ? base : {}), sessionId: sid,
          // A live suffix has not been checked by a disk read. Reopen it with
          // the live wrapper's history rather than validating the old disk token.
          revision: null, diskRevision: undefined,
          liveTailPhase: lastPhase === "running_tools" || lastPhase === "sending_prompt" ? null : lastPhase ?? restoredPhaseRef.current,
          historyView: presentationRef.current.explicitLeaf ? "branch" : presentationRef.current.paged ? "paged" : undefined,
          leafId: activeLeafIdRef.current, entryIds: prefix,
          messages: sameEnd ? [...base.messages.slice(0, prefix.length), ...displayed.slice(ids.length)] : displayed,
          loadedEntryIds: sameEnd ? base.loadedEntryIds : ids,
          oldestEntryId: sameEnd ? base.oldestEntryId : historyCursorRef.current,
          hasMore: sameEnd ? base.hasMore : hasEarlierMessagesRef.current,
          turnsBefore: sameEnd ? base.turnsBefore : earlierTurnCountRef.current,
          thinkingLevel: currentData?.context.thinkingLevel ?? "off", model: currentData?.context.model ?? null,
          toolNames: toolPolicyRef.current.toolNames, chatOnly: toolPolicyRef.current.chatOnly,
        });
      } else if (sid && endedSessionRef.current !== sid && currentData && currentData.sessionId === sid && currentData.snapshotRevision
        && !currentData.diskRevision && !presentationRef.current.paged && !presentationRef.current.explicitLeaf
        && lastCacheWriteEpoch.current === sessionViewCacheEpoch()) {
        const existing = getSessionViewSnapshot(sid);
        const coverable = !existing || snapshotCoversLoadedEntries(existing, ids);
        if (coverable) {
          setSessionViewSnapshot({
            sessionId: sid,
            revision: currentData.snapshotRevision,
            hasConversation: currentData.hasConversation,
            toolNames: currentData.toolNames,
            chatOnly: currentData.chatOnly,
            messages: displayed,
            entryIds: ids,
            leafId: activeLeafIdRef.current,
            oldestEntryId: historyCursorRef.current,
            hasMore: hasEarlierMessagesRef.current,
            turnsBefore: earlierTurnCountRef.current,
            summaryTree: undefined,
            earlierPrompt: currentData.context.earlierPrompt,
            thinkingLevel: currentData.context.thinkingLevel,
            model: currentData.context.model,
            stats: currentData.stats,
            totalActiveMs: currentData.totalActiveMs,
            loadedEntryIds: ids,
          });
        } else {
          deleteSessionViewSnapshot(sid);
        }
      }
      if (saveQueue) saveSessionQueue(sid, lastQueue);
      // After the snapshot above, so the bubble of a send given back leaves it.
      releaseUnconfirmedSendRef.current();
      bashRecoveryIdRef.current += 1;
      cancelEventStreamGrace();
      closeEvents();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const sid = session?.id;
    if (!sid || !opts.sessionDetailsRequested || dataRef.current?.tree.length) return;
    void loadSession(sid, false, false, { metadataOnly: true });
  }, [session?.id, opts.sessionDetailsRequested, loadSession]);

  useEffect(() => {
    const sid = session?.id;
    if (!sid || !initialSnapshot?.diskRevision) return;
    const check = () => {
      if (document.visibilityState === "visible" && navigator.onLine !== false && diskPreviewRef.current) {
        void loadSession(sid, false, false, { checkDisk: true });
      }
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [session?.id, initialSnapshot, loadSession]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    onSystemInfoLoaderChange?.(loadSystemInfo);
    return () => onSystemInfoLoaderChange?.(null);
  }, [loadSystemInfo, onSystemInfoLoaderChange]);

  const branchSwitchLocked = agentRunning || bashRunning || isCompacting;
  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange, branchSwitchLocked, data?.hasBranches);
  }, [data?.tree, data?.hasBranches, activeLeafId, handleLeafChange, branchSwitchLocked, onBranchDataChange]);

  useEffect(() => {
    if (!compactResult && !compactCancelled) return;
    const t = setTimeout(() => {
      setCompactResult(null);
      setCompactCancelled(false);
    }, 6000);
    return () => clearTimeout(t);
  }, [compactResult, compactCancelled]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  const thinkingLevel: ThinkingLevelOption = displayThinkingLevel ?? "auto";
  const messageKeys = useMemo(
    () => messageRenderKeys(entryIds, messages.length, messageKeyAliases),
    [entryIds, messages.length, messageKeyAliases],
  );

  // A bounded view can miss saved turns. Older detail replies can also
  // report zero own turns even when the side chat displays inherited history.
  const hasConversation = liveUserEntryIds.size > 0
    || (data?.hasConversation ?? Boolean(data?.context.earlierPrompt
      || data?.context.messages.some(({ role }) => role === "user" || role === "assistant")
      || (data?.stats && (data.stats.userMessages > 0 || data.stats.assistantMessages > 0))));

  return {
    // State
    data, loading, error, hasConversation, activeLeafId, messages, activeToolResults, toolPartialOutputs, toolClocks, entryIds, messageKeys, liveUserEntryIds, historyCursor, hasEarlierMessages, earlierTurnCount, streamingStore,
    agentRunning, modelNames, modelList, modelError, missingCwd, canForkMissingCwd, modelScopeWarnings, isModelScopeActive, allModelList, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, chatOnly, thinkingLevel,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, compactError, compactResult, compactCancelled, currentModel, displayModel, modelSwitching, sessionStats, autoCompactionEnabled,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, extensionUiWaiting, extensionDialog, waitingExtensionDialogCount, waitingCustomUis, longLivedCustomUis, extensionStatuses, extensionWidgets, extensionFooter, extensionHeader, tasksWidget, respondToExtensionUi, sendExtensionCustomInput,
    webCardWaits, webCardFallbacks, webCardsRevision, answerWebCard, messageWebCard, fallBackWebCard, commandSessionId,
    isAutoModelSelection: isNew && newSessionModel === null,
    isAutoThinkingSelection: isNew && newSessionThinkingLevel === null,
    defaultModel: newSessionDefaultModel,
    savedDefaultThinkingLevel,
    agentPhase, canShowLiveTail: !checkingLiveHistory && !liveBranchMismatch,
    visibleAgentPhase: liveBranchMismatch ? null : !checkingLiveHistory && agentRunning && agentPhase ? agentPhase
      : restoredPhase ? { kind: restoredPhase } : null,
    isNew,
    editEntryId,
    // Refs
    sessionIdRef, agentRunningRef,
    // Actions
    handleSend, sendToolbarCommand, handleAbort, startSideChat, handleFork, forkIntoCwd, handleNavigate, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    dismissCompactError,
    handleRecallQueue,
    handleBuiltinSlashCommand,
    handleEditContent,
    // Present only while a history edit is pending.
    cancelEdit: editEntryId ? cancelEdit : undefined,
    addNotice,
    setNoticePaused,
    handleToolPresetChange, handleThinkingLevelChange, handleSetDefaultModel, handleSetDefaultThinkingLevel, loadTools, loadSlashCommands, requestArgumentCompletions, loadAllModels, setActiveLeafId, setData, setMessages, loadContext,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
