import { NextResponse } from "next/server";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SkillInfo, SkillToggleResult } from "@/lib/api-types";
import { loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { setDisableModelInvocation } from "@/lib/skill-frontmatter";
import { removeSkillFiles } from "@/lib/skill-removal";
import { cwdAccessRefusal, getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { errorMessage } from "@/lib/errors";
import { saveSkillSuggestionVisibility, skillSuggestionVisibility } from "@/lib/session-ui-state";
import { getLiveRpcSession } from "@/lib/rpc-manager";

// Only an already-running session in the authorized cwd contributes inventory.
// Never start/reload an extension or use this listing to grant file access.
function liveSkills(cwd: string, sessionId: unknown): SkillInfo[] {
  if (typeof sessionId !== "string" || !sessionId) return [];
  const session = getLiveRpcSession(sessionId);
  if (!session) return [];
  try {
    if (realpathSync.native(cwd) !== realpathSync.native(session.cwd)) return [];
  } catch { return []; }
  return session.getLoadedSkills().map((skill) => ({ ...skill, sourceInfo: skill.sourceInfo ?? {} }));
}

export const dynamic = "force-dynamic";

// GET /api/skills?cwd=<path>
// Uses DefaultResourceLoader (same logic as AgentSession startup) so settings.json
// skill paths, package skills, and .agents/skills directories are all included.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd") ?? "";

  try {
    const refused = await cwdAccessRefusal(cwd);
    if (refused) return refused;
    const inventory = await loadSkillsWithInstallInfo(cwd);
    const listed = new Set(inventory.skills.map((skill) => skill.filePath));
    const sessionOnly = liveSkills(cwd, searchParams.get("sessionId"))
      .filter((skill) => !listed.has(skill.filePath))
      .map((skill) => ({ ...skill, sessionOnly: true }));
    const visible = skillSuggestionVisibility();
    return NextResponse.json({
      ...inventory,
      skills: [...inventory.skills, ...sessionOnly].map((skill) => ({ ...skill, showInSuggestions: visible(skill.filePath) })),
    });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Access denied" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Expected JSON" }, { status: 415 });
  const body = await req.json().catch(() => null);
  if (!body || typeof body.cwd !== "string" || typeof body.filePath !== "string" || typeof body.showInSuggestions !== "boolean") {
    return NextResponse.json({ error: "cwd, filePath and showInSuggestions required" }, { status: 400 });
  }
  try {
    const refused = await cwdAccessRefusal(body.cwd);
    if (refused) return refused;
    const { skills } = await loadSkillsWithInstallInfo(body.cwd);
    const skill = [...skills, ...liveSkills(body.cwd, body.sessionId)].find(({ filePath }) => filePath === body.filePath);
    if (!skill) return NextResponse.json({ error: "Skill not loaded" }, { status: 403 });
    await saveSkillSuggestionVisibility(skill.filePath, body.showInSuggestions);
    return NextResponse.json({ showInSuggestions: body.showInSuggestions });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

async function getSkillEditRoots(): Promise<Set<string>> {
  const allowedRoots = new Set(await getAllowedFileRoots());
  allowedRoots.add(getAgentDir());
  // Globally installed skills live in ~/.agents/skills and are symlinked into
  // the agent's skills dir; isExistingFilePathAllowed resolves the symlink, so
  // the real target sits outside getAgentDir(). Allow the global skills root
  // too (the SDK always treats ~/.agents/skills as trusted).
  const globalSkillsDir = path.join(homedir(), ".agents", "skills");
  if (existsSync(globalSkillsDir)) allowedRoots.add(globalSkillsDir);
  return allowedRoots;
}

/** Edits one SKILL.md, or returns the status and message that refused it. */
function toggleSkillFile(
  filePath: string,
  disableModelInvocation: boolean,
  allowedRoots: Set<string>,
): { status: number; error: string } | null {
  // Skills are SKILL.md or *.md files. The allowed roots also hold settings,
  // auth.json and project files, whose top a frontmatter edit would break.
  if (path.extname(filePath).toLowerCase() !== ".md") return { status: 400, error: "Not a skill file" };
  if (!existsSync(filePath)) return { status: 404, error: "file not found" };
  if (!isExistingFilePathAllowed(filePath, allowedRoots)) {
    return { status: 403, error: "Access denied" };
  }
  const content = readFileSync(filePath, "utf8");
  const updated = setDisableModelInvocation(content, disableModelInvocation);
  // A skill already in the requested state keeps its file and mtime.
  if (updated !== content) writeFileSync(filePath, updated, "utf8");
  return null;
}

// DELETE /api/skills — delete one skill from the folder pi lists it in.
// Body: { cwd, filePath }. The file path is looked up in a fresh listing, so a
// request can only delete a skill this cwd shows, never an arbitrary path.
// Only the standard skills folders are deletable: `lib/skill-removal.ts`
// refuses package, plugin and settings-path skills rather than removing part
// of a folder Pi Web does not manage.
export async function DELETE(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = (await req.json()) as { cwd?: unknown; filePath?: unknown };
    const cwd = typeof body.cwd === "string" ? body.cwd : "";
    const requestedPath = typeof body.filePath === "string" ? path.resolve(body.filePath) : "";
    if (!cwd || !requestedPath) {
      return NextResponse.json({ error: "cwd and filePath are required" }, { status: 400 });
    }

    const refused = await cwdAccessRefusal(cwd);
    if (refused) return refused;

    const { skills } = await loadSkillsWithInstallInfo(cwd);
    const skill = skills.find((item) => path.resolve(item.filePath) === requestedPath);
    if (!skill) return NextResponse.json({ error: "Skill not found" }, { status: 404 });

    const result = removeSkillFiles(skill, { cwd, agentDir: getAgentDir() });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

// PATCH /api/skills — toggle disable-model-invocation on SKILL.md files.
// Body: { filePath, disableModelInvocation } for one skill, or
// { filePaths, disableModelInvocation } for the panel's "Enable all" /
// "Disable all". A batch edits each file on its own and reports every one, so
// a skill the route refuses does not stop the rest.
export async function PATCH(req: Request) {
  try {
    const body = await req.json() as {
      filePath?: string;
      filePaths?: unknown;
      disableModelInvocation: boolean;
    };
    const { filePath, filePaths, disableModelInvocation } = body;

    if (filePaths !== undefined) {
      if (!Array.isArray(filePaths) || !filePaths.every((item) => typeof item === "string" && item)) {
        return NextResponse.json({ error: "filePaths must be a list of paths" }, { status: 400 });
      }
      if (typeof disableModelInvocation !== "boolean") {
        return NextResponse.json({ error: "disableModelInvocation must be a boolean" }, { status: 400 });
      }
      const allowedRoots = await getSkillEditRoots();
      const results: SkillToggleResult[] = [];
      for (const target of new Set(filePaths as string[])) {
        try {
          const refused = toggleSkillFile(target, disableModelInvocation, allowedRoots);
          results.push(refused ? { filePath: target, error: refused.error } : { filePath: target });
        } catch (e) {
          results.push({ filePath: target, error: errorMessage(e) });
        }
      }
      return NextResponse.json({ results });
    }

    if (!filePath) return NextResponse.json({ error: "filePath required" }, { status: 400 });
    const refused = toggleSkillFile(filePath, disableModelInvocation, await getSkillEditRoots());
    if (refused) return NextResponse.json({ error: refused.error }, { status: refused.status });
    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
