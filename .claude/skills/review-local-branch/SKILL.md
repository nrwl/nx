---
name: review-local-branch
description: >-
  Deep code review of the branch you are standing on, before it becomes a PR. Scope is
  merge-base..working-tree, so it covers commits, staged and unstaged changes together. Runs the
  same review lanes as review-pr — implementation, verification, approach, security — against the
  local checkout through the sandbox CLI, and saves a draft to ~/.nx-branch-reviews/<branch>.md.
  Re-runs are incremental: an unchanged branch is not reviewed again, and new commits or edits are
  reviewed as the diff since the last reviewed commit, reconciled against that review's findings.
  Use when asked to review "this branch", "my changes", or work that is not yet on GitHub.
allowed-tools: Bash(tools/review-sandbox/sandbox *), Bash(git -C *), Bash(git merge-base *), Bash(git diff *), Bash(git status *), Bash(git log *), Bash(git fetch *), Bash(git symbolic-ref *), Bash(git rev-parse *), Bash(awk *), Bash(mkdir -p *), Bash(rm -f /tmp/branch-*), Bash(mv /tmp/*), Bash(ls *), Bash(printf *), Bash(date *), Bash(test *), Bash(echo *), Bash(head *), Bash(tail *), Bash(cat *), Bash(grep *), Bash(wc *), Bash(sed *), Write(~/.nx-branch-reviews/**), Write(/tmp/**), Edit(~/.nx-branch-reviews/**), Edit(/tmp/**), Read, Grep, Glob, Skill, Agent
argument-hint: '[--base <rev>] [--level quick|standard|deep] [--agents a,b,c]'
---

# Review the local branch (review-local-branch)

The sibling of `review-pr`, for work that has not become a PR yet. Same agents, same proof-of-work contract, same calibrations — the only real differences are how scope is discovered and that the code is yours.

**Drafts only.** This skill never commits, never pushes, never edits your working tree.

## Incremental by design

Every run records the commit it reviewed as `head` in the draft. The next run compares `HEAD` against it and takes one of five paths:

| `HEAD` vs last review                              | Path               | Agents run                                       |
| -------------------------------------------------- | ------------------ | ------------------------------------------------ |
| Same commit, clean tree, every agent already ran   | `ALREADY_REVIEWED` | none; the draft is untouched                     |
| Same commit, clean tree, some agents never ran     | top-up             | only the missing agents, on the full diff        |
| Descends from it, or has uncommitted edits on it   | incremental        | the requested agents, on `git diff <prior head>` |
| Does not descend from it (rebase, amend, reset)    | full re-review     | the requested agents, on the full diff           |
| No draft, or a draft from another pipeline version | fresh              | the requested agents, on the full diff           |

So ten runs over eight commits run agents eight times, and each of those sees only what changed since the run before. Findings carry forward through the draft's history, and Step 6 reconciles them into Addressed / Still concerning / New the same way `review-pr` Step 5b does. A full re-review after a rebase still carries the prior findings; it just cannot narrow the diff, because the old commit is no longer in the branch's history.

## Trust model — what the sandbox is and is not here

`review-pr` puts an untrusted PR in a container because the code is a stranger's. Here the code is **yours**, already on your disk, and there is nothing to isolate it from. Be honest about that rather than implying a boundary that does not exist:

- `sandbox start --local` registers your checkout with **no isolation**. `sandbox doctor` will say so.
- What it still buys is **uniformity**: the agents speak only the CLI, so the same definitions work in both skills with no transport branch and no fallback path to fall down.
- What it also buys is a **guardrail on your branch**. A local sandbox is `exec=screened`: commands that obviously write — `git checkout`, `rm`, `pnpm install`, `>` redirects — are rejected, so a review cannot mutate the thing it was asked to review. It is a guardrail, not a security boundary.
- `sandbox worktree` still works. It cuts a peer worktree **outside the repo**, under `~/.nx-sandboxes/worktrees/<id>-<agent>`, so an agent proving a test can fail never touches your files or your branch — the only thing it writes into your repo is the `.git/worktrees` registration, which `sandbox stop` removes.
- That worktree carries your **uncommitted work**, not just the last commit. `git worktree add … HEAD` would check out the committed state, which is not what is under review here; the CLI applies `git diff HEAD` on top so the tree matches the diff the agents were given. Untracked files stay out, exactly as they do from the diff.
- It is installed on creation, which on this repo is minutes rather than seconds. That cost is why agents are told to reach for one only when static reading genuinely cannot settle the question — not as a matter of course.

If you want an agent to run the repo's own build or test commands, start with `--allow-exec` and say so in the charter. No screen can contain those anyway — `node -e` is arbitrary code by construction.

## Step 1: Establish scope

```bash
ROOT=$(git rev-parse --show-toplevel)
BRANCH=$(git rev-parse --abbrev-ref HEAD)
SLUG=$(printf '%s' "$BRANCH" | sed 's#[/ ]#-#g')

# Refresh the base so "is this net-new?" is answered against the real master,
# not a fork point that is weeks stale.
git fetch -q origin master

BASE=${ARG_BASE:-$(git merge-base origin/master HEAD)}
test -n "$BASE" || { echo "FATAL: no merge base with origin/master"; exit 1; }
```

`--base <rev>` overrides. Use it when the branch is stacked on another branch rather than on master — a merge-base against `origin/master` would then pull the parent branch's work into scope and the review would spend itself on code you did not write.

**Refuse to run on the default branch.** If `$BRANCH` is `master`, there is no branch to review: `merge-base origin/master HEAD` is `HEAD`, the diff is empty, and every agent gets an empty scope. Say so and stop.

```bash
# A previous run's leftovers would otherwise be read as this run's. Later steps gate on
# variables, never on these files existing, but clearing them is the second defense.
rm -f /tmp/branch-$SLUG.diff /tmp/branch-$SLUG.files /tmp/branch-$SLUG.incremental.diff \
  /tmp/branch-$SLUG.review-context.md /tmp/branch-$SLUG.review-charter.md \
  /tmp/branch-$SLUG.line /tmp/branch-$SLUG.evidence

HEAD_SHA=$(git rev-parse HEAD)
DIRTY=false
test -z "$(git status --porcelain --untracked-files=no)" || DIRTY=true

# Everything you would push: commits + staged + unstaged, in one surface.
git diff "$BASE" > /tmp/branch-$SLUG.diff.tmp \
  || { echo "FATAL: git diff failed"; exit 1; }
test -s /tmp/branch-$SLUG.diff.tmp \
  || { echo "FATAL: empty diff — nothing to review against $BASE"; exit 1; }
mv /tmp/branch-$SLUG.diff.tmp /tmp/branch-$SLUG.diff

git diff --name-only "$BASE" > /tmp/branch-$SLUG.files

# `|| true` is required, not defensive: grep exits 1 when nothing matches, so on a
# clean tree this pipeline fails, and under `set -e` in bash it aborts the block
# before the sandbox is ever started. Verified — zsh does not abort here and bash
# does, so the failure only shows up in some shells.
{ git status --porcelain | grep '^??' | sed 's/^?? //' || true; } > /tmp/branch-$SLUG.untracked
```

Write-then-verify-then-move, for the same reason `review-pr` does it: a bare `>` truncates the target before `git` runs, so a failure leaves a 0-byte file that every agent is then told is the complete diff.

**`git diff $BASE` is deliberately two-dot-with-working-tree.** It compares the base commit against your _working tree_, which is what "everything I would push" means — commits, staged, and unstaged together. Do not "fix" it to `$BASE...HEAD`: that drops staged and unstaged work, which on a branch mid-edit is usually the part most worth reviewing.

**Untracked files cannot appear in a diff.** A new file that was never `git add`ed is invisible to `git diff` at any syntax, and mutating the index to make it visible is not this skill's business. So they are collected separately and reported:

- If `/tmp/branch-$SLUG.untracked` is non-empty, list those paths in the draft under `## Not reviewed` and say plainly that no agent saw them. A new file is exactly where a whole unreviewed feature hides, so this warning is load-bearing rather than a formality.
- Ignore the usual noise (`node_modules`, `dist`, `.nx`) — they are gitignored and will not appear here anyway.

## Step 1.5: Decide what this run reviews

Read `$TRIAGE_DIR/$SLUG.md` if it exists (default `~/.nx-branch-reviews`) and take from its frontmatter `attempt`, `head`, `dirty`, `pipeline_version` and `agents_run`. Call them `PRIOR_*`. Resolve the requested agent set from `--level` / `--agents` first (Step 4's table), so the checks below can compare against it. Then take the first row that matches:

1. **No draft** → fresh review, `ATTEMPT=1`.
2. **Unusable prior** → fresh review, `ATTEMPT=PRIOR_ATTEMPT+1`, old draft kept as history. This covers a `PRIOR_PIPELINE_VERSION` other than the current one, and a `failed` draft with no findings in `## Review draft`.
3. **`HEAD_SHA == PRIOR_HEAD`, `DIRTY` and `PRIOR_DIRTY` both false**, and every requested agent is in `PRIOR_AGENTS_RUN` → print `ALREADY_REVIEWED <draft path>` and stop. Do not start the sandbox, do not touch the draft. If `/tmp/branch-$SLUG.untracked` is non-empty, list those paths, because they are still unreviewed. To force a re-review, delete the draft or say so in the session.
4. **Same as 3, but some requested agents are missing from `PRIOR_AGENTS_RUN`** → **top-up**. Dispatch only the missing agents, on the full diff, since none of them has seen any of it. Same `ATTEMPT`; Step 6 merges their findings into the existing draft.
5. **`git merge-base --is-ancestor "$PRIOR_HEAD" HEAD` succeeds** → **incremental**, `ATTEMPT=PRIOR_ATTEMPT+1`, `HAS_PRIOR_CONTEXT=true`:

   ```bash
   git diff "$PRIOR_HEAD" > /tmp/branch-$SLUG.incremental.diff \
     || { echo "FATAL: failed to build incremental diff"; exit 1; }
   ```

   Like the full diff, this runs to the working tree, so it holds the commits since the last review plus whatever is uncommitted now. If the last review ran on a dirty tree, edits that were uncommitted then show up here again. That re-reviews a little, which is cheaper than tracking them. If the delta is empty (the last review was dirty and those edits were since discarded), there is nothing new: record the attempt in Step 6 with "no change since last review" and run no agents.

6. **Otherwise** → **full re-review**, `ATTEMPT=PRIOR_ATTEMPT+1`, `HAS_PRIOR_CONTEXT=true`. The prior head is not in this branch's history, because of a rebase, an amend, or a reset. Every agent gets the full diff, and the prior findings still carry forward so Step 6 can reconcile them.

**Who gets the delta.** On the incremental path, an agent gets the incremental diff only if it is in `PRIOR_AGENTS_RUN`, meaning it reviewed the prior head and the delta completes its picture. A requested agent that did not run last time gets the full diff, because it has a gap the delta does not cover.

### Write the carry-forward

Whenever `HAS_PRIOR_CONTEXT=true`, write `/tmp/branch-$SLUG.review-context.md` in the shape `review-pr` Step 4 item 4 specifies, under ~80 lines: open items you re-checked at `HEAD`, already-fixed items, settled maintainer calls, and a pointer to the delta. On a full re-review, say in place of the pointer that the branch was rewritten and the full diff is under review. Read the whole draft including `## Prior reviews` for this, but give the agents only the distilled file. The distillation rules there apply unchanged.

## Step 2: Start the sandbox

```bash
SANDBOX=$(tools/review-sandbox/sandbox start --local "$ROOT" --base "$BASE" | head -1)

# Read-only view for the lanes that must not run anything.
READONLY_SANDBOX=$(tools/review-sandbox/sandbox view "$SANDBOX" --exec none | head -1)
```

`--base "$BASE"` is what makes `sandbox read <id> <path> --ref base` work: it resolves to `git show $BASE:<path>` in your own checkout, so "was this already true before my branch?" is answerable with no second worktree and no second clone.

## Step 3: Write the charter

Same shape as `review-pr` Step 5, minus everything the agents already carry. Write it to `/tmp/branch-$SLUG.review-charter.md`:

```markdown
# Review charter

## Toolchain

This is the maintainer's own checkout, already installed. Do not install anything.

If a check must mutate source, run `sandbox worktree <SANDBOX> <your-agent-name> head`. It cuts a
peer worktree outside the repo that already carries the uncommitted work under review, so you may
mutate it freely. Never edit the checkout itself — it is the maintainer's live branch.

## What is under review

Branch `<BRANCH>`, diffed against `<BASE>` (<SHORT_SHA>, <SUBJECT>). The diff covers committed,
staged and unstaged changes together — this is everything that would be pushed.

<ON THE INCREMENTAL PATH, ADD:> This is attempt <ATTEMPT>. Earlier attempts reviewed this branch
up to commit <PRIOR_HEAD_SHORT>. Your dispatch prompt says whether your review target is the
delta since then or the full diff.

<IF untracked files exist:> <N> untracked files are NOT in the diff and are NOT under review:
<list them>. Do not report findings about them; do not assume they are absent from the design.

## The problem being solved

<OMIT unless the user stated one, or a linked ticket/issue is known. Do not invent one from the
diff — a review that infers intent from the change cannot then judge the change against it.>

## Orientation — where this change sits

<Same rules as review-pr: call sites and base behavior in, rationale and conclusions out. Keep it to
~15 lines. Use `sandbox grep <SANDBOX> <symbol> packages` for call sites and
`sandbox read <SANDBOX> <path> --ref base` for base behavior.>

## What to report

Report **critical** and **important** findings, plus **strengths**. Concrete, actionable
nice-to-haves may go in a terse **Suggestions** list. When you endorse a debatable design decision,
say so in a **Maintainer calls** line rather than folding it into an endorsement.

A defect that reproduces unchanged at `--ref base` does not block this branch, but report it under
**Pre-existing** — one line per defect, no cap, naming the base line that proves it predates the
work. That list is what follow-up tickets get filed from; dropping it loses work nobody else is
positioned to redo.

Your own definition carries the calibrations that bind your dimension, and the proof-of-work
contract. Both still apply.
```

**This is pre-PR review, so the bar moves one notch toward candor.** In `review-pr` a rework request costs a contributor a round-trip, which is why its agents are told to endorse when torn. Here the author is the person reading the draft, and nothing has been published yet — a `BETTER_ALTERNATIVE_EXISTS` costs a rebase, not someone's afternoon. Say this in the charter so `alternative-approach` calibrates to it.

## Step 4: Dispatch

Levels are cumulative. Default is `standard`.

| Level                  | Adds                                                                             | Total |
| ---------------------- | -------------------------------------------------------------------------------- | ----- |
| `quick`                | `implementation-reviewer`                                                        | 1     |
| `standard` _(default)_ | `verification-reviewer`, `alternative-approach`, `security-reviewer`             | 4     |
| `deep`                 | `comment-analyzer`, `docs-reviewer`, `performance-analyzer`, `security-analyzer` | 8     |

`--agents a,b,c` selects explicitly and ignores levels entirely.

`deep` adds the four single-dimension specialists. They overlap the lanes by design — a lane covers that dimension in one pass among several, and the specialist gives it a whole pass. Reach for `deep` on a change that is dense in one of those dimensions, not as a default.

`reproduce-verifier` is not in any level. It needs a linked issue with a runnable reproduction, which a local branch usually has not got. Add it with `--agents` when the branch does fix a filed issue, and pass the issue number in its prompt.

Dispatch only the agents Step 1.5 selected. Each one's `<EVIDENCE_FILE>` follows `review-pr`'s "Choose the EVIDENCE surface" rule: the incremental diff when the agent was given the delta and the delta is at least 40 lines; otherwise `/tmp/branch-<SLUG>.diff`. Below 40 lines the far-half retry has no room, so a small delta is still the focus, named in the context file, but the proof is checked against the full diff.

Dispatch each with the prompt shape from `review-pr` Step 5, changing only the inputs:

```
Agent(
  subagent_type="<AGENT>",
  description="<AGENT> review of branch <BRANCH>",
  prompt="""
Review the local branch <BRANCH>.

SCOPE — review exactly these changes. Do NOT run `git status` or `git diff` to discover scope:
the diff below is authoritative and already covers commits, staged and unstaged work.

- REVIEW TARGET: <EVIDENCE_FILE>  (host file — read it with `Read`; this is what you review)
<ONLY IF <EVIDENCE_FILE> is the incremental diff, ADD:>
- FULL DIFF (reference only): /tmp/branch-<SLUG>.diff, the whole branch against its base. Consult
  it for context around a delta hunk; do NOT review it end to end. Earlier attempts already did.
- CHANGED FILES: /tmp/branch-<SLUG>.files  (host file — one path per line; `Read` it)
- SANDBOX: <SANDBOX>  (the checkout under review; reach it only with `tools/review-sandbox/sandbox`)
- BASE_REF: <BASE>  (read base state with `sandbox read <SANDBOX> <path> --ref base`)

Read /tmp/branch-<SLUG>.review-charter.md (host file) FIRST. It carries this run's scope, what is
NOT under review, and orientation around the diff. Your own definition carries the reading protocol
and the calibrations.

REQUIRED — open your report with the three proof-of-work lines your definition specifies, with
<EVIDENCE_FILE> as the file the line number refers to. A report without a verifying pair is
discarded and the agent recorded as failed — including one that found no issues.
<ONLY IF Step 1.5 set HAS_PRIOR_CONTEXT=true, ADD:>
Also read /tmp/branch-<SLUG>.review-context.md, a distilled carry-forward from earlier reviews of
this branch: what is still open, what was already fixed, and which trade-offs are settled. Its open
items were re-checked by the caller; cite their status rather than re-deriving it. Absence from it
does not mean something is fine.
"""
)
```

Give `$READONLY_SANDBOX` to `alternative-approach`, `comment-analyzer`, `docs-reviewer`, `performance-analyzer` and `security-analyzer` — all read-only analysts. Give `$SANDBOX` to the lanes that may need to run a check.

## Step 5: Verify each agent actually reviewed something

**Use `review-pr`'s verification block exactly** — the section "Verify each agent actually reviewed something", including the single-`verdict` shell gate, with each agent's own `<EVIDENCE_FILE>` from Step 4 and `/tmp/branch-$SLUG.line` / `.evidence` as the `Write`-tool scratch files.

Do not re-derive that block here. Every element in it closes a specific hole that a real review of this pipeline actually hit — the integer gate in front of `sed` alone has stopped host RCE three separate times — and a second copy of security-critical shell is a second copy to keep correct. Read it, don't reimplement it.

The retry rule carries over unchanged: on a failure, re-dispatch **once**, demanding a line in the far half of the file, and never paste diff content into the retry prompt.

## Step 6: Trim, reconcile and write the draft

Apply the same trim as `review-pr` Step 7: drop anything matching the **Nx-specific calibration** list, keep critical and important, fold endorsements into Strengths.

Whenever `HAS_PRIOR_CONTEXT=true`, reconcile against the prior draft yourself, exactly as `review-pr` Step 5b does. Each prior Critical/Important finding goes under **Addressed since last review** or **Still concerning**, and each finding from this run that no prior attempt raised goes under **New concerns**. A prior finding no agent mentioned this round is not resolved by silence: check it at `HEAD` and place it yourself. On the top-up path, merge the new agents' findings into the current `## Review draft` instead, with no new attempt.

Write to `$TRIAGE_DIR/<SLUG>.md`, default `~/.nx-branch-reviews` — outside the repo, so `git clean` never touches drafts and the history survives a rebase. When the file exists, preserve its history the way `review-pr` Step 8 does: move the old `## Review draft` to the top of `## Prior reviews` under `### attempt <N-1> — head=<PRIOR_HEAD_SHORT> — <PRIOR_DATE>`, carry `## Failures` and any other section forward, and write the new body as `## Review draft`. History is never capped; only the agents' context file is distilled.

```markdown
---
branch: <BRANCH>
base: <BASE>
head: <HEAD_SHA>
dirty: <true if staged or unstaged changes were included>
attempt: <ATTEMPT>
level: <quick|standard|deep|explicit>
agents_run: <comma-separated>
pipeline_version: 9
reviewed_at: <ISO8601>
verdict: <clean|concerns|failed>
---
```

`agents_run` lists the agents that have reviewed everything up to `head`. On the incremental, full and fresh paths it is this run's agent set. On a top-up it is the union with the prior list. On a no-change attempt it carries the prior list over unchanged. An agent that failed its EVIDENCE check is left out, so the next run gives it the full diff.

Bump `pipeline_version` whenever the review criteria change materially, the same rule as `review-pr`. A draft from another version is reviewed fresh rather than incrementally.

`dirty: true` blocks `ALREADY_REVIEWED` on the next run, because uncommitted edits have no SHA to compare. That run takes the incremental path instead, and `git diff <prior head>` tells it what changed.

Sections: `## Summary`, when `HAS_PRIOR_CONTEXT=true` `## Addressed since last review`, `## Still concerning` and `## New concerns` in place of `## Critical` / `## Important` (tag each bullet with its tier), otherwise `## Critical`, `## Important`; then `## Maintainer calls`, `## Persona check` (follows the `review-pr` rule when `verification-reviewer` or `docs-reviewer` ran; omit otherwise, or when no docs page changed), `## Suggestions`, `## Pre-existing` (defects that reproduce at base — follow-up material, never blocking; omit when empty), `## Strengths`, `## Not reviewed` (untracked files), `## Failures` (agents whose EVIDENCE never verified), `## Prior reviews`.

## Step 7: Clean up, then offer the rest

```bash
tools/review-sandbox/sandbox stop "$SANDBOX"    # also drops the read-only view
```

Then **name the agents that did not run** and offer to dispatch them against the same diff:

> Ran: implementation, verification, approach, security (`standard`).
> Not run: comment-analyzer, docs-reviewer, performance-analyzer, security-analyzer. Want any?

Accepting reruns the skill with `--agents`, which takes Step 1.5's top-up path against the same tree. Only the new agents run, and their findings merge into the existing draft.

## What this skill deliberately does not do

- **No close-without-merge check.** Supersession and abandonment are PR concepts; there is no PR.
- **No Polygraph session check.** That step exists to explain why a _contributor_ did something. You are the author.
- **No `gh` calls at all.** Nothing here is on GitHub yet, which is the point.
