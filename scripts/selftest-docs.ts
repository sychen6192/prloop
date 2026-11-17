// Offline self-test for the claims documentation makes about the code and about CI.
//
// The motivating failure is not a crash: it is a README that said the requirement axis costs
// one model call after a second one was added, an orchestrator header that said models are
// called "at exactly one point" when there were five call sites, and a troubleshooting page
// pinning a User-Agent version that had moved on. Every one of them was true when written and
// nothing failed when it stopped being true — so a reader trusted the doc over the code.
//
// Only claims a machine can actually settle live here: a symbol used but never defined, a
// version pinned in two places that must agree, a path that no longer exists. Judgement about
// whether prose is *well* written is not testable and is not attempted.
//
// Kept separate from selftest.ts (the anchoring net) and selftest-stream.ts (the transport
// net) so each can grow without inflating the others. Wired into `npm run check` after both.
import "./selftest/hermetic"; // first: config.ts reads .env as it loads (see the module)
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { check, report } from "./selftest/harness";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");

const readme = read("README.md");
const workflow = read(".github/workflows/check.yml");
const pkg = JSON.parse(read("package.json")) as { engines?: { node?: string }; scripts?: Record<string, string> };

console.log("\nREADME architecture diagram");
{
  // The diagram's right-hand column is arithmetic — "1 + A", "M×R + T" — and it is only
  // readable if the legend underneath defines every letter it uses. Both halves have been
  // edited independently (a stage was added to the diagram, the legend was not touched), and
  // an undefined symbol is the exact shape that mistake takes.
  const block = /## Architecture[\s\S]*?```\n([\s\S]*?)```\n\n([\s\S]*?)\n\n/.exec(readme);
  check("the diagram and its legend are both still there", block !== null);
  if (block) {
    const [, diagram, legend] = block as unknown as [string, string, string];
    // Column 3 holds the cost; the prose columns to its left are full of ordinary capitals.
    const symbols = new Set<string>();
    for (const line of diagram.split("\n")) {
      const cost = line.slice(78).trim();
      for (const m of cost.matchAll(/\b([A-Z])\b/g)) symbols.add(m[1]!);
    }
    check("the cost column uses symbols at all", symbols.size > 0, [...symbols].join(","));
    for (const sym of [...symbols].sort()) {
      check(`\`${sym}\` is defined in the legend`, legend.includes(`\`${sym}\` =`));
    }
  }
}

console.log("\nStated versions match the ones that ship");
{
  // "contributors get the same Node as CI" is only true while .node-version is one of the
  // versions the matrix actually runs.
  const pinned = read(".node-version").trim();
  const matrix = /^\s*node:\s*\[([^\]]*)\]/m.exec(workflow);
  check("the check workflow has a node matrix", matrix !== null);
  const versions = (matrix?.[1] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  check(`.node-version (${pinned}) is one the CI matrix runs`, versions.includes(pinned), versions.join(","));

  // engines.node is a promise to whoever runs `npm ci` on the floor version. An untested
  // floor is a promise nobody checked: undici 8 does not even load on Node 20, and Node's
  // own bundled undici, which the global dispatcher still meets, moves between majors.
  const floor = /(\d+)/.exec(pkg.engines?.node ?? "")?.[1];
  check("package.json declares a Node floor", floor !== undefined, pkg.engines?.node);
  if (floor) check(`the declared floor (${floor}) is in the CI matrix`, versions.includes(floor), versions.join(","));

  // The User-Agent is built from package.json at startup (libs/proxy.ts). A doc that spells
  // out a version number is wrong the moment the version moves, and it is read by someone
  // debugging a proxy that filters on exactly that string.
  const trouble = read("docs/troubleshooting.md");
  const hardcoded = /prloop\/\d/.exec(trouble);
  check("no doc pins a literal prloop/<number> User-Agent", hardcoded === null, hardcoded?.[0]);
  check("libs/proxy.ts still derives it from the package version", read("libs/proxy.ts").includes("`prloop/${pkgVersion}`"));
}

console.log("\nEvery net is actually run");
{
  // A selftest nobody runs is worse than no selftest: it is a green `npm run check` with a
  // whole module's regression net sitting unexecuted next to it. The nets are separate files
  // on purpose (each can grow without inflating the others), which is exactly what makes
  // forgetting to wire one up easy and invisible.
  const scripts = Object.values(pkg.scripts ?? {}).join(" ");
  for (const file of readdirSync(path.join(root, "scripts")).sort()) {
    if (!/^selftest.*\.ts$/.test(file)) continue;
    check(`scripts/${file} is wired into npm run check`, scripts.includes(`scripts/${file}`));
  }
  check("...and check runs the whole set", (pkg.scripts?.["check"] ?? "").includes("npm run selftest"));
}

