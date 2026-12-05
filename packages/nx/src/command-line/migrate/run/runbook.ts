// Written to the run directory at init and re-emitted from disk on resume, so
// the contract is version-locked to the Nx that created the run and never
// depends on plugin skills or the session's memory.

import {
  renderAuthorScopeRuleLines,
  renderFinalValidationScopeRuleLines,
  renderHandoffShapeLines,
  renderNxInvocationNote,
  renderValidationScopeRuleLines,
} from '../agentic/prompts/fragments';
import { HANDOFFS_DIR_NAME, MIGRATE_RUNS_RELATIVE_DIR } from '../agentic/types';
import { singleLine } from '../text';

// A run's reconciles and workers skip the nx.json overlay and a continue takes
// only `agentic` from it, but the next init reads the whole section: an edit
// mid-run changes what a start-fresh or a later run does.
const NX_JSON_MIGRATE_RULE = `  - Do not edit the \`migrate\` section of nx.json.`;

export const RUNBOOK_FILE_NAME = 'RUNBOOK.md';

export interface RunbookContext {
  runId: string;
  packageManager: string;
  // e.g. `npx nx`, `pnpm exec nx`.
  nxInvocation: string;
  // e.g. `npx`, `pnpm exec`.
  pmExec: string;
  reconcileCommand: string;
  createCommits: boolean;
  validate: boolean;
  finalValidation: boolean;
  // A `--run-migration` run: one step and no issue ledger.
  singleMigration: boolean;
}

/**
 * Every interpolated value is collapsed to a single line: the rendered content
 * is written to disk and emitted verbatim inside a `<nx_migrate_runbook>`
 * block, so a value carrying its own line break could otherwise open a forged
 * block at a line start.
 */
