import {
  createAgentSessionServices,
  DefaultPackageManager,
  getAgentDir,
  type ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { extensionOrigin, resolveDeferredGlobalModels, trackGlobalProviderRegistrations } from "./global-provider-registrations";
import { rememberProviderModels } from "./deferred-provider-models";
import { serializeByKey } from "./key-serializer";
import { clearSdkExtensionFactoryCache, llamaCppExtension } from "./pi-sdk-internals";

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
  const registrations = trackGlobalProviderRegistrations();
  const services = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    settingsManager,
    resourceLoaderOptions: { extensionFactories: [llamaCppExtension], extensionsOverride: registrations.capture },
  });
  registrations.remember(services);
  await rememberProviderModels(services.modelRuntime);
  return {
    runtime: services.modelRuntime,
    registrationFailed: services.diagnostics.some(({ type }) => type === "error"),
  };
}

/** Settings General uses the same installation runtime as Models, with a fresh settings read. */
export async function createGlobalModelServices() {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  const loadError = settingsManager.drainErrors().find((entry) => entry.scope === "global");
  if (loadError) throw loadError.error;
  const { build, modelRuntime, enabled } = await refreshSharedModelRuntime(agentDir, settingsManager, true);
  if (build.registrationFailed) throw new Error("Could not load global extension model registrations");
  const { models: deferred, providers } = await resolveDeferredGlobalModels(agentDir, enabled, modelRuntime);
  return {
    modelRuntime, settingsManager, deferred,
    providerNames: new Map([...modelRuntime.getProviders(), ...providers].map(({ id, name }) => [id, name.trim() || id])),
  };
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
  resources: InstallationExtensions;
  build: Promise<InstallationModelRuntime>;
  /** This entry's refresh queue, so a refresh stuck in an extension holds no later entry. */
  queueKey: string;
  /** Infinity while the runtime is being built, so every caller joins that build. */
  expiresAt: number;
}

declare global {
  var __piWebSharedModelRuntime: SharedModelRuntime | undefined;
}

// The TTL and the existing plugin/reload invalidation also cover changes to
// files imported by an extension (not just to the entrypoint itself).
const SHARED_MODEL_RUNTIME_TTL_MS = 60 * 60_000;
const REFRESH_QUEUE_KEY: symbol = Symbol.for("pi-web:shared-model-runtime-refresh");

/**
 * One extension-loaded runtime per agent dir, shared by the routes that only
 * read it: Settings General's defaults, the provider lists, Models switches,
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
  return (await refreshSharedModelRuntime(agentDir, settingsManager)).modelRuntime;
}

async function resolveInstallationExtensions(agentDir: string, settingsManager: SettingsManager) {
  // Discover the enabled entrypoints with Pi's own installation-only rules, without
  // importing or running them. Removal/disable and direct file changes invalidate
  // the build immediately; the existing TTL and explicit reload cover dependencies.
  const manager = new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager, builtinExtensions: ["llama.cpp"] });
  const { extensions } = await manager.resolve(async () => "skip");
  const paths = extensions.filter((resource) => resource.enabled).map((resource) => resource.path);
  const enabled = paths.flatMap((path) => {
    if (path.startsWith("builtin:")) return [];
    const origin = extensionOrigin(path);
    return origin ? [origin] : [];
  });
  return { enabled, fingerprint: JSON.stringify([paths, enabled]) };
}

type InstallationExtensions = Awaited<ReturnType<typeof resolveInstallationExtensions>>;

async function refreshSharedModelRuntime(agentDir: string, settingsManager: SettingsManager, checkExtensions = false) {
  const activeEntry = () => {
    const entry = globalThis.__piWebSharedModelRuntime;
    return entry?.agentDir === agentDir && entry.expiresAt > Date.now() ? entry : undefined;
  };
  let entry = activeEntry();
  if (!entry || checkExtensions) {
    const resources = await resolveInstallationExtensions(agentDir, settingsManager);
    entry = activeEntry();
    if (!entry || entry.resources.fingerprint !== resources.fingerprint) {
      entry = buildSharedModelRuntime(agentDir, resources, settingsManager);
      globalThis.__piWebSharedModelRuntime = entry;
    }
  }
  // Awaited outside the queue: a build stuck in an extension factory (the SDK
  // awaits each one with no timeout) would otherwise hold every later call,
  // even after invalidation.
  const build = await entry.build;
  // One refresh at a time, each started after its caller asked. When two
  // overlap, the SDK keeps only the later availability pass, and the earlier
  // caller returned the auth status from before both: a key saved a moment
  // ago still read as missing.
  return serializeByKey(REFRESH_QUEUE_KEY, entry.queueKey, async () => {
    await build.runtime.refresh({ allowNetwork: false });
    await rememberProviderModels(build.runtime);
    return { build, modelRuntime: build.runtime, enabled: entry.resources.enabled };
  });
}

function buildSharedModelRuntime(agentDir: string, resources: InstallationExtensions, settingsManager: SettingsManager): SharedModelRuntime {
  const entry: SharedModelRuntime = {
    agentDir,
    resources,
    // A rebuild (rather than every read) must re-import changed entrypoints.
    build: clearSdkExtensionFactoryCache().then(() => createInstallationModelRuntime(agentDir, settingsManager)),
    // A refresh runs extension providers' refreshModels(), which the SDK awaits
    // with no timeout: one stuck there blocks only this entry's queue, and the
    // entry after an invalidation starts its own.
    queueKey: `${agentDir}\0${randomUUID()}`,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  entry.build.then(
    ({ registrationFailed }) => {
      // Failed registrations must be retryable even if an extension reads a
      // prerequisite other than its entry file (e.g. auth or an imported module).
      entry.expiresAt = registrationFailed ? 0 : Date.now() + SHARED_MODEL_RUNTIME_TTL_MS;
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
