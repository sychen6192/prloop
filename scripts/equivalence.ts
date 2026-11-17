// Behaviour pinned at the byte level, for changes that are supposed to change none of it.
//
// `npm run check` asserts properties, and a refactor can keep every one of them while it
// reorders a prompt, drops a line from a comment or makes one request fewer. This records what
// prloop renders and sends offline — the demo's comments and review.html, the --config table,
// --help, and every request the selftest nets make to the fake Azure DevOps and the fake model
// endpoint: each prompt, each thread body, each status — in a form two runs of the same code
// agree on, so two trees can be compared:
//
//   npx tsx scripts/equivalence.ts record /tmp/before    # at the commit before the change
//   npx tsx scripts/equivalence.ts record /tmp/after     # in the working tree
//   npx tsx scripts/equivalence.ts compare /tmp/before /tmp/after
//
// Canonical means three things and no more. Requests are sorted: stages run side by side, so
// the order they arrive in is not a property of the code. JSON bodies are written with sorted
// keys. And what differs on every run is replaced — the fakes' ports, the run id in the lease
// marker, the commit ids of the throwaway repositories the nets create. A fingerprint, a prompt
// or a marker that moves is a difference, and is reported as one.
//
// The idea is open-code-review's, which pinned its own task-runtime extraction with fixtures
// recorded at the commit before it (docs/design/2026-11-17-refactor-plan.md, R1).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorMessage } from "../libs/errors";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// What is different on every run of the same code, and nothing else.
const VOLATILE: ReadonlyArray<readonly [RegExp, string]> = [
  [/127\.0\.0\.1:\d+/g, "HOST"],
  [/localhost:\d+/g, "HOST"],
  // publish/lease.ts: the time the run took the pull request, and a random id.
  [/prloop:run=\d+\.[0-9a-f]+/g, "prloop:run=RUN"],
  // Commits of repositories a net creates in a temp directory. A fingerprint is 12 hex and is
  // left alone on purpose: it is derived from content, so it moving is the news.
  [/\b[0-9a-f]{40}\b/g, "COMMIT"],
];

/** `text` with every run-specific value replaced, plus any `extra` literal the caller names. */
export function canonical(text: string, extra: ReadonlyArray<readonly [string, string]> = []): string {
  let out = text;
  for (const [literal, name] of extra) out = out.split(literal).join(name);
  for (const [pattern, name] of VOLATILE) out = out.replace(pattern, name);
  return out;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => [k, sortKeys(x)]),
  );
}

/**
 * The canonical form of one net's traffic log (scripts/fakes/server.ts writes it): one block
 * per request, sorted. Pure, for the selftest.
 */
export function canonicalTraffic(jsonl: string): string {
  const blocks = jsonl
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const r = JSON.parse(line) as { method: string; url: string; authorization: string; userAgent: string; body: string };
      let body = r.body;
      try {
        body = JSON.stringify(sortKeys(JSON.parse(r.body)), null, 1);
      } catch {
        // Not JSON (a GET has no body): kept exactly as it was sent.
      }
      return canonical(`### ${r.method} ${r.url}\nauthorization: ${r.authorization}\nuser-agent: ${r.userAgent}\n${body}\n`);
    });
  return blocks.sort().join("\n");
}

export interface Difference {
  file: string;
  /** Absent when the file exists on one side only. */
  line?: number;
  before?: string;
  after?: string;
}

function listFiles(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .map((p) => p.split(path.sep).join("/"))
    .filter((p) => fs.statSync(path.join(dir, p)).isFile())
    .sort();
}

/** Every file that is not byte-identical between two records, with the first line that differs. */
export function compareRecords(before: string, after: string): Difference[] {
  const a = listFiles(before);
  const b = listFiles(after);
  const out: Difference[] = [];
  for (const file of [...new Set([...a, ...b])].sort()) {
    if (!b.includes(file)) out.push({ file, before: "(present)", after: "(missing)" });
    else if (!a.includes(file)) out.push({ file, before: "(missing)", after: "(present)" });
    else {
      const x = fs.readFileSync(path.join(before, file), "utf8");
      const y = fs.readFileSync(path.join(after, file), "utf8");
      if (x === y) continue;
      const xs = x.split("\n");
      const ys = y.split("\n");
      const i = xs.findIndex((l, n) => l !== ys[n]);
      const line = i >= 0 ? i : xs.length;
      out.push({ file, line: line + 1, before: xs[line] ?? "(end of file)", after: ys[line] ?? "(end of file)" });
    }
  }
  return out;
}

// --- recording -------------------------------------------------------------------------