console.log("\nEntry points the selftests cannot reach");
{
  // Nothing else in `npm run check` starts the CLI: the selftests import modules. --help and
  // --config are documented as exiting 0 with no credentials and no endpoint, which makes
  // them the cheapest proof that loop.ts still starts at all.
  for (const flag of ["--help", "--config"]) {
    check(`CI smoke-tests \`prloop ${flag}\``, workflow.includes(`npm run prloop -- ${flag}`));
  }
  check("README still documents --config as the settings dump", readme.includes("prloop --config"));
}

console.log("\nThe pipeline reaches Azure DevOps only through a ReviewHost");
{
  // CLAUDE.md says so, and the claim is the whole value of libs/host.ts: a local review, an
  // in-memory test host or a second service can stand in for ADO only while nothing in the
  // pipeline calls ado/ behind the host's back. It used to — the requirement axis, three
  // publish/ modules and the orchestrator each imported it directly — and every one of those
  // imports was reasonable on the day it was written.
  check("CLAUDE.md states the rule", read("CLAUDE.md").includes("only through a `ReviewHost`"));
  const pipeline = [
    "orchestrator.ts",
    ...["anchoring", "gates", "models", "prompts", "publish"].flatMap((dir) =>
      readdirSync(path.join(root, dir))
        .filter((f) => f.endsWith(".ts"))
        .map((f) => `${dir}/${f}`),
    ),
  ];
  check("the scan found the pipeline's modules", pipeline.length > 20, String(pipeline.length));
  const reaches = pipeline.filter((f) => /(?:from|import\()\s*["'](?:\.\.?\/)+ado\//.test(read(f)));
  check("no pipeline module imports ado/", reaches.length === 0, reaches.join(", "));
}

console.log("\nImports point one way");
{
  // The tree has no import cycle, and until now only by habit. The two reviewers closest to
  // this one show what habit grows into: PR-Agent's algo/ and git_providers/ import each
  // other and 34 imports are deferred into functions to make that load; Kodus carries 349
  // forwardRef(). Each of those imports was reasonable on the day it was written. So the
  // direction is a table: what each directory may import at run time, and from where it may
  // take types only (publish/ renders the gates' results, so it reads their shapes — it does
  // not call them).
  const MAY_IMPORT: Record<string, { runtime: string[]; typesOnly?: string[] }> = {
    "config.ts": { runtime: ["libs"] },
    libs: { runtime: ["libs", "config.ts"] },
    anchoring: { runtime: ["libs"] },
    profiles: { runtime: ["libs"] },
    prompts: { runtime: ["libs", "config.ts"] },
    models: { runtime: ["libs", "config.ts"] },
    ado: { runtime: ["libs", "config.ts"] },
    git: { runtime: ["libs", "config.ts"] },
    gates: { runtime: ["libs", "config.ts", "anchoring", "profiles", "prompts", "models"] },
    publish: { runtime: ["libs", "config.ts", "prompts"], typesOnly: ["gates"] },
    "orchestrator.ts": { runtime: ["libs", "config.ts", "gates", "publish", "models", "git"] },
  };
  // What breaks the table today, as "file -> area". Round 3 (docs/design/2026-11-17-refactor-plan.md)
  // empties this list; it is compared for equality, so an entry that stops being true has to
  // be deleted and a new one cannot be added without saying so here.
  const KNOWN_EXCEPTIONS: string[] = [];

  const sourcesOf = (area: string): string[] =>
    area.endsWith(".ts")
      ? [area]
      : (readdirSync(path.join(root, area), { recursive: true }) as string[])
          .map((f) => `${area}/${f.split(path.sep).join("/")}`)
          .filter((f) => f.endsWith(".ts"));
  const areaOf = (file: string): string => (file.includes("/") ? file.slice(0, file.indexOf("/")) : file);
  // One import or re-export statement: its clause, and the relative module it names.
  const STATEMENT = /^\s*(?:import|export)\s+(type\s+)?([^;]*?)\s*from\s+["'](\.[^"']+)["']/gm;
  const DYNAMIC = /import\(\s*["'](\.[^"']+)["']\s*\)/g;
  const typesOnly = (typeKeyword: string | undefined, clause: string): boolean => {
    if (typeKeyword) return true;
    const named = /^\{([\s\S]*)\}$/.exec(clause.trim());
    if (!named) return false;
    const names = named[1]!.split(",").map((n) => n.trim()).filter(Boolean);
    return names.length > 0 && names.every((n) => n.startsWith("type "));
  };

  const against: string[] = [];
  let scanned = 0;
  for (const [area, allowed] of Object.entries(MAY_IMPORT)) {
    for (const file of sourcesOf(area)) {
      scanned++;
      const text = read(file);
      // A module at the root is its own area ("../config" is config.ts); a directory named
      // bare is its index ("../profiles"); anything deeper belongs to its top directory.
      const targetOf = (spec: string) => {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
        if (resolved.includes("/")) return areaOf(resolved);
        return resolved in MAY_IMPORT ? resolved : `${resolved.replace(/\.ts$/, "")}.ts`;
      };
      const offences = new Set<string>();
      for (const m of text.matchAll(STATEMENT)) {
        const target = targetOf(m[3]!);
        if (target === area || allowed.runtime.includes(target)) continue;
        if (typesOnly(m[1], m[2] ?? "") && (allowed.typesOnly ?? []).includes(target)) continue;
        offences.add(target);
      }
      for (const m of text.matchAll(DYNAMIC)) {
        const target = targetOf(m[1]!);
        if (target !== area && !allowed.runtime.includes(target)) offences.add(target);
      }
      for (const target of offences) against.push(`${file} -> ${target}`);
    }
  }
  check("the scan read the tree", scanned > 60, String(scanned));
  const got = against.sort();
  const want = [...KNOWN_EXCEPTIONS].sort();
  check(
    "no import goes against the table, beyond the listed exceptions — and no listed exception is stale",
    JSON.stringify(got) === JSON.stringify(want),
    `against the table: ${got.join(", ") || "(none)"}`,
  );
  check("CLAUDE.md states the rule", read("CLAUDE.md").includes("**Imports point one way.**"));
  // The table has to name every directory that holds source, or a new one is unguarded.
  const unlisted = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !["node_modules", "scripts", "fixtures", "runs", "docs", "examples", "bin", "rules", "agents"].includes(d.name))
    .map((d) => d.name)
    .filter((name) => !(name in MAY_IMPORT));
  check("every source directory has a row in the table", unlisted.length === 0, unlisted.join(", "));

  // The same scan, for the rule the model layer rests on. The adapters do the talking; the
  // retries, the concurrency limit, the redaction and the token accounting are added by
  // models/runner.ts, and a caller that built an adapter for itself would have none of them.
  check("CLAUDE.md says every model call goes through the runner", read("CLAUDE.md").includes("**Every model call goes through `models/runner.ts`**"));
  const builders = [...Object.keys(MAY_IMPORT).flatMap(sourcesOf), "loop.ts", "batch.ts"].filter(
    (f) => f !== "models/runner.ts" && /(?:from|import\()\s*["'](?:\.\.?\/)+(?:models\/)?(?:openai|opencode)["']/.test(read(f)),
  );
  check("nothing but models/runner.ts imports a model adapter", builders.length === 0, builders.join(", "));

  // Every identity on a live pull request — a fingerprint, a span mark — is the first 12 hex
  // of a SHA-1. Spelled out in five modules, it was one edit from five different digests.
  const hashers = [...Object.keys(MAY_IMPORT).flatMap(sourcesOf), "loop.ts", "batch.ts"].filter(
    (f) => f !== "libs/hash.ts" && /\bcreateHash\s*\(/.test(read(f)),
  );
  check("one module cuts the digest every identity is made from", hashers.length === 0, hashers.join(", "));
}

console.log("\nChecklists state today's rules");
{
  // A new setting went from four places to three when KNOWN_KEYS started being built from the
  // readers' declarations. CLAUDE.md and CONTRIBUTING.md changed with it; the pull request and
  // feature-request templates did not, so the checklist every contributor ticks still asked for
  // a step that no longer exists.
  check("CLAUDE.md gives a new knob three places", read("CLAUDE.md").includes("Add all three or none"));
  for (const f of [".github/PULL_REQUEST_TEMPLATE.md", ".github/ISSUE_TEMPLATE/feature_request.yml", "README.md", "CONTRIBUTING.md"]) {
    check(`${f} does not ask for the retired fourth place`, !/\b(?:all four|four places)\b/i.test(read(f)));
  }
}

console.log("\nPaths documents point at");
{
  // docs/superpowers/specs/ was renamed to docs/design/; a stale link in a doc is silent.
  for (const f of ["README.md", "CLAUDE.md", "CONTRIBUTING.md", "PROPOSAL.md", "docs/troubleshooting.md"]) {
    check(`${f} does not reference the retired docs/superpowers/ path`, !read(f).includes("docs/superpowers"));
  }
}

report();