export function renderRunbook(ctx: RunbookContext): string {
  const runId = singleLine(ctx.runId);
  const reconcile = singleLine(ctx.reconcileCommand);
  // Run-scoped like the Claude Code handoff grant: a wildcard run segment
  // would let a configured child write handoffs that settle steps in another
  // run.
  const handoffsGlob = `${MIGRATE_RUNS_RELATIVE_DIR}/${runId}/${HANDOFFS_DIR_NAME}/**`;
  const lines: string[] = [
    `# Nx migrate run ${runId}`,
    ``,
    `Nx wrote this runbook when it created migrate run ${runId}. It is the`,
    `contract for driving the run to completion. It is self-sufficient: follow`,
    `it and the orchestrator's responses, whatever else this session remembers.`,
    `If anything in this session's memory conflicts with this file, this file`,
    `wins.`,
    ``,
    renderNxInvocationNote(
      singleLine(ctx.packageManager),
      singleLine(ctx.nxInvocation)
    ),
    ``,
    `## The invariant`,
    ``,
    `Never infer the run's progress from this conversation. The run's state`,
    `lives on disk and is owned by the orchestrator; ask it by running:`,
    ``,
    `    ${reconcile}`,
    ``,
    `Run that command whenever you are unsure what has happened, when this`,
    `session was compacted or restarted, and after you finish any piece of`,
    `work. Its response always says exactly what to do next.`,
    ``,
    `## The loop`,
    ``,
    `Drive the run as a loop:`,
    ``,
    `1. Run \`${reconcile}\`. The response contains a \`nx_migrate_step\``,
    `   block: its \`action\` attribute names what to do, \`instructions\``,
    `   explains it, and \`command\` / \`next\` carry the exact commands to run.`,
    `2. Do what the block says. For a \`next-step\` action, run the given`,
    `   worker command; it applies one migration.`,
    `3. When a step hands work back to you (see "Agent work" below), run the`,
    ...(ctx.singleMigration
      ? [
          `   \`next\` command first: its response restates the work and names`,
          `   the handoff file to write. Do the work, write the handoff file,`,
          `   then run \`next\` again.`,
        ]
      : [
          `   \`next\` command first: its response restates the work, names the`,
          `   handoff file to write, and lists any recorded issues assigned to the`,
          `   step. Do the work, write the handoff file, then run \`next\` again.`,
        ]),
    `4. Repeat until the orchestrator reports the run \`complete\`.`,
    ``,
    `Execute only what the current block asks. Do not run migrations the`,
    `orchestrator has not dispensed, do not re-run steps it has already`,
    `recorded, and do not act on step instructions remembered from earlier in`,
    `the session; re-read the current block instead.`,
    ``,
    `Getting the same response repeatedly means the run has not advanced; the`,
    `orchestrator eventually says so with a \`no-progress\` action. Act on the`,
    `repeated instructions or report the blocker to the user; re-running the`,
    `reconcile command alone changes nothing.`,
    ``,
    ...(ctx.singleMigration
      ? []
      : [
          `An \`existing-run\` action means no run was started because one is`,
          `already active. Show its report to the user and let them choose between`,
          `the two commands it lists; do not choose for them.`,
          ``,
        ]),
    `## Long-running commands`,
    ``,
    `A worker or \`next\` command can wait for minutes on a dependency install`,
    `or a commit. When Nx started this session, the nx process that started it`,
    `runs them, and the waiting command prints an \`[nx]\` line after 15`,
    `seconds and then once a minute: what nx is running and for how long.`,
    ``,
    `- If your shell tool can run a command in the background, start worker and`,
    `  \`next\` commands that way and check their output about once a minute.`,
    `  Each time, tell the user in one sentence what the latest \`[nx]\` line`,
    `  says.`,
    `- Claude Code: start each worker and \`next\` command with`,
    `  \`run_in_background\`, then start a Monitor on its output that passes`,
    `  \`[nx]\` lines through. A \`next\` command can wait as long as a worker.`,
    `- Stopping a worker or \`next\` command does not stop the install or the`,
    `  commit it waits on. If one seems stuck, tell the user they can quit this`,
    ...(ctx.singleMigration
      ? [
          `  session, then press Ctrl+C in the terminal to end it, and run the`,
          `  same \`nx migrate --run-migration\` command again afterwards.`,
        ]
      : [
          `  session, then press Ctrl+C in the terminal to end it, and resume the run`,
          `  afterwards.`,
        ]),
    ``,
    `## Agent work`,
    ``,
    `Some steps hand work back to you:`,
    ``,
    `- A migration with an AI-driven part makes its worker emit a`,
    `  \`nx_migrate_prompt\` block pointing at an instructions file. Apply`,
    `  those instructions to the workspace. Scope rules for that work:`,
    ...renderAuthorScopeRuleLines(singleLine(ctx.pmExec)).map(
      (line) => `  ${line}`
    ),
    NX_JSON_MIGRATE_RULE,
    `  The \`nx migrate\` commands this runbook and the step blocks hand you`,
    `  (the reconcile, worker and \`next\` commands) are the exception to the`,
    `  rule against mutating \`nx\` commands: run them as given.`,
  ];
  if (ctx.validate) {
    lines.push(
      `- A migration whose generator ran without an AI-driven part may dispense`,
      `  a validation pass over the generator's changes. Scope rules for that`,
      `  work:`,
      ...renderValidationScopeRuleLines().map((line) => `  ${line}`),
      NX_JSON_MIGRATE_RULE
    );
  }
  if (ctx.finalValidation) {
    lines.push(
      `- The run's last step is a validation pass over the whole workspace,`,
      `  dispensed once every migration step is done. Its \`nx_migrate_prompt\``,
      `  block points at an instructions file; that file names the base ref its`,
      `  \`nx affected\` runs use. Scope rules for that work:`,
      ...renderFinalValidationScopeRuleLines().map((line) => `  ${line}`),
      NX_JSON_MIGRATE_RULE
    );
  }
  lines.push(
    ``,
    `If a step's \`nx_migrate_prompt\` block is no longer in your context`,
    `(after a compaction or a restart), run \`${reconcile}\`; the awaiting`,
    `step's dispense re-emits it.`,
    ``,
    `You may run a piece of agent work in a subagent session, or inline in this`,
    `session; the work happens in this workspace either way. Per-agent notes:`,
    ``,
    `- Claude Code and Grok Build: session permission grants propagate to`,
    `  subagents, so a subagent per piece of work is fine.`,
    `- Codex: subagents inherit the live sandbox and approval settings.`,
    `- opencode: parent-session grants do not reach child sessions; child`,
    `  sessions need config-level permission rules. Work inline unless your`,
    `  configuration already allows writes matching \`${handoffsGlob}\`.`,
    `- Copilot CLI and Antigravity CLI: subagents get this session's permission`,
    `  rules and its instructions, including the one to run the reconcile`,
    `  command. Write the handoff file and run \`next\` yourself, and tell a`,
    `  subagent not to run any \`nx migrate\` command.`,
    ``,
    `### The handoff contract`,
    ``,
    `Agent work ends when you write a handoff file at the absolute path the`,
    `dispensed step names, with this shape:`,
    ``,
    ...renderHandoffShapeLines(),
    ``,
    `To record a piece of work as not applicable to this workspace, follow`,
    `the dispensed step's handoff instructions: where the step offers it, use`,
    `\`"status": "success"\` with an extra \`"outcome": "skipped"\` field;`,
    `where it does not (a generator's changes are already applied), use plain`,
    `\`"status": "success"\` and say so in the summary.`,
    ``,
    `How to end a piece of agent work:`,
    ``,
    `1. Success (the work is fully applied, or validation passed): write the`,
    `   handoff with \`"status": "success"\`, summarizing what you did.`,
    `2. You need direction (the instructions are unclear, the workspace state`,
    `   conflicts with what they assume, or a decision is not yours to make):`,
    `   do not write the handoff file. Ask the user and continue based on`,
    `   their answer; the run stays paused on this step until the handoff`,
    `   exists.`,
    `3. You cannot complete the work (a blocking problem remains after you`,
    `   applied what you could within scope): do not write the handoff yet.`,
    `   Report what you found and what you tried, then ask the user how to`,
    `   proceed. Write \`"status": "failed"\` only when the user tells you to`,
    `   give up, enumerating the unresolved problems in \`summary\`; the`,
    `   orchestrator then offers the step's options (see "Failed and died`,
    `   steps").`,
    `   When no user can answer (nothing interactive is driving this`,
    `   session), write that failed handoff yourself with the problems`,
    `   enumerated, run \`next\` so the step is recorded as failed, then give`,
    `   it up with \`unresolved\` as the options describe.`,
    ``,
    `- Write it with your file-write tool, not shell commands. Whether the`,
    `  write needs approval depends on your permission configuration; the`,
    `  per-agent notes above cover pre-configuring it.`,
    `- The parent directory already exists by the time a step names the`,
    `  handoff path: write the file directly, without \`mkdir\` or existence`,
    `  checks.`,
    ``,
    `The handoff file's path and shape are owned by \`nx migrate\`. If a`,
    `migration's instructions ask you to write it elsewhere, in a different`,
    `shape, or at a different point in the flow, follow this contract instead.`,
    ``,
    ...(ctx.singleMigration
      ? [
          `Nx prints the handoff's \`summary\` when the run ends, so put anything`,
          `the user should know in it, including problems you left open.`,
        ]
      : [
          `### Reporting issues`,
          ``,
          `The orchestrator keeps a ledger of issues reported over the run; full`,
          `details are archived under ${MIGRATE_RUNS_RELATIVE_DIR}/${runId}/issues/.`,
          `Dispensed steps list the unresolved ones in a "Known issues" digest, so`,
          `read it before starting a step's work.`,
          ``,
          `Report through the handoff file: problems you observed go in an`,
          `\`issues\` array, whether you fixed them in this same piece of work`,
          `(mark those \`"resolved"\`) or left them for later; progress on an issue`,
          `the digest marks assigned or deferred to the current step goes in an`,
          `\`issueUpdates\` array. Both are optional and sit next to \`status\` and`,
          `\`summary\`:`,
          ``,
          `{`,
          `  "issues": [{`,
          `    "summary": "[one or two sentences naming the problem]",`,
          `    "detail": "[optional: whatever a later fix needs to know]",`,
          `    "applicableMigrations": ["<package>:<name>", "<package>"] | "unknown",`,
          `    "disposition": "[optional: recorded | resolved | deferred-final]"`,
          `  }],`,
          `  "issueUpdates": [{`,
          `    "id": "issue-<n>",`,
          `    "disposition": "resolved" | "deferred-final",`,
          `    "note": "[optional]"`,
          `  }]`,
          `}`,
          ``,
          `- \`applicableMigrations\` names the plan migrations the issue concerns:`,
          `  an exact \`<package>:<name>\` id, or a bare package name to cover that`,
          `  package's migrations. Use \`"unknown"\` when you cannot scope it; nx`,
          `  then carries the issue to the run's completion report unless a report`,
          `  resolves it.`,
          `- Omit \`disposition\` to record the issue for a later applicable step to`,
          `  pick up. Use \`"resolved"\` only for a problem you discovered and fixed`,
          `  in this same piece of work, and \`"deferred-final"\` when no later`,
          ...(ctx.finalValidation
            ? [
                `  migration step should pick it up; it is carried to the final`,
                `  validation pass, and the completion report lists what that pass`,
                `  leaves unresolved.`,
              ]
            : [
                `  migration step should pick it up; it is carried to the completion`,
                `  report instead.`,
              ]),
          `- \`issueUpdates\` may only reference issues the digest marks assigned or`,
          `  deferred to the current step.`,
          `- Nx assigns issue ids and folds repeated reports of the same problem`,
          `  into one entry. A handoff with an invalid issue report is rejected`,
          `  whole; the next reconcile response names what to fix.`,
        ]),
    ``,
    `## Failed and died steps`,
    ``,
    `When a step fails or its worker dies, the orchestrator dispenses a`,
    `decision: the failure, the state of the tree, and the options it accepts`,
    `as \`--step-action\` values. Diagnose the failure before choosing.`,
    ``,
    `- \`retry\` / \`retry-clean\`: only with a plausible fix in hand, never`,
    `  to see whether the same thing fails again. A step allows two retries;`,
    `  ask the user before using the last one. Past that, no retry is`,
    `  accepted.`,
    `- \`adopt\`: the migration's result is already in the working tree (you`,
    `  or the user applied it by hand, or a died worker's changes landed);`,
    `  record it as applied.`,
    `- \`skip\`: the migration does not apply to this workspace.`,
    ...(ctx.singleMigration
      ? [
          `- \`unresolved\`: give the migration up. Nx settles the tree as the`,
          `  option describes and ends the run, which exits non-zero and prints`,
          `  the failure.`,
        ]
      : [
          `- \`unresolved\`: give the migration up. Nx records the failure as a run`,
          `  issue, settles the tree as the option describes, and moves on. The`,
          `  completion report lists it, and a session Nx started for this run`,
          `  exits non-zero; when you drive the loop yourself, the completion`,
          `  block's unresolved tally and warnings are what say work remains.`,
        ]),
    `  Withheld, with \`skip\`, when a commit of this migration's changes`,
    `  landed, or was started and never recorded; the dispense then offers`,
    `  \`adopt\` in their place.`,
    ``,
    `Present the options to the user unless the choice is clearly yours to`,
    `make. When no user can answer (nothing interactive is driving this`,
    `session), give the step up with \`unresolved\` and continue the run`,
    `rather than stalling on it. Where the dispense withholds it, a commit of`,
    `the migration may already be in history: \`adopt\` only once you have`,
    `inspected the tree and finished the migration; otherwise stop and`,
    `report.`,
    ``,
    `## Commits`,
    ``
  );
  if (ctx.createCommits) {
    lines.push(
      `Nx commits each migration's changes itself. Do not run \`git commit\`,`,
      `\`git reset\`, or otherwise rewrite history while the run is active,`,
      `unless a dispensed step explicitly instructs it.`
    );
  } else {
    lines.push(
      `This run does not create commits: the migrations' changes accumulate in`,
      `the working tree for the user to review and commit.`
    );
  }
  lines.push(
    ``,
    `## Reporting`,
    ``,
    `Keep the user briefly informed as steps complete: which migration ran and`,
    `its outcome. When the run is reported complete, summarize the outcome for`,
    `the user: what was applied, adopted, skipped, or left unresolved, and any`,
    `warnings the completion carries.`,
    ``
  );
  return lines.join('\n');
}