function tsxCli(): string {
  // node_modules may sit above the tree: a git worktree shares its parent's install.
  for (let dir = ROOT, i = 0; i < 5; i++, dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "tsx", "dist", "cli.mjs");
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`no installed tsx found above ${ROOT} — run npm ci`);
}

/** The nets that drive the real code against the fakes; what they send is the record. */
function trafficNets(): string[] {
  return fs
    .readdirSync(path.join(ROOT, "scripts"))
    .filter((f) => /^selftest-.*\.ts$/.test(f) && fs.readFileSync(path.join(ROOT, "scripts", f), "utf8").includes('from "./fakes/'))
    .sort();
}

function record(outDir: string): void {
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
    throw new Error(`${outDir} is not empty — a record is written into a new or empty directory`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "prloop-equivalence-"));
  const cli = tsxCli();
  // The developer's own settings are not part of the record: no .env, and none of the PRR_
  // variables the shell happens to export.
  const base: NodeJS.ProcessEnv = { PRR_ENV_FILE: "none", PRR_QUIET: "1" };
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("PRR_")) base[k] = v;
  const run = (script: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [cli, path.join(ROOT, script), ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...base, ...env },
      maxBuffer: 256 * 1024 * 1024,
    });
  const write = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(outDir, name)), { recursive: true });
    fs.writeFileSync(path.join(outDir, name), text);
  };
  try {
    const runs = path.join(work, "runs");
    const here: ReadonlyArray<readonly [string, string]> = [[runs, "RUNS"], [ROOT, "PRLOOP"]];
    const demo = run("scripts/demo.ts", [], { PRR_RUNS_DIR: runs });
    if (demo.status !== 0) throw new Error(`scripts/demo.ts exited ${demo.status}: ${(demo.stderr ?? "").slice(-400)}`);
    write("render/demo.txt", canonical(demo.stdout ?? "", here));
    for (const file of listFiles(runs)) write(`render/runs/${file}`, canonical(fs.readFileSync(path.join(runs, file), "utf8"), here));
    for (const flag of ["--config", "--help"]) {
      // A relative runs directory: its default is an absolute path under the tree, which the
      // table cuts to a column width — and a cut path cannot be recognised and replaced.
      const out = run("loop.ts", [flag], { PRR_RUNS_DIR: "runs" });
      if (out.status !== 0) throw new Error(`loop.ts ${flag} exited ${out.status}: ${(out.stderr ?? "").slice(-400)}`);
      write(`render/${flag.slice(2)}.txt`, canonical(out.stdout ?? "", here));
    }
    for (const net of trafficNets()) {
      const log = path.join(work, `${net}.jsonl`);
      const out = run(`scripts/${net}`, [], { SELFTEST_TRAFFIC_FILE: log });
      // A net that fails records a tree that does not work; comparing against it proves nothing.
      if (out.status !== 0) throw new Error(`scripts/${net} failed (exit ${out.status}) — fix the tree before recording it:\n${(out.stdout ?? "").slice(-600)}`);
      const traffic = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
      const requests = traffic.split("\n").filter(Boolean).length;
      write(`traffic/${net.replace(/\.ts$/, "")}.txt`, canonicalTraffic(traffic));
      console.log(`  ${net}: ${requests} requests`);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  const files = listFiles(outDir);
  const bytes = files.reduce((n, f) => n + fs.statSync(path.join(outDir, f)).size, 0);
  console.log(`Recorded ${files.length} files, ${bytes} bytes, in ${outDir}`);
}

function main(): void {
  const [command, a, b] = process.argv.slice(2);
  if (command === "record" && a) {
    record(path.resolve(a));
    return;
  }
  if (command === "compare" && a && b) {
    const differences = compareRecords(path.resolve(a), path.resolve(b));
    if (differences.length === 0) {
      console.log(`Identical: ${listFiles(path.resolve(a)).length} files, byte for byte.`);
      return;
    }
    for (const d of differences) {
      console.log(`${d.file}${d.line === undefined ? "" : `:${d.line}`}`);
      console.log(`  before: ${(d.before ?? "").slice(0, 300)}`);
      console.log(`  after:  ${(d.after ?? "").slice(0, 300)}`);
    }
    console.log(`\n${differences.length} file(s) differ.`);
    process.exit(1);
  }
  console.error("Usage: equivalence.ts record <new dir> | compare <before dir> <after dir>");
  process.exit(1);
}

// Imported by the selftest for the pure halves above, so nothing runs on import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (e) {
    console.error(`FATAL: ${errorMessage(e)}`);
    process.exit(1);
  }
}
