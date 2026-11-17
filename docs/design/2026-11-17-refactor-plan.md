# Refactor plan, round 3: structure, measured against how other reviewers are built

Date: 2026-11-17
Status: **implemented**, except R10 — R1–R9 and R11–R16 and all six defects, in the commits
after the one that added this file (the first seventeen merged as #41, the rest after it).
§10 records, item by item, what was built and where it departs from the text below.

This round changes no behaviour. The two earlier rounds asked what other reviewers *do* that
prloop does not; this one asks how their code is *organised*, and what that says about the
places where prloop's own code has outgrown its shape.

Method: four independent read-only sweeps, run in parallel.

1. **PR-Agent**, read from source for code organisation only.
2. **Kodus AI** and **shippie**, the two TypeScript reviewers.
3. **reviewdog**, **Alibaba open-code-review** (OCR) and **Danger JS**: three tools whose run is
   a deterministic pipeline, as prloop's is.
4. **An architecture audit of this tree** at `446df1f`, every problem tied to a file and line.

Every external idea then passed the same two filters as before: the invariants in `CLAUDE.md`,
and the rejections in PROPOSAL §10 and the earlier plans' §7. Every claim the audit made is
checked against the code again at the point it is acted on — §10 says which ones did not
survive that. Nothing in the cloned repositories was executed; sizes are line counts.

---

## 1. Where prloop stands

The comparison came back the way round 2's did: more favourable than expected, and more useful
for what it says to keep than for what it says to copy. None of the six projects is better
organised than prloop overall, and two of the three closest to it are cautionary.

| Question | prloop today | What the others have | Verdict |
| --- | --- | --- | --- |
| One run's control flow | `runReview`: one 528-line function, concurrency by promises started early and awaited late | reviewdog: `Run` is 26 lines over a 67-line `runFromResult`, named steps with typed values between them. OCR: four functions of 165–235 lines, state on one struct. PR-Agent: `_run_review` 281 lines, state in 44 `self.*` attributes and a 39-key dict. Kodus: 21 stage classes over one 79-field context, run by a sequential `for` loop | **behind** on length, **ahead** on concurrency — R11 |
| A stage or pipeline type | none | none in reviewdog, OCR, Danger or PR-Agent. Kodus has one: its median `executeStage` is 182 lines and its longest 1,363, the skip/resume/sub-pipeline machinery is never called, and a second pipeline reuses three stages only through `as any` | **keep none** |
| Host seam | `ReviewHost`: 10 methods, two hosts and an in-memory fake | PR-Agent `GitProvider`: 123 methods, five ways to say "not supported", 72 `getattr`/`hasattr` probes from core code. Kodus: 79 methods behind a 1,938-line dispatcher, GitHub's wire shape as the "neutral" comment. reviewdog: a two-method `CommentService` plus optional interfaces a host implements or omits | **ahead**; keep it small — R6 only tidies the edges |
| Azure DevOps adapter | `ado/`: 1,319 lines in 12 files | PR-Agent: one 2,077-line file holding a 1,885-line class. Kodus: a 6,646-line class and a 1,487-line helper that posts threads with no iteration context | **ahead** |
| Model seam | `models/runner.ts`, 866 lines: the HTTP adapter and the retry/throttle/accounting wrappers in one file | Kodus: one entry point enforced by a source scan, one file per concern beside it (retry policy 58 lines, failover, error taxonomy, limiter, usage). PR-Agent: a 3,883-line handler. OCR: `client.go` 1,807 lines with retry in its own files | composition **ahead**, file **too big** — R8 |
| Tool findings | `gates/static.ts`, 1,210 lines, six jobs | reviewdog: one package per step of the data flow (parse, filter, post). Kodus: contract, router and one file per tool, 65–212 lines each | **behind** — R7 |
| Import direction | no cycles; four imports against the grain; one scan, for `ado/` only | Danger runs `madge --circular` in its build. Kodus scans source with an allowlist that may only shrink. PR-Agent and Kodus have cycles nothing checks (34 deferred imports; 349 `forwardRef`) | **behind** on the check — R2 |
| Configuration | one module, every knob declared at its reader, docs pinned by a test | PR-Agent: 325 TOML keys, no schema, 853 `get_settings()` calls. Kodus: 23 env names declared, `process.env` read 295 times in 74 files, one shape declared four times. OCR: a 1,205-line config command, env read in 11 files | **ahead**; leave it (§7) |
| Tests under a refactor | fake servers at the wire, ~2,400 assertions, no runner | PR-Agent: `MagicMock` in 220 files, tests 2.9× the source and coupled to internals. Kodus: `jest.fn()` hosts per test. OCR: 20 fixtures recorded at the commit *before* its own behaviour-preserving extraction, compared after | **ahead**, minus OCR's one idea — R1 |
| Largest modules | 1,210 lines (scripts aside) | PR-Agent: 15 files over 1,000 lines. Kodus: host services up to 9,510. OCR: `agent.go` 2,228 | **ahead** |

**What is worth taking.** Three things, all small. OCR pins a behaviour-preserving change with
fixtures recorded before it. reviewdog's run function is short because each step is a named
function that returns a value, and each host keeps its own shapes inside its own package.
Kodus's model layer is one file per concern, and it guards its seams with source scans.

**What the references argue against.** A stage interface over a shared context bag: the one
project that has it still keeps its logic in thousand-line methods, and its executor is a
sequential loop — it would serialise the two axes prloop runs side by side. A wide host
interface designed ahead of a second host: both projects that have one let the first host's
shapes become the "neutral" ones, and their Azure DevOps adapters paid for it. shippie's lesson
is the same from the other side: its platform interface for hosts nobody had implemented was
deleted.

---

## 2. Wave 0 — nets, before anything moves

**R1. An equivalence record: what prloop renders and sends, byte for byte.** (S)
`npm run check` asserts properties. A refactor can keep every one and still reorder a prompt,
drop a line from a comment, or make one request fewer. `scripts/equivalence.ts record <dir>`
writes a canonical record of everything prloop produces offline — the demo's comments and
`review.html`, the `--config` table, `--help`, and every request the selftest nets send to the
fake Azure DevOps and the fake model endpoint (476 of them: each prompt, each thread body, each
status) — and `compare <before> <after>` names the first byte that differs. Canonical means:
requests sorted (stages run concurrently, so arrival order is not a property of the code), JSON
re-serialised with sorted keys, and exactly three things replaced because they differ on every
run — the fakes' ports, the run id in the lease marker, and the commit ids of the throwaway
repositories the nets create. Two runs of the same tree were confirmed identical under those
three rules before anything else was written. Every item below is held to it.
*Source: OCR's `equivalence_test.go` and `docs/task-runtime-phase-one.md`.*

**R2. The import direction, written down as a table and tested.** (S)
The tree has no import cycles today, by habit. `scripts/selftest-docs.ts` checks one rule (no
pipeline module imports `ado/`) and scans one directory level. Give every directory the list of
directories it may import, check all of it, and list today's exceptions in the test so they can
only shrink: `libs/replay.ts` → `gates/`, `libs/batch.ts` → `ado/`, `publish/` → `gates/`.
R3–R6 empty that list. *Source: Kodus's `no-raw-model-calls.spec.ts`; Danger's `madge` step;
PR-Agent and Kodus as what the absence of one grows into.*

---

## 3. Wave 1 — put modules where the arrows already point

Moves only. Nothing here changes a line of logic.

**R3. Result types to `libs/types.ts`.** (S, type-only)
`AggregateResult` is declared in `gates/aggregate.ts` and read by two `publish/` modules;
`FinderOutput`, `Verdict` and `SkepticOutcome` likewise; `ModelFailure` lives in
`models/runner.ts` and is imported back by `models/opencode.ts`, which `runner.ts` imports —
a cycle in types only. `StaticResult` stays where it is: moving it would drag `ToolFinding`
out of `profiles/`.

**R4. One owner for "unmet", one for the outcome's inputs.** (S)
`unmetCriteria` is a pure function over a `RequirementResult` that lives in a gate, which is
why `publish/publish.ts` imports `gates/requirement.ts` — the only runtime import from
`publish/` into `gates/`. It moves to `libs/criteria.ts`. The inputs of `reviewOutcome` are
derived twice (`orchestrator.ts` for the exit code, `publish/publish.ts` for the status): one
builder in `publish/status.ts`.

**R5. One post-model tail, shared by a live run and a replay.** (S)
`libs/replay.ts` re-implements the orchestrator's partition of candidates (dismissed, already
posted, fresh) and its call into `finalize`. The two are kept in step by hand and by one
end-to-end assertion. Export both steps from `gates/aggregate.ts`, call them from both places,
and move `libs/replay.ts` to `gates/replay.ts`, where its imports already point.
*Source: Kodus's evals reach the same steps by patching a class's private methods.*

