import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { createJiti } from "jiti";

// Installation extensions may call pi.exec while loading. The SDK's exec
// helper doesn't set windowsHide; keep subprocesses non-interactive here too,
// without changing child-process behavior in the Web/session host.
if (process.platform === "win32") {
  const cp = process.getBuiltinModule("node:child_process");
  for (const launch of [spawn, spawnSync]) {
    cp[launch.name] = (file, args, options) => {
      if (!Array.isArray(args)) { options = args; args = []; }
      return launch(file, args, { ...options, windowsHide: true });
    };
  }
  syncBuiltinESMExports();
}

async function loadCandidates(availabilityProvider) {
  // Node won't strip types under node_modules in the installed npm release.
  const jiti = createJiti(import.meta.url);
  const [{ createAgentSessionServices, getAgentDir, SettingsManager },
    { clampThinkingLevel, getSupportedThinkingLevels },
    { orderSelectorModels, resolveVisibleModels, selectInitialModelScope },
    { createLlamaCppExtension, resolveSdkStartupFallback }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("@earendil-works/pi-ai"),
    jiti.import("../lib/model-scope.ts"),
    jiti.import("../lib/pi-sdk-internals.ts"),
  ]);
  const sdkDir = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
  const agentDir = getAgentDir();
  try {
    process.chdir(agentDir);
  } catch (error) {
    // A fresh installation need not have an agent directory until its first
    // write. Still give the SDK the installation cwd and no project settings.
    if (error.code !== "ENOENT") throw error;
  }
  const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
  const settingsFailure = () => {
    const error = settingsManager.drainErrors().find(({ scope }) => scope === "global")?.error;
    return error ? { failure: error.code === "ELOCKED" ? "locked" : "load" } : undefined;
  };
  const initialFailure = settingsFailure();
  if (initialFailure) return initialFailure;
  const { modelRuntime, resourceLoader, diagnostics } = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    settingsManager,
    resourceLoaderOptions: { extensionFactories: [createLlamaCppExtension(sdkDir)] },
  });
  // DefaultResourceLoader reloads settings as part of loading resources.
  const reloadFailure = settingsFailure();
  if (reloadFailure) return reloadFailure;
  if (resourceLoader.getExtensions().errors.length || diagnostics.some(({ type }) => type === "error")) {
    return { failure: "load" };
  }
  if (modelRuntime.getError()) return { failure: "config" };

  // Startup uses this unscoped set only as evidence against a deferred replay.
  const availableModelIds = availabilityProvider
    ? (await modelRuntime.getAvailable(availabilityProvider)).map(({ id }) => id)
    : undefined;
  const scope = await resolveVisibleModels(modelRuntime, settingsManager.getEnabledModels());
  const provider = settingsManager.getDefaultProvider();
  const modelId = settingsManager.getDefaultModel();
  const savedDefaultModel = provider && modelId ? { provider, modelId } : null;
  const savedDefaultThinkingLevel = settingsManager.getDefaultThinkingLevel() ?? null;
  const initial = selectInitialModelScope(scope, { defaultModel: savedDefaultModel ?? undefined });
  const sdkFallback = initial.model ? undefined : await resolveSdkStartupFallback(modelRuntime, sdkDir);
  const model = initial.model ?? sdkFallback?.model;
  const thinkingLevel = initial.thinkingLevel
    ?? (model ? settingsManager.getModelThinkingLevel(model.provider, model.id) : undefined)
    ?? savedDefaultThinkingLevel
    ?? sdkFallback?.thinkingLevel;
  const providerNames = new Map(modelRuntime.getProviders().map(({ id, name }) => [id, name.trim() || id]));
  const modelList = orderSelectorModels(scope).map(({ id, name, provider, input }) => ({
    id, name, provider, input, providerName: providerNames.get(provider) ?? provider,
  }));
  // Project/runtime objects, auth, error strings and registration definitions
  // never leave the process. Only send selector fields and an effective-model
  // validation list (the fallback model needn't appear in the menu).
  return {
    candidates: {
      modelList,
      models: Object.fromEntries(modelList.map(({ provider, id, name }) => [`${provider}:${id}`, name])),
      defaultModel: model ? { provider: model.provider, modelId: model.id } : null,
      defaultThinkingLevel: model ? clampThinkingLevel(model, thinkingLevel) : null,
      savedDefaultModel,
      savedDefaultThinkingLevel,
      thinkingLevels: Object.fromEntries(scope.visible.map((m) => [`${m.provider}:${m.id}`, getSupportedThinkingLevels(m)])),
      thinkingLevelMaps: Object.fromEntries(scope.visible.flatMap((m) => m.thinkingLevelMap
        ? [[`${m.provider}:${m.id}`, m.thinkingLevelMap]] : [])),
      thinkingLevelPins: scope.thinkingLevelPins,
      ...(scope.warnings.length ? { modelScopeWarnings: scope.warnings } : {}),
      isScoped: scope.scopedModels.length > 0,
    },
    startupThinkingLevels: model ? getSupportedThinkingLevels(model) : [],
    ...(availableModelIds ? { availableModelIds } : {}),
  };
}

if (process.send) {
  // No inherited stdout/stderr protocol. Explicit exit also clears timers
  // or listeners left behind by an installation extension.
  process.once("disconnect", () => process.exit(1));
  const result = await loadCandidates(process.argv[2]).catch(() => ({ failure: "load" }));
  process.send({ type: "global-model-candidates", result }, (error) => process.exit(error ? 1 : 0));
}
