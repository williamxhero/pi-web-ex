import { existsSync } from "fs";
import { stat } from "fs/promises";
import { resolve } from "path";
import { createAgentSessionServices, getAgentDir, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  loadModelsWithCache,
  withModelRuntimeError,
  withSafeModelLoadFailure,
  type ModelsData,
} from "@/lib/models-cache";
import { orderSelectorModels, resolveVisibleModels, selectInitialModelScope } from "@/lib/model-scope";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { projectTrustReloadOptions } from "@/lib/project-trust";
import { llamaCppExtension } from "@/lib/pi-sdk-internals";
import { providerDisplayNames, rememberProviderModels, withDeferredProviderModels } from "@/lib/deferred-provider-models";
import { trackGlobalProviderRegistrations } from "@/lib/global-provider-registrations";
import { inferRemovedWorktree } from "@/lib/worktree";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { loadGlobalModelDefaults, retryLockedSettings } from "@/lib/global-model-defaults";

export const dynamic = "force-dynamic";

async function loadModels(cwd: string, scopeAll = false): Promise<ModelsData> {
  const nameMap = new Map<string, string>();
  let defaultModel: { provider: string; modelId: string } | null = null;
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};

  const agentDir = getAgentDir();
  // Gate untrusted project extensions: enumerating models still imports and
  // runs a repository's .pi/extensions factories, so honor project trust here
  // too (see lib/project-trust.ts, #236).
  const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
  const registrations = trackGlobalProviderRegistrations();
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    resourceLoaderOptions: { extensionFactories: [llamaCppExtension], extensionsOverride: registrations.capture },
    ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
  });
  registrations.remember(services);
  const modelError = services.modelRuntime.getError();
  const settings: SettingsManager = services.settingsManager;
  await rememberProviderModels(services.modelRuntime);
  // `enabledModels` supports globs and fuzzy patterns, so resolve it the same
  // way the CLI does instead of comparing pattern strings literally (#307).
  const scope = await resolveVisibleModels(
    withDeferredProviderModels(services.modelRuntime),
    scopeAll ? undefined : settings.getEnabledModels(),
  );
  const { visible, thinkingLevelPins, warnings } = scope;
  const modelList = listModels(scope, providerDisplayNames(services.modelRuntime));
  for (const m of visible) {
    const key = `${m.provider}:${m.id}`;
    nameMap.set(key, m.name);
    thinkingLevels[key] = getSupportedThinkingLevels(m);
    if (m.thinkingLevelMap) thinkingLevelMaps[key] = m.thinkingLevelMap;
  }

  const defaultProvider = settings.getDefaultProvider();
  const defaultModelId = settings.getDefaultModel();
  const initial = selectInitialModelScope(scope, {
    ...(defaultProvider && defaultModelId
      ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
      : {}),
  });
  if (initial.model) {
    defaultModel = { provider: initial.model.provider, modelId: initial.model.id };
  }
  const defaultThinkingLevel = initial.thinkingLevel
    ?? (initial.model
      ? settings.getModelThinkingLevel(initial.model.provider, initial.model.id)
      : undefined)
    ?? settings.getDefaultThinkingLevel()
    ?? null;

  return withModelRuntimeError(
    {
      models: Object.fromEntries(nameMap),
      modelList,
      defaultModel,
      defaultThinkingLevel,
      savedDefaultThinkingLevel: settings.getDefaultThinkingLevel() ?? null,
      thinkingLevels,
      thinkingLevelMaps,
      thinkingLevelPins,
      ...(warnings.length > 0 ? { modelScopeWarnings: warnings } : {}),
      isScoped: scopeAll ? false : scope.scopedModels.length > 0,
    },
    modelError,
  );
}

const EMPTY_MODELS: ModelsData = {
  models: {},
  modelList: [],
  defaultModel: null,
  defaultThinkingLevel: null,
  savedDefaultThinkingLevel: null,
  thinkingLevels: {},
  thinkingLevelMaps: {},
  thinkingLevelPins: {},
  isScoped: false,
};

async function loadGlobalModels(): Promise<ModelsData> {
  const { scope, modelRuntime, providerNames, model, defaultThinkingLevel, savedDefaultModel, savedDefaultThinkingLevel } =
    await loadGlobalModelDefaults();
  const modelList = listModels(scope, providerNames);
  return withModelRuntimeError({
    modelList,
    models: Object.fromEntries(modelList.map(({ provider, id, name }) => [`${provider}:${id}`, name])),
    defaultModel: model ? { provider: model.provider, modelId: model.id } : null,
    defaultThinkingLevel,
    savedDefaultModel,
    savedDefaultThinkingLevel,
    thinkingLevels: Object.fromEntries(scope.visible.map((m) => [`${m.provider}:${m.id}`, getSupportedThinkingLevels(m)])),
    thinkingLevelMaps: Object.fromEntries(scope.visible.flatMap((m) => m.thinkingLevelMap
      ? [[`${m.provider}:${m.id}`, m.thinkingLevelMap]] : [])),
    thinkingLevelPins: scope.thinkingLevelPins,
    ...(scope.warnings.length ? { modelScopeWarnings: scope.warnings } : {}),
    isScoped: scope.scopedModels.length > 0,
  }, modelRuntime.getError());
}

function listModels(scope: Awaited<ReturnType<typeof resolveVisibleModels>>, providerNames: ReadonlyMap<string, string>) {
  return orderSelectorModels(scope).map(({ id, name, provider, input }) => ({
    id, name, provider, input, providerName: providerNames.get(provider) ?? provider,
  }));
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  if (url.searchParams.get("scope") === "global") {
    // Settings explicitly re-reads on open/retry, including changes on disk and
    // load failures that have since been fixed. Cwd caches are unchanged.
    try {
      return Response.json(await retryLockedSettings(loadGlobalModels));
    } catch {
      return Response.json(withSafeModelLoadFailure({ ...EMPTY_MODELS, savedDefaultModel: null }));
    }
  }
  const requestedCwd = resolve(url.searchParams.get("cwd") || process.cwd());
  const scopeAll = url.searchParams.get("scope") === "all";
  // A subagent run isolated in a worktree has that worktree removed when the run
  // finishes, yet its session file still records the worktree as its cwd. Fall back
  // to the main repo it branched from, so opening a finished subagent resolves the
  // same models a non-isolated one would. The roots check below runs on the folder
  // actually answered from, so the fallback reaches no project that was not allowed
  // by name already.
  const cwd = existsSync(requestedCwd)
    ? requestedCwd
    : inferRemovedWorktree(requestedCwd)?.projectRoot ?? requestedCwd;

  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    // Typed: a moved project's session is not a model problem (#1422).
    return Response.json(cwdMissingBody(cwd), { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 });
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  try {
    const cacheKey = scopeAll ? `${cwd}#all` : cwd;
    return Response.json(await loadModelsWithCache(cacheKey, () => loadModels(cwd, scopeAll)));
  } catch {
    return Response.json(withSafeModelLoadFailure(EMPTY_MODELS));
  }
}
