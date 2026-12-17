import type { SendOncePreviewPart } from "@codeden/contracts";

/**
 * "Send once" splitting (control page, #24): one pasted instruction becomes one part per
 * project, and a part that names no project — or names several — is flagged instead of
 * guessed. Pure and deterministic: the owner checks and edits the split in the preview
 * before anything starts, so a wrong split is cheap to fix and never starts work on its own.
 */

/** A project as the splitter sees it: id and name (non-archived projects only). */
export interface SplitProject {
  id: string;
  name: string;
}

export const NO_PROJECT_REASON = "No project named in this part — pick one before sending";
export const SEVERAL_PROJECTS_REASON = "Names several projects: pick one";
export const NO_PROJECTS_REASON = "No projects to assign to";

const TITLE_MAX = 80;
const MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
const ALL_PROJECTS = /\b(?:all|every|each)\s+(?:my\s+)?projects\b/i;

interface Assignment {
  projectId: string | null;
  projectName: string | null;
  reason: string | null;
}

/**
 * Split `text` into preview parts, one per project it names.
 *
 * Splitting: blank lines separate blocks; inside a block, bullet/numbered markers start a
 * new part (following lines stay with it), otherwise each line is a part — the usual paste
 * is one line per project — and `;` separates parts on one line. Assignment, most explicit
 * first: a leading `Project name:` prefix, then the project name appearing in the text
 * (whole words, so "Shop" never matches "Photoshop"). "… in all
 * my projects" fans a part out to every project; a part naming several specific projects
 * is flagged. Several parts for one project fold into a single part, so one project gets
 * one session per send.
 */
export function splitInstruction(text: string, projects: SplitProject[]): SendOncePreviewPart[] {
  const parts: SendOncePreviewPart[] = [];
  for (const candidate of chunk(text)) {
    for (const assignment of assign(candidate, projects)) {
      parts.push({
        projectId: assignment.projectId,
        projectName: assignment.projectName,
        text: candidate,
        title: deriveTitle(candidate, assignment.projectName),
        assigned: assignment.projectId !== null,
        reason: assignment.reason,
      });
    }
  }
  return dedupe(parts);
}

/** Split into candidate instructions: blank lines, list markers, lines and `;`. */
function chunk(text: string): string[] {
  const blocks = text
    .split(/\n[ \t]*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const candidates: string[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    if (lines.some((line) => MARKER.test(line))) {
      let current: string[] = [];
      const flush = () => {
        if (current.length) candidates.push(current.join("\n").trim());
        current = [];
      };
      for (const line of lines) {
        if (MARKER.test(line)) {
          flush();
          current = [line.replace(MARKER, "")];
        } else {
          current.push(line);
        }
      }
      flush();
    } else {
      for (const line of lines) {
        if (line.trim()) candidates.push(line.trim());
      }
    }
  }
  // `;` separates parts on one line ("fix A for Shop; restyle B for Gallery").
  return candidates
    .flatMap((candidate) => candidate.split(";"))
    .map((candidate) => candidate.trim())
    .filter(Boolean);
}

/**
 * Match a candidate to projects: a prefix, a `for`/`in`/`to` mention, then a name match.
 * Returns one assignment, or one per project for "all my projects".
 */
function assign(candidate: string, projects: SplitProject[]): Assignment[] {
  if (projects.length === 0) {
    return [{ projectId: null, projectName: null, reason: NO_PROJECTS_REASON }];
  }
  const lower = candidate.toLowerCase();

  // `Project name: ...` at the start names the project explicitly.
  for (const project of projects) {
    const name = project.name.toLowerCase();
    if (lower.startsWith(name) && /[:–—-]/.test(candidate[project.name.length] ?? "")) {
      return [{ projectId: project.id, projectName: project.name, reason: null }];
    }
  }

  // Any project named as a whole word counts: a part naming two projects is flagged for
  // the owner to split in the preview, never silently sent to just one of them.
  const named = projects.filter((p) => nameInText(p.name, candidate));
  const only = named[0];
  if (named.length === 1 && only) {
    return [{ projectId: only.id, projectName: only.name, reason: null }];
  }
  if (named.length > 1) {
    return [
      {
        projectId: null,
        projectName: null,
        reason: `${SEVERAL_PROJECTS_REASON} (${named.map((p) => p.name).join(", ")})`,
      },
    ];
  }
  if (ALL_PROJECTS.test(candidate)) {
    return projects.map((p) => ({ projectId: p.id, projectName: p.name, reason: null }));
  }
  return [{ projectId: null, projectName: null, reason: NO_PROJECT_REASON }];
}

/** Is the project's name in the text as a whole word (so "Shop" ≠ "Photoshop")? */
function nameInText(name: string, text: string): boolean {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(wanted)}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** A title for the preview (editable before send): the first line, prefix dropped. */
function deriveTitle(text: string, projectName: string | null): string {
  let line = text.split("\n")[0] ?? "";
  line = line.replace(MARKER, "");
  if (projectName) {
    line = line.replace(new RegExp(`^\\s*${escapeRe(projectName)}\\s*[:–—-]?\\s*`, "i"), "");
  }
  line = line.replace(/\s+/g, " ").trim();
  return line.slice(0, TITLE_MAX);
}

/**
 * Several candidates can belong to one project ("- fix the bug\n- add a test", both for
 * Shop). Keep one part per project: fold the later texts into the first part's, since they
 * all go to the same session as one message.
 */
function dedupe(parts: SendOncePreviewPart[]): SendOncePreviewPart[] {
  const byProject = new Map<string, SendOncePreviewPart>();
  const out: SendOncePreviewPart[] = [];
  for (const part of parts) {
    if (!part.projectId) {
      out.push(part);
      continue;
    }
    const first = byProject.get(part.projectId);
    if (!first) {
      byProject.set(part.projectId, part);
      out.push(part);
      continue;
    }
    first.text = `${first.text}\n\n${part.text}`;
  }
  return out;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
