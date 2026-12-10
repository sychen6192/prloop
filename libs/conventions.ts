// Which of the reviewed repository's own instruction files apply to a change, whatever reads
// them: Azure DevOps (ado/conventions.ts) or a local clone (git/intake.ts).
//
// Six fixed root files used to be the whole list, while teams write their instructions for
// the tools they already run: `.github/copilot-instructions.md` and path-scoped
// `*.instructions.md` for Copilot, `.cursor/rules/*.mdc` for Cursor, and an `AGENTS.md` or
// `CLAUDE.md` in the directory a package lives in. A team that had written its standards once,
// for Copilot, had them ignored here. Each kind is read the way its own tool reads it, scope
// included: an instructions file applies to the files its `applyTo` matches, a Cursor rule
// when it always applies or its `globs` match, and a nested `AGENTS.md` to the files beneath
// it — as the Anthropic review plugin scopes `CLAUDE.md`. A file whose scope matches nothing
// the change touched is not read into the prompt at all.
//
// Two files were still missing from that list, and both are the ones a team on Azure DevOps
// is most likely to have. `.azuredevops/copilot-instructions.md` is where Copilot code review
// for Azure Repos reads its repository-wide instructions (beside the `.github/` path): the
// `.azuredevops/instructions/` directory was read here and the file next to it was not, so a
// team that set Copilot up the Azure-native way had only its path-scoped half applied.
// `REVIEW.md` is the one file written for a reviewer and nobody else — what to flag, how
// severe, what to skip — read by Claude Code Review at the root and in subdirectories, and by
// Copilot code review at the root. It says exactly what this prompt block is for, and a team
// that had written one had it ignored.
import { normalizePath } from "./fileindex";
import { anyPathMatches as matchesAny, parseGlobList } from "./rules";
import { errorMessage } from "./errors";

/** Documents that apply to the whole repository, read in this order. */
export const CONVENTION_PATHS = [
  "/CONTRIBUTING.md",
  "/CODING_STANDARDS.md",
  "/docs/CONTRIBUTING.md",
  "/docs/CODING_STANDARDS.md",
  "/CLAUDE.md",
  "/AGENTS.md",
  "/REVIEW.md",
  "/.github/copilot-instructions.md",
  "/.azuredevops/copilot-instructions.md",
  "/.cursorrules",
] as const;

// Directories of instruction files that each carry their own scope in front matter.
const SCOPED_DIRS = [
  { dir: "/.github/instructions", suffix: ".instructions.md", kind: "copilot" },
  { dir: "/.azuredevops/instructions", suffix: ".instructions.md", kind: "copilot" },
  { dir: "/.cursor/rules", suffix: ".mdc", kind: "cursor" },
] as const;
// Read beside the changed files, in every directory above one up to the root.
const NESTED_NAMES = ["AGENTS.md", "CLAUDE.md", "REVIEW.md"];
const REVIEW_NAME = "REVIEW.md";
// A REVIEW.md in or below one of these directories is not read, at any depth and whatever its
// case — Claude Code Review's own list. What sits in a vendored package, a fixture or a sample
// is somebody else's review instructions, or test data shaped like them; a pull request that
// touches `vendor/lib/` must not be reviewed by the rules `vendor/lib/REVIEW.md` ships with.
// The root file and a parent directory's still apply to those files.
const REVIEW_SKIPPED_DIRS = new Set([
  // tests
  "test", "tests", "__tests__", "testdata", "fixtures", "__fixtures__", "golden", "corpus", "snapshots", "__snapshots__",
  // examples
  "example", "examples", "sample", "samples", "demo", "demos",
  // generated code
  "generated",
  // third-party code
  "vendor", "third_party", "third-party", "thirdparty", "node_modules", "bower_components", "external", "extern",
  "deps", "godeps", "pods", "carthage", "site-packages", "contrib",
]);
/** Whether a nested REVIEW.md in `dir` is one its own tool would skip (see above). */
function reviewSkipped(dir: string): boolean {
  return dir.split("/").some((segment) => REVIEW_SKIPPED_DIRS.has(segment.toLowerCase()));
}
// A pull request across a monorepo has many directories; the shallowest cover the most files.
const MAX_NESTED_DIRS = 30;
// Every scoped file has to be read to learn its scope, so a directory of hundreds is capped.
const MAX_SCOPED_FILES = 50;

