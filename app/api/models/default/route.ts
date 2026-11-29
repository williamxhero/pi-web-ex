import { stat } from "fs/promises";
import { resolve } from "path";
import { createAgentSessionServices, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
  projectSettingsPath,
  shadowingProjectKeys,
  writeDefaultPreferences,
  type DefaultPreferencesEdit,
} from "@/lib/default-preferences";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { resolveVisibleModels } from "@/lib/model-scope";
import { withDeferredProviderModels } from "@/lib/deferred-provider-models";
import { trackGlobalProviderRegistrations } from "@/lib/global-provider-registrations";
import { invalidateModelsCache } from "@/lib/models-cache";
import { projectTrustReloadOptions } from "@/lib/project-trust";
import { llamaCppExtension } from "@/lib/pi-sdk-internals";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { errorCode, errorMessage } from "@/lib/errors";
import { GLOBAL_MODEL_CONFIGURATION_ERROR, loadGlobalModelDefaults, retryLockedSettings } from "@/lib/global-model-defaults";
import { serializeByKey } from "@/lib/key-serializer";

export const dynamic = "force-dynamic";

interface DefaultPreferencesRequest {
  cwd?: unknown;
  provider?: unknown;
  modelId?: unknown;
  thinkingLevel?: unknown;
}

function parseEdit(body: DefaultPreferencesRequest): DefaultPreferencesEdit | null {
  const edit: DefaultPreferencesEdit = {};
  if (body.provider !== undefined || body.modelId !== undefined) {
    if (typeof body.provider !== "string" || !body.provider) return null;
    if (typeof body.modelId !== "string" || !body.modelId) return null;
    edit.model = { provider: body.provider, modelId: body.modelId };
  }
  if (body.thinkingLevel !== undefined) {
    if (!isThinkingLevel(body.thinkingLevel)) return null;
    edit.thinkingLevel = body.thinkingLevel;
  }
  return edit.model || edit.thinkingLevel ? edit : null;
}

/**
 * Save the model and/or reasoning level new sessions start with.
 *
 * Picking a model for one chat is session-scoped, as in the TUI; this is the
 * explicit "save as default" behind the selectors' star. The cwd decides which
 * project settings could shadow the global value and which models are in scope,
 * so it goes through the same allow-list as `/api/models`.
 */
export async function PUT(req: Request) {
  let body: DefaultPreferencesRequest;
  try {
    body = await req.json() as DefaultPreferencesRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const edit = body && typeof body === "object" ? parseEdit(body) : null;
  if (!edit) {
    return Response.json({ error: "Expected provider and modelId, or a valid thinkingLevel" }, { status: 400 });
  }

  if (new URL(req.url).searchParams.get("scope") === "global") {
    if (edit.model && edit.thinkingLevel) {
      return Response.json({ error: "Save one global default at a time" }, { status: 400 });
    }
    return saveDefault(() => saveGlobalDefault(edit));
  }

  const cwd = resolve(typeof body.cwd === "string" && body.cwd ? body.cwd : process.cwd());
  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return Response.json({ error: `Directory does not exist: ${cwd}` }, { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 });
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  return saveDefault(async () => {
    const agentDir = getAgentDir();
    const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
    const registrations = trackGlobalProviderRegistrations();
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [llamaCppExtension], extensionsOverride: registrations.capture },
      ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
    });
    registrations.remember(services);
    const { settingsManager } = services;

    const shadowed = shadowingProjectKeys(settingsManager, edit);
    if (shadowed.length > 0) {
      const settingsPath = projectSettingsPath(cwd);
      return Response.json({
        error: `${settingsPath} sets ${shadowed.join(", ")} for this project, so a global default would not apply here.`,
        reason: "project-scope",
        settingsPath,
        keys: shadowed,
      }, { status: 409 });
    }

    if (edit.model) {
      // Only a model the selector can offer is a default that actually takes
      // effect: startup falls back to the first scoped model otherwise.
      const scope = await resolveVisibleModels(withDeferredProviderModels(services.modelRuntime), settingsManager.getEnabledModels());
      const { provider, modelId } = edit.model;
      if (!scope.visible.some((model) => model.provider === provider && model.id === modelId)) {
        return Response.json({ error: `Model not available: ${provider}/${modelId}` }, { status: 404 });
      }
    }

    await writeDefaultPreferences(settingsManager, edit);
    return saved(edit);
  });
}

const GLOBAL_DEFAULTS_QUEUE = Symbol.for("pi-web:global-model-defaults");

function saveDefault(operation: () => Promise<Response>) {
  // Both entry points write the same SDK settings. Order the entire operation,
  // not just flush(): validation must see the preceding star/model save.
  return serializeByKey(GLOBAL_DEFAULTS_QUEUE, getAgentDir(), async () => {
    try {
      return await retryLockedSettings(operation);
    } catch (error) {
      return Response.json({ error: errorMessage(error) }, { status: 500 });
    }
  });
}

async function saveGlobalDefault(edit: DefaultPreferencesEdit) {
  const { candidates, startupThinkingLevels } = await loadGlobalModelDefaults();
  if (edit.model) {
    const { provider, modelId } = edit.model;
    if (!candidates.modelList.some(({ provider: candidateProvider, id }) => candidateProvider === provider && id === modelId)) {
      return Response.json({ error: `Model not available: ${provider}/${modelId}` }, { status: 404 });
    }
  }
  if (edit.thinkingLevel && !startupThinkingLevels.includes(edit.thinkingLevel)) {
    return Response.json({ error: "Thinking level is not available for the global startup model" }, { status: 400 });
  }
  const agentDir = getAgentDir();
  try {
    const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
    await writeDefaultPreferences(settingsManager, edit);
  } catch (error) {
    if (errorCode(error) === "ELOCKED") throw error;
    throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
  }
  return saved(edit);
}

function saved(edit: DefaultPreferencesEdit) {
  invalidateModelsCache();
  return Response.json({
    ok: true,
    ...(edit.model ? { defaultModel: edit.model } : {}),
    ...(edit.thinkingLevel ? { defaultThinkingLevel: edit.thinkingLevel } : {}),
  });
}
