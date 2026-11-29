import { spawn } from "node:child_process";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { errorCode } from "./errors";
import { refreshGlobalModelRuntime } from "./model-runtime";
import type { ModelsData } from "./models-cache";

export const GLOBAL_MODEL_CONFIGURATION_ERROR = "Could not load the global model configuration";
const WORKER_DEADLINE_MS = 15_000;

interface GlobalModelDefaults {
  candidates: ModelsData;
  startupThinkingLevels: string[];
  availableModelIds?: string[];
}

type WorkerResult = GlobalModelDefaults | { failure: "locked" | "config" | "load" };

/** The SDK waits synchronously for its file lock. Yield before retrying so an
 * async lock holder (e.g. General's built-in tools read) can finish releasing it. */
export async function retryLockedSettings<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (errorCode(error) !== "ELOCKED" || attempt >= 2) throw error;
      await wait(40 * (attempt + 1));
    }
  }
}

function candidateWorkerPath(): string {
  // Installed and direct Next launches get an absolute package path. Only
  // direct source imports (route unit tests) need the module-relative path.
  const packageDir = process.env.PI_WEB_PACKAGE_DIR;
  if (packageDir && isAbsolute(packageDir)) return join(packageDir, "bin", "global-model-candidate-worker.mjs");
  if (process.env.NODE_ENV === "production") throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  return fileURLToPath(new URL("../bin/global-model-candidate-worker.mjs", import.meta.url));
}

function sourceTestPreloads(): string[] {
  if (!process.argv[1]?.endsWith(".test.mjs")) return [];
  // Retain test SDK overlays, but never inherit --test, --inspect or other
  // host runtime flags (including Next's debugging flags).
  const args: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i];
    const preload = arg.startsWith("--require=") ? arg.slice("--require=".length)
      : arg === "--require" || arg === "-r" ? process.execArgv[++i] : undefined;
    if (preload) args.push("--require", preload.startsWith(".") ? resolve(preload) : preload);
  }
  return args;
}

export async function loadGlobalModelDefaults(): Promise<GlobalModelDefaults> {
  try {
    // Preserve the host refresh/cache/replay lifecycle and its ordering for General.
    await refreshGlobalModelRuntime();
    return await resolveGlobalModelDefaults();
  } catch (error) {
    if (errorCode(error) === "ELOCKED") throw error;
    throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  }
}

/** Resolve installation candidates without refreshing the Web/session host. */
export async function resolveGlobalModelDefaults(availabilityProvider?: string): Promise<GlobalModelDefaults> {
  try {
    const workerPath = candidateWorkerPath();
    const result = await new Promise<WorkerResult>((resolve) => {
      // Keep the inherited installation/auth environment for SDK discovery,
      // not host flags such as an inspector from NODE_OPTIONS.
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      const child = spawn(process.execPath, [...sourceTestPreloads(), workerPath, ...(availabilityProvider ? [availabilityProvider] : [])], {
        cwd: dirname(workerPath),
        env,
        shell: false,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      });
      let reply: WorkerResult | undefined;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve({ failure: "load" });
      }, WORKER_DEADLINE_MS);
      child.on("message", (message: { type?: string; result?: WorkerResult } | null) => {
        if (message?.type === "global-model-candidates") reply = message.result;
      });
      child.once("error", () => {
        clearTimeout(timer);
        child.kill("SIGKILL");
        resolve({ failure: "load" });
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve((code === 0 && reply) || { failure: "load" });
      });
    });
    if (!("failure" in result)) return result;
    if (result.failure === "locked") {
      throw Object.assign(new Error(GLOBAL_MODEL_CONFIGURATION_ERROR), { code: "ELOCKED" });
    }
    throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  } catch (error) {
    // Never return path/import/registration details from a failed worker launch.
    if (errorCode(error) === "ELOCKED") throw error;
    throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  }
}