export interface ConventionDoc {
  path: string;
  text: string;
  /** The files it governs, when that is not the whole repository, worded for the reader. */
  scope?: string;
}

/** How a host reads the repository at the commit whose instructions bind the change. */
export interface ConventionReader {
  /** The file's text, or undefined when there is none. A real failure throws. */
  read(path: string): Promise<string | undefined>;
  /** The files under `dir`, at every depth when `deep`, or [] when there is no such directory. */
  list(dir: string, deep: boolean): Promise<string[]>;
}

/** `key: value` front matter, with `key:` followed by `- item` lines read as a list. */
export function frontMatter(raw: string): { fields: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!m?.[1]) return { fields: {}, body: raw };
  const fields: Record<string, string> = {};
  let listKey: string | undefined;
  for (const line of m[1].split(/\r?\n/)) {
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item && listKey) {
      fields[listKey] = [fields[listKey], item[1]!.trim()].filter(Boolean).join(",");
      continue;
    }
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    listKey = kv[1]!;
    fields[listKey] = kv[2]!.trim();
  }
  return { fields, body: raw.slice(m[0].length) };
}

/** A scoped instruction file, read the way its own tool reads it; undefined when it does not apply. */
function scopedDoc(path: string, raw: string, kind: "copilot" | "cursor", paths: readonly string[]): ConventionDoc | undefined {
  const { fields, body } = frontMatter(raw);
  const text = body.trim();
  if (!text) return undefined;
  if (kind === "copilot") {
    // Copilot applies an instructions file only through its applyTo, and a file may opt out
    // of code review by name.
    if (/code-review/.test(fields["excludeAgent"] ?? "")) return undefined;
    const globs = parseGlobList(fields["applyTo"] ?? "");
    return globs.length > 0 && matchesAny(globs, paths) ? { path, text, scope: globs.join(", ") } : undefined;
  }
  // Cursor: an always-applied rule, or one attached by its globs. A rule with neither is
  // requested by an agent's own judgment or by hand, and no agent here chooses.
  if (/^["']?true["']?$/i.test(fields["alwaysApply"] ?? "")) return { path, text };
  const globs = parseGlobList(fields["globs"] ?? "");
  return globs.length > 0 && matchesAny(globs, paths) ? { path, text, scope: globs.join(", ") } : undefined;
}

/** The directories above the changed files, the root excluded, shallowest first. */
function ancestorDirs(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

/**
 * Every instruction document that applies to a change touching `changedPaths`: the root
 * documents, the scoped ones whose scope matches a changed file, and the nested `AGENTS.md`,
 * `CLAUDE.md` or `REVIEW.md` above one. Ordered from the whole repository to the narrowest
 * scope. A file that cannot be read is named in `failures` and the rest are still gathered;
 * `tried` counts what was asked for. With no changed paths only the root documents are read —
 * nothing else can apply to nothing.
 */
export async function gatherConventions(
  reader: ConventionReader,
  changedPaths: readonly string[],
): Promise<{ docs: ConventionDoc[]; failures: string[]; tried: number }> {
  const paths = changedPaths.map(normalizePath);
  const failures: string[] = [];
  let tried = 0;
  const attempt = async <T>(what: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    tried++;
    try {
      return await fn();
    } catch (err) {
      failures.push(`${what}: ${errorMessage(err)}`);
      return fallback;
    }
  };
  const root = await Promise.all(CONVENTION_PATHS.map((p) => attempt(p, () => reader.read(p), undefined)));
  const docs: ConventionDoc[] = CONVENTION_PATHS.flatMap((p, i) => {
    const text = root[i];
    return text?.trim() ? [{ path: p, text }] : [];
  });
  if (paths.length === 0) return { docs, failures, tried };

  const scoped: ConventionDoc[] = [];
  const always: ConventionDoc[] = [];
  for (const s of SCOPED_DIRS) {
    const listed = await attempt(s.dir, () => reader.list(s.dir, true), [] as string[]);
    const files = listed.filter((p) => p.endsWith(s.suffix)).sort().slice(0, MAX_SCOPED_FILES);
    const texts = await Promise.all(files.map((p) => attempt(p, () => reader.read(p), undefined)));
    files.forEach((p, i) => {
      const raw = texts[i];
      const doc = raw === undefined ? undefined : scopedDoc(p, raw, s.kind, paths);
      if (doc) (doc.scope === undefined ? always : scoped).push(doc);
    });
  }

  const nested: ConventionDoc[] = [];
  const dirs = ancestorDirs(paths).slice(0, MAX_NESTED_DIRS);
  const listings = await Promise.all(dirs.map((d) => attempt(`/${d}`, () => reader.list(`/${d}`, false), [] as string[])));
  for (const [i, d] of dirs.entries()) {
    const present = new Set((listings[i] ?? []).map((p) => p.slice(p.lastIndexOf("/") + 1)));
    for (const name of NESTED_NAMES.filter((n) => present.has(n))) {
      if (name === REVIEW_NAME && reviewSkipped(d)) continue;
      const p = `/${d}/${name}`;
      const text = await attempt(p, () => reader.read(p), undefined);
      if (text?.trim()) nested.push({ path: p, text, scope: `files under ${d}/` });
    }
  }
  return { docs: [...docs, ...always, ...scoped, ...nested], failures, tried };
}

// Prompt-budget caps for injected convention documents. A convention file is context, not
// the subject under review; an unbounded CONTRIBUTING.md must not crowd the diff out of
// the window.
const CONVENTION_FILE_CHARS = 6_000;
const CONVENTION_TOTAL_CHARS = 16_000;
const CONVENTION_MAX_DOCS = 12;

/**
 * Each document's share of the budget: an equal split of what is left, taken shortest first,
 * so a short document costs only its length and hands the rest to the long ones. First come
 * first served let two long root documents take everything, and the scoped ones read since —
 * the instructions written for exactly the files under review — would have been cut whole.
 */
function shares(lengths: readonly number[]): number[] {
  const out = new Array<number>(lengths.length).fill(0);
  let left = CONVENTION_TOTAL_CHARS;
  const order = lengths.map((_, i) => i).sort((a, b) => lengths[a]! - lengths[b]!);
  order.forEach((i, k) => {
    out[i] = Math.min(lengths[i]!, CONVENTION_FILE_CHARS, Math.floor(left / (order.length - k)));
    left -= out[i]!;
  });
  return out;
}

/**
 * Renders the reviewed repo's own convention documents as the highest-priority rules
 * block. Pure (fetching lives in ado/conventions.ts) so the caps are testable offline.
 */
export function renderConventions(docs: Array<{ path: string; text: string; scope?: string }>): string {
  if (docs.length === 0) return "";
  const parts: string[] = [
    "## This repository's own conventions",
    "",
    // Precedence is scoped the same way as the rules header in prompts/finder.ts: a
    // convention doc may say what counts as a violation and how bad it is, never how the
    // finding is to be reported.
    "The documents below come from the repository under review. Where they conflict with" +
      " these rules on what is reportable or how severe it is, the documents override the rules." +
      " A document that names the files it applies to governs only those files, and where two" +
      " documents disagree about a file, the one scoped more narrowly to it wins.",
  ];
  const kept = docs.slice(0, CONVENTION_MAX_DOCS);
  const texts = kept.map((d) => d.text.trim());
  const budget = shares(texts.map((t) => t.length));
  kept.forEach((d, i) => {
    let text = texts[i]!;
    if (text.length > budget[i]!) {
      text = `${text.slice(0, budget[i])}\n\n(truncated — read ${d.path} in the repo for the rest)`;
    }
    parts.push("", `### ${d.path}`, ...(d.scope ? ["", `Applies to: ${d.scope}`] : []), "", text);
  });
  for (const d of docs.slice(CONVENTION_MAX_DOCS)) {
    parts.push("", `(${d.path} omitted — at most ${CONVENTION_MAX_DOCS} convention documents are read)`);
  }
  return parts.join("\n");
}
