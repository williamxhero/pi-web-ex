import { ModelRuntime, type AgentSessionServices, type LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { join } from "node:path";
import { realPathOrResolved, samePath } from "./paths";
import { LLAMA_CPP_PROVIDER_ID } from "./provider-listing";

type Registration = { provider: string; path: string; apply: (runtime: ModelRuntime) => void };
type Origin = { path: string; version: string };
type Remembered = { origin: Origin; apply: Registration["apply"] };

// Separate from the chat picker catalog: that catalog intentionally learns all
// sessions, including project-only providers and their already-resolved auth.
declare global {
  var __piWebGlobalProviderRegistrations: Map<string, Map<string, Remembered[]>> | undefined;
}

export function extensionOrigin(path: string): Origin | undefined {
  const real = realPathOrResolved(path);
  const stat = statSync(real, { throwIfNoEntry: false });
  if (stat?.isFile()) return { path: real, version: `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` };
}

function catalog(agentDir: string): Map<string, Remembered[]> {
  const all = globalThis.__piWebGlobalProviderRegistrations ??= new Map();
  const key = realPathOrResolved(agentDir);
  let registrations = all.get(key);
  if (!registrations) all.set(key, registrations = new Map());
  return registrations;
}

/** Capture SDK factory registrations before createAgentSessionServices consumes the queues. */
export function trackGlobalProviderRegistrations() {
  let registrations: Registration[] = [];
  return {
    capture(result: LoadExtensionsResult): LoadExtensionsResult {
      const { pendingProviderRegistrations, pendingNativeProviderRegistrations, pendingVirtualModelRegistrations } = result.runtime;
      registrations = [
        ...pendingProviderRegistrations.map(({ name, config, extensionPath }) => ({
          provider: name, path: extensionPath, apply: (runtime: ModelRuntime) => runtime.registerProvider(name, config),
        })),
        ...pendingNativeProviderRegistrations.map(({ provider, extensionPath }) => ({
          provider: provider.id, path: extensionPath, apply: (runtime: ModelRuntime) => runtime.registerNativeProvider(provider),
        })),
        ...pendingVirtualModelRegistrations.map(({ definition, extensionPath }) => ({
          provider: definition.provider, path: extensionPath, apply: (runtime: ModelRuntime) => runtime.registerVirtualModel(definition),
        })),
      ];
      return result;
    },
    remember({ agentDir, resourceLoader, modelRuntime, diagnostics }: AgentSessionServices) {
      if (registrations.length === 0 || diagnostics.some(({ type }) => type === "error")) return;
      const origins = new Map(resourceLoader.getExtensions().extensions
        .filter((extension) => extension.sourceInfo.scope === "user")
        .map((extension) => [extension.path, extensionOrigin(extension.resolvedPath)]));
      const byProvider = new Map<string, Registration[]>();
      for (const registration of registrations) {
        if (registration.provider === LLAMA_CPP_PROVIDER_ID) continue;
        const group = byProvider.get(registration.provider) ?? [];
        group.push(registration);
        byProvider.set(registration.provider, group);
      }
      for (const [provider, group] of byProvider) {
        // The SDK merges same-provider calls. Do not capture a mixed result,
        // or replace trusted evidence with a project-only registration.
        if (!modelRuntime.getProvider(provider)) continue;
        const trusted = group.flatMap(({ path, apply }) => {
          const origin = origins.get(path);
          return origin ? [{ origin, apply }] : [];
        });
        if (trusted.length === group.length) catalog(agentDir).set(provider, trusted);
      }
    },
  };
}

/** Replay definitions, not cached models or credentials, in a disposable offline runtime. */
export async function resolveDeferredGlobalModels(agentDir: string, enabled: readonly Origin[], live: ModelRuntime, onlyProvider?: string) {
  const registrations: Remembered[] = [];
  const registered = new Set(live.getRegisteredProviderIds());
  const probing = new Set<string>();
  for (const [provider, group] of catalog(agentDir)) {
    if (onlyProvider && provider !== onlyProvider) continue;
    if (live.getProvider(provider) || registered.has(provider)) continue;
    if (!group.every(({ origin }) => enabled.some((current) =>
      current.version === origin.version && samePath(current.path, origin.path)))) continue;
    probing.add(provider);
    registrations.push(...group);
  }
  if (registrations.length === 0) return { models: [], providers: [] };

  const probe = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
  for (const registration of registrations) registration.apply(probe);
  await probe.refresh({ allowNetwork: false });
  const models = (await probe.getAvailable()).filter((model) => probing.has(model.provider));
  if (probe.getError()) throw new Error("Could not resolve deferred global models");
  return { models, providers: probe.getProviders().filter(({ id }) => probing.has(id)) };
}

/** Prefer origin-checked evidence over the last project observation for a global default. */
export async function deferredGlobalDefaultModels(services: AgentSessionServices, provider: string) {
  if (!catalog(services.agentDir).has(provider)) return undefined;
  const enabled = services.resourceLoader.getExtensions().extensions.flatMap((extension) => {
    const origin = extension.sourceInfo.scope === "user" && extensionOrigin(extension.resolvedPath);
    return origin ? [origin] : [];
  });
  return (await resolveDeferredGlobalModels(services.agentDir, enabled, services.modelRuntime, provider)).models;
}