**R6. Small relocations.** (S)
`libs/tier.ts` and `libs/suppression.ts` are gate policy and move to `gates/`; `libs/batch.ts`
imports `ado/client` and is the CLI's, so it moves beside `loop.ts`; `renderConventions` leaves
`libs/rules.ts` for `libs/conventions.ts`, beside the type it renders.

---

## 4. Wave 2 — split the modules that do several jobs

Flat sibling files, not subdirectories: the scans in `scripts/selftest-docs.ts` read one level,
and a file is guarded only once it is in the index.

**R7. `gates/static.ts` (1,210 lines) along its six seams.** (S–M)
The checkout check, tool execution, the merge-base baseline, suggested-fix checks, triage and
the rule→category table share four helpers and no state. `gates/workdir.ts`, `toolrun.ts`,
`baseline.ts`, `fixcheck.ts`, `triage.ts`; the category table goes to `profiles/`, beside the
per-tool severity table it mirrors. `gates/static.ts` keeps `runStaticGate` and `StaticResult`.
*Source: reviewdog's package per step; Kodus's analyzers.*

**R8. `models/runner.ts` (866 lines): the adapter leaves, the door stays.** (S)
The OpenAI-compatible adapter (body shaping, SSE assembly, the failure taxonomy) becomes
`models/openai.ts`, beside `models/opencode.ts`. `runner.ts` keeps `createRunner` and the
wrappers every call passes through — retry, throttle, redaction, accounting — so the invariant
"every model call goes through `models/runner.ts`" reads the same and means the same.
*Source: Kodus's `libs/llm`, one file per concern behind one entry.*

