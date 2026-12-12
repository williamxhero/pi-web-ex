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
import { resolveAvailableModelScope } from "@/lib/model-scope";
import { withDeferredProviderModels } from "@/lib/deferred-provider-models";
import { invalidateModelsCache } from "@/lib/models-cache";
import { projectTrustReloadOptions, getProjectTrustStatus } from "@/lib/project-trust";
import { llamaCppExtension } from "@/lib/pi-sdk-internals";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { errorCode, errorMessage } from "@/lib/errors";
import { GLOBAL_MODEL_CONFIGURATION_ERROR, loadGlobalModelCatalog, projectGlobalModelDefaults, readGlobalModelSettings, retryLockedSettings } from "@/lib/global-model-defaults";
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
    return saveGlobalDefault(edit);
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

  try {
    const agentDir = getAgentDir();
    // Only a model save needs the live model list: a thinkingLevel-only save is
    // decided by the folder's own settings and must not run extensions.
    const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
    const services = edit.model
      ? await createAgentSessionServices({
        cwd,
        agentDir,
        resourceLoaderOptions: { extensionFactories: [llamaCppExtension] },
        ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
      })
      : null;
    const available = services ? await withDeferredProviderModels(services.modelRuntime).getAvailable() : [];
    return await saveDefault(async () => {
      const settingsManager = SettingsManager.create(cwd, agentDir, {
        projectTrusted: services
          ? services.settingsManager.isProjectTrusted()
          : getProjectTrustStatus(cwd, agentDir).trusted,
      });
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
        const scope = await resolveAvailableModelScope(available, settingsManager.getEnabledModels());
        const { provider, modelId } = edit.model;
        if (!scope.visible.some((model) => model.provider === provider && model.id === modelId)) {
          return Response.json({ error: `Model not available: ${provider}/${modelId}` }, { status: 404 });
        }
      }
      await writeDefaultPreferences(settingsManager, edit);
      return saved(edit);
    });
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 500 });
  }
}

const GLOBAL_DEFAULTS_QUEUE = Symbol.for("pi-web:global-model-defaults");

function saveDefault(operation: () => Promise<Response>) {
  // Queue fresh-settings validation and writes, never extension loading.
  return serializeByKey(GLOBAL_DEFAULTS_QUEUE, getAgentDir(), async () => {
    try {
      return await retryLockedSettings(operation);
    } catch (error) {
      return Response.json({ error: errorMessage(error) }, { status: 500 });
    }
  });
}

async function saveGlobalDefault(edit: DefaultPreferencesEdit) {
  try {
    const catalog = await retryLockedSettings(loadGlobalModelCatalog);
    return await saveDefault(async () => {
      const settingsManager = readGlobalModelSettings();
      const { candidates, startupThinkingLevels } = await projectGlobalModelDefaults(catalog, settingsManager);
      if (edit.model) {
        const { provider, modelId } = edit.model;
        if (!candidates.modelList.some((model) => model.provider === provider && model.id === modelId)) {
          return Response.json({ error: `Model not available: ${provider}/${modelId}` }, { status: 404 });
        }
      }
      if (edit.thinkingLevel && !startupThinkingLevels.includes(edit.thinkingLevel)) {
        return Response.json({ error: "Thinking level is not available for the global startup model" }, { status: 400 });
      }
      try {
        await writeDefaultPreferences(settingsManager, edit);
      } catch (error) {
        if (errorCode(error) === "ELOCKED") throw error;
        throw new Error(GLOBAL_MODEL_CONFIGURATION_ERROR);
      }
      return saved(edit);
    });
  } catch {
    return Response.json({ error: GLOBAL_MODEL_CONFIGURATION_ERROR }, { status: 500 });
  }
}

function saved(edit: DefaultPreferencesEdit) {
  invalidateModelsCache();
  return Response.json({
    ok: true,
    ...(edit.model ? { defaultModel: edit.model } : {}),
    ...(edit.thinkingLevel ? { defaultThinkingLevel: edit.thinkingLevel } : {}),
  });
}
