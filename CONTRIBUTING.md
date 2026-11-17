# Contributing

Read [CLAUDE.md](./CLAUDE.md) first — it is the map of the code, and its **load-bearing
invariants** section lists the things that are bugs when violated, not style preferences:
models never emit line numbers, the control loop is deterministic TypeScript, the skeptic's
asymmetries (lowers only, fails open) and anchoring's (fails closed), the two axes staying
blind to each other, config SSOT, one runtime dependency. They are not repeated here so that
there is one copy to keep true. [PROPOSAL.md](./PROPOSAL.md) §10 lists options already
rejected, with reasons.

## Before every commit

```bash
npm run check     # typecheck + every offline selftest
```

No test needs ADO credentials or a model endpoint; everything is offline. Several nets run, and
they fail for different reasons:

- `scripts/selftest.ts` — anchoring and the pipeline's pure halves, one module per area under
  `scripts/selftest/` (anchoring, finder, skeptic, aggregate, requirement, static, rules,
  publish, models, security, config, measure). Name areas to run a subset:
  `npx tsx scripts/selftest.ts anchoring`. If you touched `libs/diff.ts` or
  `anchoring/locate.ts`, a failure in `anchoring` is a comment landing on the wrong line in
  production.
- `scripts/selftest-stream.ts` — SSE assembly and the failure taxonomy around it.
- `scripts/selftest-runner.ts` — the HTTP model transport, against a fake OpenAI-compatible
  endpoint: which failures earn a retry, the buffered fallback sticking for the rest of a run,
  the per-call deadline, and token accounting.
- `scripts/selftest-publish.ts` — what `publish()` actually WRITES to a PR, against a fake
  Azure DevOps: the summary edited rather than duplicated, dedupe by fingerprint and by
  position, a failed post that must not read as a clean review, and a dry run writing nothing.
- `scripts/selftest-ado.ts` — intake's edges: paged changes, the Task → parent PBI walk-up,
  and conventions (a sign-in page served with a 200, a 401 that must be reported).
- `scripts/selftest-cli.ts` — the argument grammar and the exit code, which is the only part
  of a run CI reads.
- `scripts/selftest-e2e.ts` — one pull request reviewed twice, a full review and then
  `--since auto` on the next push, through every stage against a fake Azure DevOps and a fake
  model that answers only from what its prompt shows; a local branch through
  `local-review.ts review` with nothing posted; and a benchmark through `bench.ts` — run twice,
  scored by line and by a judge, compared, and refused a second configuration. The place a
  defect between two stages shows up: what the PR ends up carrying, not what one module
  returned.
- `scripts/selftest-docs.ts` — the claims the documentation makes about the code (an undefined
  symbol in the README's model-call arithmetic, a Node version pinned in two places that
  disagree, a link to a path that was renamed, a selftest nobody runs). A doc that has quietly
  stopped being true is the one failure nothing else notices.

The runner, publish, ADO and end-to-end nets drive the real code against fake servers in `scripts/fakes/`,
built from `node:http` and plain objects — test infrastructure, never a dependency. If you add
one: bind port 0, never a fixed port, and close the server in a `finally`. A test of a pure
function goes in the area module it belongs to; a new area is a file in `scripts/selftest/`
and one line in `selftest.ts`'s list. A new net is a new `scripts/selftest-*.ts` wired into
`npm run check` (`selftest-docs.ts` fails if you forget). Every net takes `check`, `eq`,
`section`, `skip`, `capture` and `report` from `scripts/selftest/harness.ts`.

There is no build step. `tsx` runs the TypeScript directly and `tsc --noEmit` is typecheck
only, so nothing is compiled and nothing is published.

## Adding a knob: three places or none

Every setting is a `PRR_*` env var and lives in exactly three places:

1. read once in `config.ts`, by the reader that declares it — its kind, its section and a
   one-line description (nowhere else: a knob read elsewhere has no provenance, no `--config`
   row and no typo warning),
2. documented in `.env.example`,
3. listed in the README settings table.

`KNOWN_KEYS` is built from the declarations, so there is no second list to forget — the
knob that used to be read and never registered, and so did nothing while warning the user it
was unknown, cannot be written any more. `scripts/selftest.ts` fails if either document is
missing a knob, or names one that does not exist.

## A change that should change nothing

A refactor passes `npm run check` and can still reorder a prompt or drop a line from a comment:
the nets assert properties, not bytes. Record the bytes on both sides and compare them:

```bash
npx tsx scripts/equivalence.ts record /tmp/before    # at the commit you started from
npx tsx scripts/equivalence.ts record /tmp/after     # with your change
npx tsx scripts/equivalence.ts compare /tmp/before /tmp/after
```

It covers what prloop renders offline and every request the nets send to the fakes. "Identical"
is the claim a structural pull request should make, with the file count it printed.

## Comments

Comments explain **why** — the failure that motivated the code — not what the code does. Most
comments in this repo name a specific incident (a 504 from a gateway idle timeout, a key
echoed back inside a 401 body, a duplicate line anchored by guess). Match that.

Name failures precisely: transport errors, truncation, empty responses and unparseable output
are four different problems with four different fixes. Never collapse them into "failed".

## Running a review without ADO

Two git branches through the identical diff and anchoring path — no credentials, no PR:

```bash
npx tsx scripts/local-review.ts review <repo> <base> <head> [--criteria <file.md>]   # real models, dry run
npx tsx scripts/local-review.ts prompt <repo> <base> <head> [out.md]
npx tsx scripts/local-review.ts anchor <repo> <base> <head> <findings.json>
npx tsx scripts/demo.ts        # render comments from fake data, no network at all
```

`npx tsx scripts/doctor.ts '<PR URL>' --smoke` is the preflight when you *do* have an endpoint.

## When a review result is wrong

Start in `runs/<org>/<project>/<repo>/pr-<id>/iter-<N>-<ts>/`, not in the code. It holds the
exact prompts, each model's raw output (kept on failure too, which is when it matters), the
per-finding skeptic verdicts, and the anchoring outcome for everything — **including what was
rejected and why**. `run.log`, `calls.jsonl` (one line per model attempt) and `result.json`
make a run readable on its own. Bring those excerpts to the issue; the bug template asks for
them because the answer is almost always in there.

## Pull requests

Small and single-purpose. Say which invariant the change touches, if any, and paste the
`npm run check` counts. The PR template covers the rest.
