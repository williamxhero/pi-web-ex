import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { setTimeout as wait } from "node:timers/promises";
import { errorCode } from "./errors";
import { getGlobalModelRuntime } from "./model-runtime";
import { listSelectorModels, resolveAvailableModelScope, selectInitialModelScope } from "./model-scope";
import type { ModelsData } from "./models-cache";
import { resolveSdkStartupFallback } from "./pi-sdk-internals";
import { SDK_DEFAULT_THINKING_LEVEL } from "./thinking-levels";

export const GLOBAL_MODEL_CONFIGURATION_ERROR = "Could not load the global model configuration";

/** The SDK waits synchronously for its file lock. Yield before retrying so
 * another settings action in the same process can release it. */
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

export function readGlobalModelSettings() {
  const agentDir = getAgentDir();
  const settings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  const error = settings.drainErrors().find(({ scope }) => scope === "global")?.error;
  if (errorCode(error) === "ELOCKED") throw error;
  if (error) throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  return settings;
}

/** Load the installation list before any settings write is queued. */
export async function loadGlobalModelCatalog() {
  try {
    const runtime = await getGlobalModelRuntime(readGlobalModelSettings());
    const available = await runtime.getAvailable();
    if (runtime.getError()) throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
    const providerNames = new Map(runtime.getProviders().map(({ id, name }) => [id, name.trim() || id]));
    // This SDK helper supplies the optional unscoped startup fallback. If a
    // future SDK moves it, the model list and model saves still work.
    const fallback = await resolveSdkStartupFallback(runtime).catch(() => undefined);
    return { available, providerNames, fallback };
  } catch (error) {
    if (errorCode(error) === "ELOCKED") throw error;
    throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  }
}

export async function loadGlobalModelDefaults() {
  const catalog = await loadGlobalModelCatalog();
  return projectGlobalModelDefaults(catalog, readGlobalModelSettings());
}

/** Apply the newest settings to the catalog without running extension code. */
export async function projectGlobalModelDefaults(
  { available, providerNames, fallback }: Awaited<ReturnType<typeof loadGlobalModelCatalog>>,
  settings: SettingsManager,
) {
  const scope = await resolveAvailableModelScope(available, settings.getEnabledModels());
  const provider = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  const savedDefaultModel = provider && modelId ? { provider, modelId } : null;
  const savedDefaultThinkingLevel = settings.getDefaultThinkingLevel() ?? null;
  const initial = selectInitialModelScope(scope, { defaultModel: savedDefaultModel ?? undefined });
  const model = initial.model ?? fallback?.model;
  const level = initial.thinkingLevel
    ?? (model ? settings.getModelThinkingLevel(model.provider, model.id) : undefined)
    ?? savedDefaultThinkingLevel
    ?? fallback?.thinkingLevel
    ?? SDK_DEFAULT_THINKING_LEVEL;
  const modelList = listSelectorModels(scope, providerNames);
  const candidates: ModelsData = {
    modelList,
    models: Object.fromEntries(modelList.map(({ provider, id, name }) => [`${provider}:${id}`, name])),
    defaultModel: model ? { provider: model.provider, modelId: model.id } : null,
    defaultThinkingLevel: model ? clampThinkingLevel(model, level) : null,
    savedDefaultModel,
    savedDefaultThinkingLevel,
    thinkingLevels: Object.fromEntries(scope.visible.map((m) => [`${m.provider}:${m.id}`, getSupportedThinkingLevels(m)])),
    thinkingLevelMaps: Object.fromEntries(scope.visible.flatMap((m) => m.thinkingLevelMap
      ? [[`${m.provider}:${m.id}`, m.thinkingLevelMap]] : [])),
    thinkingLevelPins: scope.thinkingLevelPins,
    ...(scope.warnings.length ? { modelScopeWarnings: scope.warnings } : {}),
    isScoped: scope.scopedModels.length > 0,
  };
  return { candidates, startupThinkingLevels: model ? getSupportedThinkingLevels(model) : [] };
}
