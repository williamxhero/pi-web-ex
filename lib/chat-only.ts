export interface ContextFileContent {
  path: string;
  content: string;
}

export type SessionToolPolicy = { toolNames?: string[]; chatOnly?: boolean };

type ExtraSessionResources = { loadExtensions: boolean; loadSkills: boolean; codemode?: boolean; mcp?: boolean };

export function loadsExtraSessionResources(resources?: ExtraSessionResources | null): boolean {
  return Boolean(resources?.loadExtensions || resources?.loadSkills || resources?.codemode || resources?.mcp);
}

export function isChatOnlyToolPolicy(toolNames?: readonly string[], resources?: ExtraSessionResources | null): boolean {
  return toolNames?.length === 0 && !loadsExtraSessionResources(resources);
}

export const CHAT_ONLY_RESOURCE_LOADER_OPTIONS = {
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: false,
  // Truthy placeholders prevent the loader from discovering configured prompt
  // files. The overrides ensure neither placeholder participates in the prompt.
  systemPrompt: " ",
  appendSystemPrompt: [" "],
  systemPromptOverride: () => undefined,
  appendSystemPromptOverride: () => [],
};

/** Preserve Pi's discovery order and include only the context-file contents. */
export function contextFilesSystemPrompt(files: readonly ContextFileContent[]): string {
  return files.map((file) => file.content).join("\n\n");
}
