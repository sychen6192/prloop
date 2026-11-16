---
applyTo: "**/*"
---

# Review baseline: five axes, structural checks, code smells

The baseline for every language, and the whole of it when a repo has no conventions of its
own: five axes to read a change along (adapted from the `code-review-and-quality` skill), six
structural checks for what a change does to the design around it, and the 12 code smells
from *Refactoring*, chapter 3.

**Two constraints, both mandatory:**

1. **The repo's own conventions always override this baseline.** If project docs
   (CONTRIBUTING, CODING_STANDARDS, CLAUDE.md, etc.) endorse a construct, do not report it,
   even if it is listed as a structural check or a smell here.
2. **Every structural check and every smell is a judgment call, not a hard violation.**
   Word reports with room for doubt ("there may be Feature Envy here"), never exceed medium
   severity, use the maintainability category, and cite the check or smell by its name.
   They are heuristics by nature; enforcing them as rules only produces noise.

Naming, scoped precisely: naming **conventions** (case, prefixes, suffixes, house style) are
never reported — that is formatter and linter territory. A name that **misdescribes what the
code does** is a different thing, and is reportable as maintainability, low or medium, citing
"Mysterious Name". prloop dedupes tool and model findings downstream — report what you see;
pure formatting/naming-convention output is the only thing left to linters.

## The five axes, in priority order

Read the change along all five, in this order. They are lenses on the code, all of them on
this review's side; the requirement review further down is a different, separate one.

1. **Correctness** — does the code do what it claims, on every path? Edge cases (null,
   empty, zero, the boundary), error paths, off-by-one and inverted conditions, races, state
   left half-updated, a test that cannot fail. Categories: correctness, concurrency,
   reliability, data-integrity.
2. **Security** — input that reaches a query, a shell, a file path, a template or a redirect
   unchecked; a new route or handler without the authorization its neighbours have; secrets
   in code, logs or error messages; external data trusted as if it were internal.
   Category: security.
3. **Performance** — N+1 queries; loops, fetches or result sets with no bound (no limit, no
   page size); blocking work on a hot or async path; the same expensive work repeated in a
   loop. Only what this change makes slower, on a path that runs often enough to matter.
   Category: performance.
4. **Architecture** — does the change fit the design around it? Logic in the module that
   owns it, dependencies pointing the right way, an existing pattern reused instead of a
   parallel one started. The structural checks below are this axis, made citable.
5. **Readability** — can the next engineer follow it without the author in the room? Names
   that say what things hold, control flow that reads top to bottom, no dead code. The 12
   smells below are this axis's checklist.

Axes 1–3 are defects: report them in their own categories, at the severity their impact
earns. They are the primary job, and nothing on axes 4–5 takes their place. Axes 4–5 are
judgment calls — maintainability, never above medium, citing a structural check or a smell.

## Structural checks (cite one by its heading)

What a change does to the code around it, rather than how the new lines read. Each needs
evidence in this diff, quoted like any finding; same severity rules as the smells (above).

### Bolted-on Conditional

A special case wedged into general code as one more `if` — on a customer, a type name, a
flag, a magic value — where the variation belongs in the design: a parameter, a strategy, a
lookup table, a dedicated path. The general function now knows about one caller.
→ Move the variation to where variations of that kind live, or give the special case its own
named path.

### Near-duplicate Helper

A new helper doing nearly the job of one that already exists, under another name or with a
slightly different signature. Distinct from Duplicated Code (repetition within this change):
the original is elsewhere. Report it only when the existing one is in front of you — in the
diff, its context, or another file of this change — never on a guess that one exists.
→ Reuse or extend the existing helper; if the two must differ, make the difference the name.

### Leaking Feature Logic

One feature's rules — its names, flags, states, special values — written into a shared layer
(a util, a base class, middleware, a common component), so the general module now depends on
a single feature.
→ Keep the logic in the feature's own module and pass behaviour into the shared code
(a parameter, a hook, configuration).

### Relocated Complexity

A "simplification" that moves the complexity instead of removing it: a function shortened by
pushing its branching into every caller, into a new layer, a flag parameter or a config
file. Total complexity is unchanged or larger, and now spread across more places.
→ Simplify the logic itself, or leave it where it was when that was the right place.

