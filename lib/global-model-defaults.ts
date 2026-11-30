import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { setTimeout as wait } from "node:timers/promises";
import { errorCode } from "./errors";
import { getGlobalModelRuntime } from "./model-runtime";
import { listSelectorModels, resolveVisibleModels, selectInitialModelScope } from "./model-scope";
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

/** Read and validate against the same installation list, never a chat's catalog. */
export async function loadGlobalModelDefaults() {
  try {
    const agentDir = getAgentDir();
    const settings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
    const loadError = settings.drainErrors().find(({ scope }) => scope === "global");
    if (loadError) throw loadError.error;
    const runtime = await getGlobalModelRuntime(settings);
    if (runtime.getError()) throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);

    const scope = await resolveVisibleModels(runtime, settings.getEnabledModels());
    const provider = settings.getDefaultProvider();
    const modelId = settings.getDefaultModel();
    const savedDefaultModel = provider && modelId ? { provider, modelId } : null;
    const savedDefaultThinkingLevel = settings.getDefaultThinkingLevel() ?? null;
    const initial = selectInitialModelScope(scope, { defaultModel: savedDefaultModel ?? undefined });
    const fallback = initial.model ? undefined : await resolveSdkStartupFallback(runtime);
    const model = initial.model ?? fallback?.model;
    const level = initial.thinkingLevel
      ?? (model ? settings.getModelThinkingLevel(model.provider, model.id) : undefined)
      ?? savedDefaultThinkingLevel
      ?? fallback?.thinkingLevel
      ?? SDK_DEFAULT_THINKING_LEVEL;
    const providerNames = new Map(runtime.getProviders().map(({ id, name }) => [id, name.trim() || id]));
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
  } catch (error) {
    if (errorCode(error) === "ELOCKED") throw error;
    throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  }
}