**R9. `publish/lifecycle.ts` (530 lines) by job.** (S)
The resume point, stale threads, and the harvest of what humans did to prloop's comments are
three jobs: `publish/resume.ts`, `publish/harvest.ts`, and the stale-thread check stays.

**R10. `libs/shell.ts` (553 lines).** (S, optional)
Spawn planning and process-tree killing are separable from `run`.

---

## 5. Wave 3 — shorten the long functions, in place

**R11. `runReview` as a short schedule over named phases.** (M — the centre of this round)
One 528-line function is the whole control flow. Roughly 160 of those lines are the comments
that say why each step is where it is; they move with their step. The shape, from reviewdog and
OCR and against Kodus: phase functions in the same file that take what they need and *return*
what they produce, over one small run scope (the host, the context, the run directory, the
tier, the timer, and the two lists every phase may append to). `runReview` keeps the order,
every promise start and every `await` — the concurrency stays readable in one place and no
phase can reorder it. No stage interface, no context bag, no second file.
What must not move: each background promise is created before the `await` it overlaps (the
requirement axis before conventions, the posted-fingerprint read before the finders, triage
before anchoring); the order entries are pushed onto the incomplete list (its first entry is
the status headline); the timing keys; the order artifacts are written. Gates export their own
empty result instead of the orchestrator spelling each one out as a literal.

