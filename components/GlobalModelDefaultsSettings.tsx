"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { readJsonOrThrow } from "@/lib/fetch-json";
import type { ModelsData } from "@/lib/models-cache";
import { isThinkingLevel, THINKING_LEVELS } from "@/lib/thinking-levels";
import { ConfigButton } from "./SettingsUi";

type Edit = { provider: string; modelId: string } | { thinkingLevel: string };
type ModelOption = ModelsData["modelList"][number];
const modelsUrl = "/api/models?scope=global";
const saveUrl = "/api/models/default?scope=global";
const optionKey = (provider: string, id: string) => JSON.stringify([provider, id]);
// A user may close Settings while its PUT is in flight. A reopened form must
// wait for that write (success or failure) before taking its snapshot.
let pendingWrite: Promise<void> | undefined;

async function readDefaults(signal?: AbortSignal) {
  await pendingWrite?.catch(() => {});
  signal?.throwIfAborted();
  const result = await readJsonOrThrow<ModelsData>(await fetch(modelsUrl, { signal, cache: "no-store" }));
  if (result.modelError) throw new Error(result.modelError);
  return result;
}

export function GlobalModelDefaultsSettings({ visible, onSaved }: { visible: boolean; onSaved: () => void }) {
  const { t } = useI18n();
  const headingId = useId();
  const modelNoteId = useId();
  const thinkingNoteId = useId();
  const [data, setData] = useState<ModelsData | null>(null);
  const [state, setState] = useState<"loading" | "saving" | "load-error" | "idle">("loading");
  const [retryEdit, setRetryEdit] = useState<Edit | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const saving = useRef(false);
  const [wasVisible, setWasVisible] = useState(visible);
  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (visible && state !== "saving") {
      setState("loading");
      setRetryEdit(null);
    }
  }

  useEffect(() => {
    if (!visible || saving.current) return;
    const controller = new AbortController();
    // The form is inert until this particular read confirms the installation's settings.
    void readDefaults(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setData(result);
      setState("idle");
    }, () => {
      if (!controller.signal.aborted) setState("load-error");
    });
    return () => controller.abort();
  }, [readAttempt, visible]);

  async function save(edit: Edit) {
    if (saving.current || pendingWrite || state !== "idle") return;
    saving.current = true;
    setRetryEdit(null);
    setState("saving");
    const write = fetch(saveUrl, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(edit),
    }).then(readJsonOrThrow<{ ok?: boolean }>).then((result) => {
      if (!result.ok) throw new Error("Save not confirmed");
    });
    pendingWrite = write;
    try {
      await write;
    } catch {
      setRetryEdit(edit);
      setState("idle");
      saving.current = false;
      return;
    } finally {
      if (pendingWrite === write) pendingWrite = undefined;
    }
    onSaved();
    // If verification below fails, keep the field that PUT confirmed, but do
    // not use previous candidates to validate a subsequent edit.
    setData((last) => last && ("thinkingLevel" in edit
      ? { ...last, savedDefaultThinkingLevel: edit.thinkingLevel }
      : { ...last, savedDefaultModel: edit }));
    try {
      setData(await readDefaults());
      setState("idle");
    } catch {
      setState("load-error");
    } finally {
      saving.current = false;
    }
  }

  const groups = new Map<string, ModelOption[]>();
  for (const model of data?.modelList ?? []) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  const providerNameCounts = new Map<string, number>();
  for (const [first] of groups.values()) {
    providerNameCounts.set(first.providerName, (providerNameCounts.get(first.providerName) ?? 0) + 1);
  }
  const providerLabel = ({ provider, providerName }: ModelOption) =>
    (providerNameCounts.get(providerName) ?? 0) > 1 ? `${providerName} (${provider})` : providerName;
  const savedModel = data?.savedDefaultModel;
  const savedModelKey = savedModel ? optionKey(savedModel.provider, savedModel.modelId) : "";
  const savedModelAvailable = savedModel && data.modelList.some((m) => m.provider === savedModel.provider && m.id === savedModel.modelId);
  const defaultModel = data?.defaultModel;
  const effectiveModel = data?.modelList.find((m) => m.provider === defaultModel?.provider && m.id === defaultModel.modelId);
  const defaultKey = defaultModel ? `${defaultModel.provider}:${defaultModel.modelId}` : "";
  const levels = THINKING_LEVELS.filter((level) => data?.thinkingLevels[defaultKey]?.includes(level));
  const savedLevel = data?.savedDefaultThinkingLevel;
  const savedLevelSupported = isThinkingLevel(savedLevel) && levels.includes(savedLevel);
  const effectiveLevel = data?.defaultThinkingLevel;
  const thinkingLabel = (level: string) => {
    const mapped = data?.thinkingLevelMaps[defaultKey]?.[level];
    return mapped && mapped !== level ? `${mapped} (${level})` : level;
  };
  const busy = state === "saving" || state === "loading";
  // A hidden General section stays mounted. On return, force a fresh read
  // before enabling controls, without starting another read during a save.
  const disabled = state !== "idle";

  return (
    <section className="settings-general-section" aria-labelledby={headingId} aria-busy={busy}>
      <h3 id={headingId} className="settings-general-heading">{t("settings.globalDefaults")}</h3>
      <p className="settings-general-description">{t("settings.globalDefaultsDescription")}</p>
      <label className="settings-global-default-field">
        {t("settings.globalDefaultModel")}
        <select aria-describedby={modelNoteId} disabled={disabled || groups.size === 0} value={savedModelKey} onChange={(event) => {
          const model = data?.modelList.find((m) => optionKey(m.provider, m.id) === event.target.value);
          if (model) void save({ provider: model.provider, modelId: model.id });
        }}>
          {!savedModel && <option disabled value="">{t("settings.globalDefaultUnset")}</option>}
          {savedModel && !savedModelAvailable && (
            <option disabled value={savedModelKey}>{t("settings.globalDefaultUnavailable", { value: `${savedModel.provider}/${savedModel.modelId}` })}</option>
          )}
          {Array.from(groups, ([provider, models]) => (
            <optgroup key={provider} label={providerLabel(models[0])}>
              {models.map((m) => <option key={m.id} value={optionKey(provider, m.id)}>{m.name}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
      <p id={modelNoteId} className="settings-general-description">
        {state !== "load-error" && data && (groups.size === 0
          ? t("settings.globalDefaultNoModels")
          : effectiveModel && optionKey(effectiveModel.provider, effectiveModel.id) !== savedModelKey
            ? t("settings.globalDefaultFallback", { model: `${effectiveModel.name} · ${providerLabel(effectiveModel)}` })
            : null)}
      </p>
      <label className="settings-global-default-field">
        {t("settings.globalDefaultThinking")}
        <select aria-describedby={thinkingNoteId} disabled={disabled || levels.length === 0} value={savedLevel ?? ""} onChange={(event) => {
          if (isThinkingLevel(event.target.value)) void save({ thinkingLevel: event.target.value });
        }}>
          {!savedLevel && <option disabled value="">{t("settings.globalDefaultUnset")}</option>}
          {savedLevel && !savedLevelSupported && <option disabled value={savedLevel}>{t("settings.globalDefaultUnavailable", { value: savedLevel })}</option>}
          {levels.map((level) => <option key={level} value={level}>{thinkingLabel(level)}</option>)}
        </select>
      </label>
      <p id={thinkingNoteId} className="settings-general-description">
        {state !== "load-error" && effectiveLevel && effectiveLevel !== savedLevel
          ? t("settings.globalDefaultEffectiveThinking", { value: thinkingLabel(effectiveLevel) }) : null}
      </p>
      {busy && <p role="status" className="settings-general-description">{t(state === "saving" ? "settings.globalDefaultSaving" : "settings.globalDefaultLoading")}</p>}
      {state === "load-error" && <>
        <p role="alert" className="settings-general-error">{t("settings.globalDefaultLoadError")}</p>
        <ConfigButton onClick={() => { setState("loading"); setRetryEdit(null); setReadAttempt((n) => n + 1); }}>{t("settings.globalDefaultReload")}</ConfigButton>
      </>}
      {state === "idle" && retryEdit && <>
        <p role="alert" className="settings-general-error">{t("settings.globalDefaultSaveError")}</p>
        <ConfigButton onClick={() => void save(retryEdit)}>{t("settings.globalDefaultRetry")}</ConfigButton>
      </>}
    </section>
  );
}
