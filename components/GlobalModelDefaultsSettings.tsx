"use client";

import { useId } from "react";
import type { useGlobalModelDefaults } from "@/hooks/useGlobalModelDefaults";
import { useI18n } from "@/hooks/useI18n";
import type { ModelsData } from "@/lib/models-cache";
import { isThinkingLevel, THINKING_LEVELS } from "@/lib/thinking-levels";
import { ConfigButton } from "./SettingsUi";

type ModelOption = ModelsData["modelList"][number];
const optionKey = (provider: string, id: string) => JSON.stringify([provider, id]);

export function GlobalModelDefaultsSettings({ data, saving, loadError, retryEdit, save, refresh }: ReturnType<typeof useGlobalModelDefaults>) {
  const { t } = useI18n();
  const headingId = useId();
  const modelNoteId = useId();
  const thinkingNoteId = useId();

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
  const busy = saving || (!data && !loadError);
  const disabled = saving || !data || loadError;

  return (
    <section className="settings-general-section" aria-labelledby={headingId} aria-busy={busy}>
      <h3 id={headingId} className="settings-general-heading">{t("settings.globalDefaults")}</h3>
      <div className="settings-global-default-row">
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
      </div>
      <p id={modelNoteId} className="settings-general-description">
        {!loadError && data && (groups.size === 0
          ? t("settings.globalDefaultNoModels")
          : effectiveModel && optionKey(effectiveModel.provider, effectiveModel.id) !== savedModelKey
            ? t("settings.globalDefaultFallback", { model: `${effectiveModel.name} · ${providerLabel(effectiveModel)}` })
            : null)}
      </p>
      <p id={thinkingNoteId} className="settings-general-description">
        {!loadError && effectiveLevel && effectiveLevel !== savedLevel
          ? t("settings.globalDefaultEffectiveThinking", { value: thinkingLabel(effectiveLevel) }) : null}
      </p>
      {busy && <p role="status" className="settings-general-description">{t(saving ? "settings.globalDefaultSaving" : "settings.globalDefaultLoading")}</p>}
      {loadError && <>
        <p role="alert" className="settings-general-error">{t("settings.globalDefaultLoadError")}</p>
        <ConfigButton onClick={() => void refresh()}>{t("settings.globalDefaultReload")}</ConfigButton>
      </>}
      {!busy && !loadError && retryEdit && <>
        <p role="alert" className="settings-general-error">{t("settings.globalDefaultSaveError")}</p>
        <ConfigButton onClick={() => void save(retryEdit)}>{t("settings.globalDefaultRetry")}</ConfigButton>
      </>}
    </section>
  );
}