**R12. The other long functions.** (M)
`renderSummary` (258 lines) into section functions, as `renderRequirementSection` already is;
`publish` (271) into harvest, post, resume point and summary; `runSkeptic` (170); and
`runStaticGate` (316), whose twelve accumulators become one tally and whose wrong-checkout
verdicts are pure. Each in its own file, no import changes.

---

## 6. Wave 4 — one copy of each thing

**R13. One owner for fingerprints.** (M)
`sha1` → 12 hex is spelled five times. The recipes move verbatim to one module. They are not
unified: one lowercases and one does not, and the bytes are on live pull requests.

**R14. One layout for `runs/`, one JSONL helper.** (S–M)
The repository path under `runs/` is built in three modules, and the dismissal and outcome
stores are twin load/append implementations.

**R15. One intake policy for both providers.** (S–M)
`ado/intake.ts` and `git/intake.ts` each decide what is skipped and why, with the reasons as
string literals the orchestrator matches. The `ReviewContext` contract becomes code.

**R16. Mechanical duplicates and stale comments.** (S)
The error-message idiom (44 sites), two identical rank comparators, two regex escapers, the
empty-result literals, and seven comments that describe code that moved or no longer exists.

---

## 7. What this plan does not do

- **A stage interface, a pipeline executor, a shared context object.** §1 says why.
- **Neutral thread and status types, or capability flags, on `ReviewHost`.** One host writes.
  When a second one does, add a core-owned type per concept; never an adapter that imitates
  the first host. Unchanged from round 2's departure note on item 24.
- **Splitting `config.ts`, or generating its documentation.** The selftest reads that one file
  to prove every knob is declared, read and documented; the loader must run before the first
  reader; and the order knobs are listed in is the order they are declared. A module that is
  long because it is a list is not the same problem as one that is long because it does six
  things.
- **Re-partitioning `libs/`, or moving the source under `src/`.** `libs/types.ts` alone has 60
  importers, the documents cite paths, and reviewdog keeps its source at the root too. R2's
  table gives `libs/` a rule; R5 and R6 move the four files that break it.
- **A test runner.** PR-Agent's and Kodus's suites are the argument: mocks coupled to
  internals make a structural move expensive. The fake-server nets are what makes this round
  cheap. `node:test` would buy filtering and cost the eight nets their shape.
- **Settings passed as arguments everywhere.** reviewdog and OCR do it and it is right, but 36
  modules import `config.ts`; R11 does it for the phases it touches and no further.
- **Per-run state through `AsyncLocalStorage`.** One review per process makes the remaining
  module state correct, as round 2 decided. It is the cheapest route if that ever changes.
- **Anything under `prompts/`.** `libs/stamp.ts` hashes those files; a moved comment regroups
  every calibrate and bench run.

---

## 8. Order and risk

Wave 0 first, because every later item is checked with it. Wave 1 before wave 2, so the splits
move code that already imports in the right direction. R11 after the splits, so the phases it
names call modules that have their final names. Wave 4 last: it is the only wave where the
bytes on live pull requests are within reach (R13), and the equivalence record covers exactly
those bytes.

**Can change bytes if done wrong, and is checked for it:** R11 (order of the incomplete list,
artifact order), R12 (`publish`, `renderSummary`), R13 (fingerprints).
**Pure moves:** R3–R10. **Additions:** R1, R2.

Every item is one commit, passes `npm run check` on its own, and leaves the equivalence record
identical to the one taken at `446df1f` — except D1–D6, which are the point of changing it.

---

## 9. Defects found by this sweep

Not structure, and not fixed inside a behaviour-preserving commit. Each is to be confirmed
against the code first, fixed in its own commit with a test, and named in the CHANGELOG.

