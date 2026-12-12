import { NextResponse } from "next/server";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SkillInfo, SkillToggleResult } from "@/lib/api-types";
import { loadGlobalSkills, loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { setDisableModelInvocation } from "@/lib/skill-frontmatter";
import { removeSkillFiles } from "@/lib/skill-removal";
import { cwdAccessRefusal, getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { errorCode, errorMessage } from "@/lib/errors";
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

// GET /api/skills — SDK global inventory without cwd; authorized project
// inventory (and optionally a matching live session) with cwd.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd") ?? "";

  try {
    if (cwd) {
      const refused = await cwdAccessRefusal(cwd);
      if (refused) return refused;
    }
    const inventory = cwd ? await loadSkillsWithInstallInfo(cwd) : await loadGlobalSkills();
    const listed = new Set(inventory.skills.map((skill) => skill.filePath));
    const sessionOnly = (cwd ? liveSkills(cwd, searchParams.get("sessionId")) : [])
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
  if (!body || (body.cwd != null && typeof body.cwd !== "string") || typeof body.filePath !== "string" || typeof body.showInSuggestions !== "boolean") {
    return NextResponse.json({ error: "filePath and showInSuggestions required; cwd must be a string if provided" }, { status: 400 });
  }
  const { cwd } = body;
  try {
    const matches = ({ filePath }: SkillInfo) => filePath === body.filePath;
    // A global preference is authorized by the global inventory, not the
    // caller's project. This does not grant access to the underlying file.
    let skill = (await loadGlobalSkills()).skills.find(matches);
    if (!skill && cwd) {
      const refused = await cwdAccessRefusal(cwd);
      if (refused) return refused;
      const { skills } = await loadSkillsWithInstallInfo(cwd);
      skill = skills.find(matches) ?? liveSkills(cwd, body.sessionId).find(matches);
    }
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

// The SDK follows directory links when discovering user-installed skills.
// Trust the exact listed leaf for PATCH only; a link *at* the leaf (including
// a hard link) must not turn some other document into an editable skill.
function canonicalGlobalSkillFile(filePath: string): string | null {
  try {
    const leaf = lstatSync(filePath);
    if (!leaf.isFile() || leaf.nlink !== 1) return null;
    const parent = realpathSync.native(path.dirname(filePath));
    const target = realpathSync.native(filePath);
    return target === path.join(parent, "SKILL.md") ? target : null;
  } catch {
    return null;
  }
}

/** A skill file in a read-only folder: a refusal, not a server error. */
const READ_ONLY_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

/** Edits one skill file, or returns the status and message that refused it. */
async function toggleSkillFile(
  filePath: string,
  disableModelInvocation: boolean,
  allowedRoots: Set<string>,
  globalPaths: () => Promise<Set<string>>,
): Promise<{ status: number; error: string; code?: "read_only" } | null> {
  // Skills are SKILL.md or *.md files. The allowed roots also hold settings,
  // auth.json and project files, whose top a frontmatter edit would break.
  if (path.extname(filePath).toLowerCase() !== ".md") return { status: 400, error: "Not a skill file" };
  if (!existsSync(filePath)) return { status: 404, error: "file not found" };
  let target: string | null = filePath;
  if (!isExistingFilePathAllowed(filePath, allowedRoots)) {
    target = path.basename(filePath) === "SKILL.md" && (await globalPaths()).has(filePath)
      ? canonicalGlobalSkillFile(filePath)
      : null;
    if (!target) return { status: 403, error: "Access denied" };
  }
  const content = readFileSync(target, "utf8");
  const updated = setDisableModelInvocation(content, disableModelInvocation);
  // A skill already in the requested state keeps its file and mtime.
  if (updated !== content) {
    try {
      writeFileSync(target, updated, "utf8");
    } catch (e) {
      const code = errorCode(e);
      if (code && READ_ONLY_CODES.has(code)) return { status: 409, error: "Skill file is read-only", code: "read_only" };
      throw e;
    }
  }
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
function isAbsoluteSkillPath(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && path.isAbsolute(value);
}

export async function PATCH(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Access denied" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Expected JSON" }, { status: 415 });
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.disableModelInvocation !== "boolean") {
    return NextResponse.json({ error: "Expected a JSON object with boolean disableModelInvocation" }, { status: 400 });
  }
  const { filePath, filePaths, disableModelInvocation } = body;
  const batch = filePaths !== undefined;
  if (batch ? (filePath !== undefined || !Array.isArray(filePaths) || !filePaths.length || !filePaths.every(isAbsoluteSkillPath))
    : !isAbsoluteSkillPath(filePath)) {
    return NextResponse.json({ error: "Provide either an absolute filePath or a nonempty list of absolute filePaths" }, { status: 400 });
  }

  try {
    const allowedRoots = await getSkillEditRoots();
    let inventory: Promise<Set<string>> | undefined;
    const globalPaths = () => inventory ??= loadGlobalSkills().then(({ skills }) => new Set(skills.map((skill) => skill.filePath)));
    if (batch) {
      const results: SkillToggleResult[] = [];
      for (const target of new Set<string>(filePaths)) {
        try {
          const refused = await toggleSkillFile(target, disableModelInvocation, allowedRoots, globalPaths);
          results.push(refused ? { filePath: target, error: refused.error, ...(refused.code ? { code: refused.code } : {}) } : { filePath: target });
        } catch (e) {
          results.push({ filePath: target, error: errorMessage(e) });
        }
      }
      return NextResponse.json({ results });
    }

    const refused = await toggleSkillFile(filePath, disableModelInvocation, allowedRoots, globalPaths);
    if (refused) return NextResponse.json({ error: refused.error, ...(refused.code ? { code: refused.code } : {}) }, { status: refused.status });
    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
