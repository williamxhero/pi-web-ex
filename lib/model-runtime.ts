import {
  createAgentSessionServices,
  DefaultPackageManager,
  getAgentDir,
  type ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { rememberProviderModels } from "./deferred-provider-models";
import { serializeByKey } from "./key-serializer";
import { llamaCppExtension } from "./pi-sdk-internals";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";

/**
 * ModelRuntime that also includes providers registered by extensions (an
 * extension that calls `registerProvider` / `createProvider` during resource
 * loading). A bare `ModelRuntime.create()` only knows built-in providers plus
 * models.json, so extension-registered providers were invisible to the
 * provider-listing and auth routes.
 *
 * The agent dir acts as cwd so project-local extensions stay out; global
 * package extensions always load. Every call runs every extension factory, so
 * routes that only read the runtime use `getModelRuntimeWithExtensions()`.
 * The OAuth login stream and the catalog refresh build their own: `login()`
 * and a network `refresh()` change the runtime they run on, for seconds.
 */
export async function createModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  return (await createInstallationModelRuntime(agentDir, settingsManager)).runtime;
}

async function createInstallationModelRuntime(agentDir: string, settingsManager: SettingsManager) {
  const services = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      extensionFactories: [llamaCppExtension],
      // Only ModelRuntime is needed here; skip scanning skills/prompts/themes/context files.
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  await rememberProviderModels(services.modelRuntime);
  // The SDK keeps import/factory errors on the loader, separately from
  // diagnostics emitted while applying pending model registrations.
  const extensionErrors = services.resourceLoader.getExtensions().errors.length;
  const registrationErrors = services.diagnostics.filter(({ type }) => type === "error").length;
  if (extensionErrors || registrationErrors) {
    // Extension-supplied error strings and paths can contain credentials or
    // user data. Log the failure phase and count, not either raw value.
    console.warn("[pi-web] installation model extension load failed", { extensionErrors, registrationErrors });
  }
  return { runtime: services.modelRuntime, extensionErrors, registrationErrors };
}

/**
 * Build a SettingsManager for `cwd` honoring project trust, without loading
 * extensions or scanning skills/prompts/themes. Trusted by the folder's
 * decision, as a session's settings are (`startRpcSession()`).
 */
export function createSettingsManagerForCwd(cwd: string, agentDir = getAgentDir()): SettingsManager {
  return SettingsManager.create(cwd, agentDir, { projectTrusted: getProjectTrustStatus(cwd, agentDir).trusted });
}

/**
 * Whether `cwd` is trusted and declares project-local extensions or packages
 * that require a per-cwd extension load instead of reusing the shared runtime.
 */
export function hasProjectExtensionOverrides(cwd: string, settingsManager: SettingsManager): boolean {
  if (!cwd || !settingsManager.isProjectTrusted()) return false;
  const project = settingsManager.getProjectSettings();
  return Boolean(
    (project.extensions && project.extensions.length > 0)
    || (project.packages && project.packages.length > 0)
    || existsSync(join(cwd, ".pi", "extensions")),
  );
}

/**
 * Return the extension-loaded ModelRuntime for `cwd`.
 *
 * Folders without trusted project extensions/packages reuse the process-shared
 * runtime (`getModelRuntimeWithExtensions()`), which refreshes `models.json`,
 * `auth.json`, and `models-store.json` offline without re-importing extensions
 * or clearing the SDK's single-cwd extension cache across folders.
 */
export async function getModelRuntimeForCwd(
  cwd: string,
  settingsManager: SettingsManager,
  agentDir = getAgentDir(),
): Promise<ModelRuntime> {
  if (!hasProjectExtensionOverrides(cwd, settingsManager)) {
    return getModelRuntimeWithExtensions();
  }
  const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      extensionFactories: [llamaCppExtension],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
    ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
  });
  await rememberProviderModels(services.modelRuntime);
  return services.modelRuntime;
}
/** Use the shared installation model list, but do not validate a save against a partial list. */
export async function getGlobalModelRuntime(settingsManager: SettingsManager) {
  return refreshSharedModelRuntime(getAgentDir(), settingsManager, true);
}

/**
 * The options pi's TUI passes to `ModelRuntime.login()`. Sign in with ChatGPT
 * (the `openai` provider's OAuth) refuses to start without this installation's
 * device ID; pi creates it on first use and keeps it as `deviceId` in the
 * global settings.json, so the TUI and Pi Web sign in as the same host.
 * `flush()` waits for that first write.
 */
export function createLoginOptions(agentDir = getAgentDir()) {
  const settingsManager = SettingsManager.create(agentDir, agentDir);
  return {
    options: { getDeviceId: () => settingsManager.getOrCreateDeviceId() },
    flush: () => settingsManager.flush(),
  };
}

type InstallationModelRuntime = Awaited<ReturnType<typeof createInstallationModelRuntime>>;