- **D1.** The summary can say "All N acceptance criteria … are implemented" while N counts
  criteria that were demoted to not-verifiable (`publish/format.ts`).
- **D2.** A requirement answer that parses but has no `criteria` array becomes zero verdicts,
  no error, exit 0 (`gates/requirement.ts`); the finder and triage fail closed on that shape.
- **D3.** A file the finders did not see is always blamed on `PRR_MAX_DIFF_CHARS`, also when
  the model's context window was the bound (`orchestrator.ts` `coverageGaps`).
- **D4.** The dismissal store does not dedupe within one batch; the outcome store does
  (`libs/learnings.ts`).
- **D5.** `scripts/local-review.ts review` runs the intake, discards it, and `runReview` runs
  it again.
- **D6.** `scripts/local-review.ts` has neither of `loop.ts`'s cleanups: a crash or Ctrl-C
  leaves its worktree behind.

---

## 10. Where the implementation departs from this plan

Everything not listed here was built as written. Every structural commit (R1–R9, R11–R16)
passed `npm run check` on its own and left the equivalence record identical to the one taken
at the commit that added R1: 8 files, 476 requests, byte for byte.

**Built**

- **R1.** As written. The recorder lives in `scripts/fakes/server.ts` behind
  `SELFTEST_TRAFFIC_FILE`, which only `scripts/equivalence.ts` sets. An independent recorder —
  a preload outside the repository — confirmed that the commit adding R1 itself changed no
  request against `446df1f`.
- **R2.** As written, plus one rule the plan did not list: nothing but `models/runner.ts` may
  import a model adapter (added with R8, when the adapter became importable on its own). The
  exception list is empty as of R6.
- **R3, R4, R5.** As written. No re-exports: every importer reads each name from its new
  module, so a name has one path.
- **R6.** `batch.ts` and `renderConventions` moved. **`libs/tier.ts` and `libs/suppression.ts`
  did not**: `publish/format.ts` calls `describeTier`, so moving it into `gates/` would have
  created the run-time import from `publish/` that R4 had just removed, and `suppression.ts`
  is a pure function over a line of text. The audit's claim here did not survive the check.
- **R7, R8, R9.** As written. `gates/static.ts` 1,210 → 419 lines, `models/runner.ts` 866 →
  180 (the adapter, `models/openai.ts`, is 692), `publish/lifecycle.ts` 530 → 166. Two
  comments under `prompts/` still name `gates/static.ts`; they were left, because editing
  them changes the prompts hash (§7).
- **R11.** `runReview` 528 → 157 lines over thirteen phase functions and one read-only scope.
  The plan said "about 70 lines"; the schedule keeps the comments that explain an *order* (why
  the requirement axis starts first, why triage starts before anchoring), and those are most
  of the difference. Every string literal of the old function is in the new file and no
  others, checked mechanically.
- **R12.** `renderSummary` 258 → 41 lines, `runStaticGate` 316 → 114, `publish` 266 → 161,
  `runSkeptic` 170 → 66, `triageAndConvert` 192 → 42. Each body moved verbatim into functions
  that return their part; each file's string literals were compared before and after.
  `publish` keeps its three early returns, which is most of what is left of it.
- **R13.** Only the digest moved: `hash12` in `libs/hash.ts`, with a test that keeps
  `createHash` out of every other pipeline module. **The recipes did not move**, against the
  plan: what a fingerprint hashes is explained beside the code that owns its inputs, and one
  module holding five unrelated recipes would have separated each from its reason.
- **R14.** As written: `repoDir` in `libs/artifacts.ts`, the reader and the "what is new"
  filter in `libs/jsonl.ts`. The dismissal store still redacts what it appends, on its own.