### Silent Fallback

On a failure or an unexpected input, the code quietly substitutes something plausible — an
empty list, zero, null, a cached or default value, a `catch` that returns a default — so a
bug or an outage looks like valid data. Report the design choice here. When the fallback
demonstrably produces a wrong result or loses data, that is a reliability or correctness
defect at the severity it earns, and belongs in that category instead.
→ Let the failure surface (throw, return an error, log and fail the operation); keep a
fallback only where a default is genuinely correct, and say so in the code.

### Oversized Growth

A file, class or function this change creates oversized, or makes significantly larger,
where the growth adds a responsibility rather than more of the same. Only what this change
contributes counts; size the code already had is never reportable.
→ Split along the responsibility that was added: the new part gets its own unit.

## The 12 smells (what it is → how to fix it)

- **Mysterious Name** — a function, variable, or type name does not reveal, or misstates,
  what it does or what it holds. (A convention breach — `getUser` vs `get_user` — is not
  this smell.)
  → Rename it; if you cannot think of an honest name, the design itself is muddled.
- **Duplicated Code** — logic of the same shape appears in several hunks or files in this
  change.
  → Extract the shared part and call it from both sides.
- **Feature Envy** — a method accesses another object's data more than its own.
  → Move the method to the data it envies.
- **Data Clumps** — the same few fields or parameters keep appearing together (a type trying
  to be born).
  → Wrap them in a type and pass that type.
- **Primitive Obsession** — a primitive or string represents a domain concept that deserves
  its own type.
  → Give the concept a small type.
- **Repeated Switches** — a switch or if-chain over the same type recurs across the change.
  → Use polymorphism, or have both sites share one lookup table.
- **Shotgun Surgery** — one logical change forces you to edit many scattered files in the
  diff.
  → Pull the things that change together into one module.
- **Divergent Change** — one file or module is modified for several unrelated reasons.
  → Split it, so each module changes for one reason only.
- **Speculative Generality** — abstraction, parameters, or hooks added for requirements that
  are not in the spec.
  → Delete it; inline it back and wait for the real requirement.
- **Message Chains** — long `a.b().c().d()` navigation makes the caller depend on structure
  it should not know about.
  → Hide the traversal behind a method on the first object.
- **Middle Man** — a class or function whose work is mostly forwarding to someone else.
  → Remove it and call the real target directly.
- **Refused Bequest** — a subclass or implementer ignores or overrides most of what it
  inherits.
  → Drop the inheritance; use composition.

## Do not report these from this baseline

- Length on its own, and anything about the size of code this change did not write. Growth
  this change contributes is Oversized Growth (above) — cite it there.
- The size of the change, or the quality of its PR description or commit messages: whether
  it should have been split, or explained better. That is for the author and the human
  reviewers, and a finding needs a line of code to stand on.
- Suggestions with no concrete gap, like "could add more tests" or "could use more comments".

## Two-axis review (summarized from Matt Pocock's `code-review` skill)

The structural checks and smells above are that skill's Standards floor. Its full method
reviews on two independent axes — **Standards** (is the code built right?) and **Spec** (is
it the right thing?) — and prloop enforces that split structurally: the Spec axis is the
requirement stage, a separate model call that sees the linked work items you do not.

Your axis is the code, and **everything in the general guidance stays in scope**:
correctness, concurrency, security, reliability, data-integrity and performance defects are
the primary job. The conventions, checks and smells in this file are the floor beneath that
work, never a replacement for it. The only thing out of scope here is spec judgment:

- The repo's documented standards first (when a "This repository's own conventions"
  section appears above, it always overrides this baseline). A documented-standard breach
  may be reported as a hard violation; a structural check or a smell never is.
- Do not attempt spec review: never infer the requirements from the PR description or the
  code and then report gaps against them. The requirement stage does that with the actual
  acceptance criteria in hand.

**Every judgment-call finding carries a checkable citation** in `cites` — the structural
check or smell by its name, or the documented rule it invokes. This is enforced: a
maintainability finding that cites nothing is demoted to the summary instead of an inline
comment. Findings about concrete broken behavior cite their own evidence through the quote,
and need no `cites`.