interface SharedModelRuntime {
  agentDir: string;
  fingerprint: string;
  build: Promise<InstallationModelRuntime>;
  /** This entry's refresh queue, so a refresh stuck in an extension holds no later entry. */
  queueKey: string;
  /** Infinity while the runtime is being built, so every caller joins that build. */
  expiresAt: number;
}

declare global {
  var __piWebSharedModelRuntime: SharedModelRuntime | undefined;
}

// The TTL bounds the Web runtime lifetime; rebuilding it does not invalidate
// the SDK’s process-local factory cache.
const SHARED_MODEL_RUNTIME_TTL_MS = 60 * 60_000;
const REFRESH_QUEUE_KEY: symbol = Symbol.for("pi-web:shared-model-runtime-refresh");

/**
 * One extension-loaded runtime per agent dir, shared by the routes that only
 * read it: the provider lists, Models switches, and General's legacy refresh,
 * logout/API-key provider lookups and MCP Test's provider token (#1226).
 *
 * Building one runs every extension, and the SDK keeps its extension factory
 * cache for one cwd only, so a build at the agent dir after a session's build
 * at its project re-imports every extension and blocks the event loop while
 * it does. Only the extension registrations are reused: each call refreshes
 * the runtime offline, which reads models.json, auth.json and
 * models-store.json again, so auth status is as fresh as a new runtime's.
 * Pi Web's own plugin changes and reloads call
 * `invalidateModelRuntimeWithExtensions()`.
 */
export async function getModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  return refreshSharedModelRuntime(agentDir, settingsManager);
}

async function resolveInstallationExtensions(agentDir: string, settingsManager: SettingsManager) {
  // Discover the enabled entrypoints with Pi's own installation-only rules, without
  // importing or running them. The fingerprint detects changes to enabled
  // entrypoints, not to modules they import.
  const manager = new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager, builtinExtensions: ["llama.cpp"] });
  const { extensions } = await manager.resolve(async () => "skip");
  const paths = extensions.filter((resource) => resource.enabled).map((resource) => resource.path);
  const enabled = paths.flatMap((path) => {
    if (path.startsWith("builtin:")) return [];
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? [[stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]] : [];
  });
  return JSON.stringify([paths, enabled]);
}

async function refreshSharedModelRuntime(agentDir: string, settingsManager: SettingsManager, checkExtensions = false) {
  const activeEntry = () => {
    const entry = globalThis.__piWebSharedModelRuntime;
    return entry?.agentDir === agentDir && entry.expiresAt > Date.now() ? entry : undefined;
  };
  let entry = activeEntry();
  if (!entry || checkExtensions) {
    const fingerprint = await resolveInstallationExtensions(agentDir, settingsManager);
    entry = activeEntry();
    if (!entry || entry.fingerprint !== fingerprint) {
      entry = buildSharedModelRuntime(agentDir, fingerprint, settingsManager);
      globalThis.__piWebSharedModelRuntime = entry;
    }
  }
  // Awaited outside the queue: a build stuck in an extension factory (the SDK
  // awaits each one with no timeout) would otherwise hold every later call,
  // even after invalidation.
  const build = await entry.build;
  if (checkExtensions) {
    const settingsError = settingsManager.drainErrors().find(({ scope }) => scope === "global");
    if (settingsError) throw settingsError.error;
    if (build.extensionErrors || build.registrationErrors) throw new Error("Incomplete installation model list");
  }
  // One refresh at a time, each started after its caller asked. When two
  // overlap, the SDK keeps only the later availability pass, and the earlier
  // caller returned the auth status from before both: a key saved a moment
  // ago still read as missing.
  return serializeByKey(REFRESH_QUEUE_KEY, entry.queueKey, async () => {
    await build.runtime.refresh({ allowNetwork: false });
    await rememberProviderModels(build.runtime);
    return build.runtime;
  });
}

function buildSharedModelRuntime(agentDir: string, fingerprint: string, settingsManager: SettingsManager): SharedModelRuntime {
  const entry: SharedModelRuntime = {
    agentDir,
    fingerprint,
    build: createInstallationModelRuntime(agentDir, settingsManager),
    // A refresh runs extension providers' refreshModels(), which the SDK awaits
    // with no timeout: one stuck there blocks only this entry's queue, and the
    // entry after an invalidation starts its own.
    queueKey: `${agentDir}\0${randomUUID()}`,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  entry.build.then(
    ({ extensionErrors, registrationErrors }) => {
      // A failed import/factory/registration can be repaired via a dependency
      // or credentials without changing the entrypoint's fingerprint.
      entry.expiresAt = extensionErrors || registrationErrors ? 0 : Date.now() + SHARED_MODEL_RUNTIME_TTL_MS;
    },
    () => {
      // A failed build is not kept: the next caller tries again.
      if (globalThis.__piWebSharedModelRuntime === entry) globalThis.__piWebSharedModelRuntime = undefined;
    },
  );
  return entry;
}

/** Build the shared runtime again on its next use, after the extension set may have changed. */
export function invalidateModelRuntimeWithExtensions(): void {
  globalThis.__piWebSharedModelRuntime = undefined;
}
