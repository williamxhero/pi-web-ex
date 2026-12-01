import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";

function readHidden(file: string): Set<string> {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
      throw new Error("Invalid skill suggestion preferences");
    }
    return new Set(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

function identity(file: string): string {
  return realpathSync.native(file);
}

export function skillSuggestionVisibility(): (filePath: string) => boolean {
  const hidden = readHidden(join(getAgentDir(), "pi-web-hidden-skill-suggestions.json"));
  return (filePath) => {
    try { return !hidden.has(identity(filePath)); }
    catch { return true; }
  };
}

export function saveSkillSuggestionVisibility(filePath: string, visible: boolean): void {
  const dir = getAgentDir();
  const file = join(dir, "pi-web-hidden-skill-suggestions.json");
  const key = identity(filePath);
  // No await between read and atomic replacement: concurrent requests in the
  // service cannot overwrite each other's updates with a stale snapshot.
  const hidden = readHidden(file);
  if (visible) hidden.delete(key);
  else hidden.add(key);
  mkdirSync(dir, { recursive: true });
  writePrivateFileAtomicSync(file, JSON.stringify([...hidden]) + "\n");
}
