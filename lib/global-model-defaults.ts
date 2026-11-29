import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { setTimeout as wait } from "node:timers/promises";
import { withDeferredProviderModels } from "./deferred-provider-models";
import { errorCode } from "./errors";
import { createGlobalModelServices } from "./model-runtime";
import { resolveVisibleModels, selectInitialModelScope } from "./model-scope";
import { resolveSdkStartupFallback } from "./pi-sdk-internals";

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

export async function loadGlobalModelDefaults() {
  const { modelRuntime, settingsManager, deferred, providerNames } = await createGlobalModelServices();
  const scope = await resolveVisibleModels(withDeferredProviderModels(modelRuntime, deferred), settingsManager.getEnabledModels());
  const provider = settingsManager.getDefaultProvider();
  const modelId = settingsManager.getDefaultModel();
  const savedDefaultModel = provider && modelId ? { provider, modelId } : null;
  const savedDefaultThinkingLevel = settingsManager.getDefaultThinkingLevel() ?? null;
  const initial = selectInitialModelScope(scope, { defaultModel: savedDefaultModel ?? undefined });
  const sdkFallback = await resolveSdkStartupFallback(modelRuntime);
  const model = initial.model ?? sdkFallback.model;
  const thinkingLevel = initial.thinkingLevel
    ?? (model ? settingsManager.getModelThinkingLevel(model.provider, model.id) : undefined)
    ?? savedDefaultThinkingLevel
    ?? sdkFallback.thinkingLevel;
  return {
    modelRuntime, settingsManager, providerNames, scope, model, savedDefaultModel, savedDefaultThinkingLevel,
    defaultThinkingLevel: model ? clampThinkingLevel(model, thinkingLevel) : null,
  };
}