- **R15.** As written: `classifyChange` and `TOO_LARGE` in `libs/context.ts`.
- **R16.** `errorMessage` (sixty catch sites), one ranking comparator, one `escapeRegExp`,
  and five comments corrected. Not taken: the two git wrappers, the path-separator variants
  beside `normalizePath`, and the `result.json` writer repeated in `loop.ts` — each is two or
  three sites whose differences are deliberate enough to need reading one by one.
- **Not in the plan.** `noUnusedLocals` is on. The splits of wave 2 left eight imports behind
  that nothing reported — the pruning script matched names against comments — and the selftest
  modules had carried 37 more since they were split out of one file. All 45 are gone and the
  compiler refuses the next one.
- **D1–D6.** All six confirmed against the code and fixed, each with a test, in four commits.
  D2 was milder than reported: a missing `criteria` array made every criterion
  "not verifiable", not "zero verdicts" — still exit 0 from a model that had not answered.
  D6 has no test of its own; the cleanup it registers is the one `loop.ts` uses, which the
  interrupt test in the end-to-end net covers.

**Not started**

- **R10** (`libs/shell.ts`, 553 lines) — optional in the plan, and still so: it would move
  spawn planning and the process tree into their own files without shortening `run`, which
  at 178 lines is now the longest function outside `scripts/` and the CLI's `main`.

One commit message is wrong and stays wrong: `101ee7f` says no function outside `scripts/`
and the CLI's `main` is longer than 161 lines. `run` is. The commit after it corrects the
CHANGELOG.

The audit's first candidate — shared selftest fixtures (`mkCtx`, an empty aggregate, one
`tsxCli()`) — was not taken into the plan and was not needed: the moves cost one import line
per test file, done mechanically. It stays a reasonable clean-up of its own.

---

## 11. How far each source was read

Read from source, at the commit named, for layout, the host seam, the control flow of one run,
the model seam, configuration, tests and module sizes: PR-Agent, Kodus AI (the review pipeline,
`libs/platform`, `libs/llm` and the evals; not the rest of the monorepo), reviewdog, OCR,
Danger JS, shippie. Read in outline only: reviewdog's GitLab, Gerrit and Bitbucket services,
Danger's GitLab and Bitbucket platforms. Not readable: shippie's earlier platform interface —
the clone holds one commit, and that commit has already removed it.

Kodus is AGPL-3.0 with an enterprise licence on part of the tree: ideas only, no code.

### Sources

- PR-Agent `a7749ab` (2026-11-16), `pyproject.toml` 0.49.0, MIT — <https://github.com/The-PR-Agent/pr-agent> (`pr_agent/git_providers/git_provider.py`, `azuredevops_provider.py`, `commands/pr_reviewer.py`, `algo/ai_handlers/`, `tests/unittest/test_git_provider_method_contract.py`)
- Kodus AI `89b1c50` (2026-11-16), 2.1.8, AGPL-3.0 + EE — <https://github.com/kodustech/kodus-ai> (`libs/core/infrastructure/pipeline/`, `libs/code-review/pipeline/`, `libs/platform/domain/platformIntegrations/interfaces/code-management.interface.ts`, `libs/llm/`)
- shippie `23e91d0` (2026-07-02), 0.21.2, MIT — <https://github.com/mattzcarey/shippie> (`src/workflows/review.ts`, `docs/flue-migration.md`)
- reviewdog `b03b496` (2026-11-16), after v0.21.3, MIT — <https://github.com/reviewdog/reviewdog> (`reviewdog.go`, `filter/`, `parser/`, `service/github/`)
- Alibaba open-code-review `dd1a7e1` (2026-11-16), Apache-2.0 — <https://github.com/alibaba/open-code-review> (`internal/agent/`, `internal/reviewtask/equivalence_test.go`, `docs/task-runtime-phase-one.md`)
- Danger JS `7254053` (2026-10-26), 14.1.0, MIT — <https://github.com/danger/danger-js> (`source/platforms/platform.ts`, `source/runner/Executor.ts`)
