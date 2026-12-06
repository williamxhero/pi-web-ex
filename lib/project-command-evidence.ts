// Host-written session entries, separate from extension tool results or displayed output.
export const PROJECT_COMMAND_CLEANUP_UNCONFIRMED = "pi-web:project-command-cleanup-unconfirmed";
export const PROJECT_COMMAND_OUTCOME = "pi-web:project-command-outcome";

export type ProjectCommandOutcome = { key: string; exitCode?: number; failed: boolean; toolCallId?: string };
export type ProjectCommandDiagnostic = Pick<ProjectCommandOutcome, "exitCode" | "toolCallId">;

export function readProjectCommandDiagnostic(value: object): ProjectCommandDiagnostic {
  const { exitCode, toolCallId } = value as Record<string, unknown>;
  return {
    ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
    ...(typeof toolCallId === "string" && toolCallId ? { toolCallId } : {}),
  };
}
type EvidenceEntry = { type?: unknown; customType?: unknown; data?: unknown };

function readProjectCommandOutcomes(entries: readonly EvidenceEntry[], from: number) {
  const outcomes = new Map<string, Record<string, unknown>>();
  for (let i = from; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== PROJECT_COMMAND_OUTCOME || !entry.data || typeof entry.data !== "object") continue;
    const outcome = entry.data as Record<string, unknown>;
    if (typeof outcome.key !== "string" || typeof outcome.failed !== "boolean") continue;
    outcomes.set(outcome.key, outcome);
  }
  return outcomes;
}

export function projectCommandDiagnostics(
  entries: readonly EvidenceEntry[],
  from: number,
  live?: ReadonlyMap<string, ProjectCommandOutcome>,
): { commandDiagnostics?: ProjectCommandDiagnostic[] } {
  const diagnostics: ProjectCommandDiagnostic[] = [];
  for (const outcome of (live ?? readProjectCommandOutcomes(entries, from)).values()) {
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
