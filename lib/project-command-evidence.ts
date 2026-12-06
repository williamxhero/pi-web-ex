import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./is-record";

// Host-written session entries, separate from extension tool results or displayed output.
export const PROJECT_COMMAND_CLEANUP_UNCONFIRMED = "pi-web:project-command-cleanup-unconfirmed";
export const PROJECT_COMMAND_OUTCOME = "pi-web:project-command-outcome";

export type ProjectCommandOutcome = { key: string; exitCode?: number; failed: boolean; toolCallId?: string };
export type ProjectCommandDiagnostic = Pick<ProjectCommandOutcome, "exitCode" | "toolCallId">;

export function readProjectCommandDiagnostic(value: Record<string, unknown>): ProjectCommandDiagnostic {
  const { exitCode, toolCallId } = value;
  return {
    ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
    ...(typeof toolCallId === "string" && toolCallId ? { toolCallId } : {}),
  };
}

export function readProjectCommandOutcomes(entries: readonly SessionEntry[], from: number, to = entries.length) {
  const outcomes = new Map<string, ProjectCommandOutcome>();
  for (let i = from; i < to; i += 1) {
    const entry = entries[i];
    if (entry.type !== "custom" || entry.customType !== PROJECT_COMMAND_OUTCOME || !isRecord(entry.data)) continue;
    const { key, failed } = entry.data;
    if (typeof key !== "string" || typeof failed !== "boolean") continue;
    outcomes.set(key, { key, failed, ...readProjectCommandDiagnostic(entry.data) });
  }
  return outcomes;
}

export function projectCommandDiagnostics(
  outcomes: ReadonlyMap<string, ProjectCommandOutcome>,
): { commandDiagnostics?: ProjectCommandDiagnostic[] } {
  const diagnostics: ProjectCommandDiagnostic[] = [];
  for (const outcome of outcomes.values()) {
    if (outcome.failed) diagnostics.push(readProjectCommandDiagnostic(outcome));
  }
  return diagnostics.length ? { commandDiagnostics: diagnostics } : {};
}

type Session = object;
type LiveEvidence = { outcomes: Map<string, ProjectCommandOutcome>; cleanupUnconfirmed: boolean };
const runs = new WeakMap<Session, LiveEvidence>();

export function beginProjectCommandRun(session: Session): void {
  if (!runs.has(session)) runs.set(session, { outcomes: new Map(), cleanupUnconfirmed: false });
}

export function takeProjectCommandRun(session: Session): LiveEvidence | undefined {
  const run = runs.get(session);
  runs.delete(session);
  return run;
}

/** Keep live evidence before writing it: disk diagnostics cannot decide a running command's outcome. */
export function projectCommandEvidence(session: Session | undefined, append: (type: string, data?: unknown) => void) {
  return {
    record(outcome: ProjectCommandOutcome): void {
      if (session) runs.get(session)?.outcomes.set(outcome.key, outcome);
      append(PROJECT_COMMAND_OUTCOME, outcome);
    },
    cleanupUnconfirmed(): void {
      const live = session && runs.get(session);
      if (live) live.cleanupUnconfirmed = true;
      append(PROJECT_COMMAND_CLEANUP_UNCONFIRMED);
    },
  };
}
