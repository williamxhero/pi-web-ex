"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { readJsonOrThrow } from "@/lib/fetch-json";
import type { ModelsData } from "@/lib/models-cache";

type Edit = { provider: string; modelId: string } | { thinkingLevel: string };

/** Lives with the application, not the Settings dialog. */
export function useGlobalModelDefaults(open: boolean, onSaved: () => void) {
  const [data, setData] = useState<ModelsData | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [retryEdit, setRetryEdit] = useState<Edit | null>(null);
  const read = useRef<AbortController | null>(null);
  const writing = useRef(false);

  const readDefaults = useCallback(async () => {
    if (read.current) return;
    const controller = new AbortController();
    read.current = controller;
    try {
      const result = await readJsonOrThrow<ModelsData>(await fetch("/api/models?scope=global", {
        signal: controller.signal, cache: "no-store",
      }));
      if (result.modelError) throw new Error(result.modelError);
      if (!controller.signal.aborted) {
        setData(result);
        setLoadError(false);
      }
    } catch {
      if (!controller.signal.aborted) setLoadError(true);
    } finally {
      if (read.current === controller) read.current = null;
    }
  }, []);

  const refresh = useCallback(() => {
    if (!writing.current) void readDefaults();
  }, [readDefaults]);

  useEffect(() => {
    refresh();
    return () => {
      read.current?.abort();
      read.current = null;
    };
  }, [refresh]);
  useEffect(() => { if (open) refresh(); }, [open, refresh]);

  async function save(edit: Edit) {
    if (writing.current || !data || loadError) return;
    writing.current = true;
    // A GET started before the PUT must not replace its confirmed value.
    read.current?.abort();
    read.current = null;
    setRetryEdit(null);
    setSaving(true);
    try {
      const response = await fetch("/api/models/default?scope=global", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(edit),
      });
      const result = await readJsonOrThrow<{ ok?: boolean }>(response);
      if (!result.ok) throw new Error("Save not confirmed");
    } catch {
      setRetryEdit(edit);
      writing.current = false;
      setSaving(false);
      return;
    }
    setData((last) => last && ("thinkingLevel" in edit
      ? { ...last, savedDefaultThinkingLevel: edit.thinkingLevel }
      : { ...last, savedDefaultModel: edit }));
    onSaved();
    // Re-read the effective model and levels before allowing another edit.
    try {
      await readDefaults();
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  return { data, saving, loadError, retryEdit, save, refresh };
}
