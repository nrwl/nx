#!/usr/bin/env node
//   node run-status.mjs <workspace> [<run id>] [--full]
//
// Prints an orchestrated migrate run's state from .nx/migrate-runs/<id>/run.json,
// the newest run on the current branch when no id is given. Exits 1 while the
// run is active or before one starts on the branch, and 2 on an error.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const full = args.includes('--full');
const [workspaceArg, runIdArg] = args.filter((arg) => arg !== '--full');
if (!workspaceArg) {
  console.error('Pass the workspace root.');
  process.exit(2);
}
const workspace = resolve(workspaceArg);
const runsDir = join(workspace, '.nx', 'migrate-runs');
// Run ids start with a UTC timestamp, so the last one sorted is the newest.
const runIds = existsSync(runsDir)
  ? readdirSync(runsDir)
      .filter((id) => existsSync(join(runsDir, id, 'run.json')))
      .sort()
  : [];
// Git ignores .nx/migrate-runs, so records of runs on other branches stay.
const currentBranch = gitBranch(workspace);
if (runIdArg && !runIds.includes(runIdArg)) {
  console.error(`No run ${runIdArg} under ${runsDir}.`);
  process.exit(2);
}
const runId =
  runIdArg ??
  (currentBranch
    ? runIds.findLast((id) => readRun(id).branch === currentBranch)
    : runIds.at(-1));
if (!runId) {
  console.log(
    `No run on ${currentBranch || 'this checkout'} yet. A run without an agent keeps no record, and a single migration run deletes its record when it exits.`
  );
  process.exit(1);
}

const run = readRun(runId);
console.log(
  `${run.runId} ${run.status} | branch ${run.branch} | nx ${run.nxVersion} | commits ${run.createCommits ? 'on' : 'off'} | validate ${run.validate ? 'on' : 'off'}`
);
if (currentBranch && run.branch !== currentBranch) {
  console.log(
    `  This run was on ${run.branch}, not on the current branch ${currentBranch}.`
  );
}
for (const step of run.steps) {
  const generator = step.outcome;
  const agent = step.promptOutcome;
  const summary = agent?.summary ?? generator?.summary ?? '';
  console.log(
    [
      `  ${step.migrationId ?? step.kind}: ${step.status}`,
      step.awaitingKind && `(${step.awaitingKind})`,
      step.attempt > 1 && `attempt ${step.attempt}`,
      step.generatorMadeChanges === false && 'no changes',
      step.agenticWaived && 'agent step waived',
      step.adopted && 'adopted',
      generator?.fileChanges && `${generator.fileChanges.length} files`,
      agent?.status && `agent ${agent.status}`,
    ]
      .filter(Boolean)
      .join(' ')
  );
  if (summary) {
    console.log(
      `    ${full || summary.length <= 200 ? summary : `${summary.slice(0, 200)}...`}`
    );
  }
  for (const nextStep of generator?.nextSteps ?? []) {
    console.log(`    next step: ${nextStep}`);
  }
}
for (const commit of run.commits ?? []) {
  console.log(
    `  commit ${commit.sha?.slice(0, 10) ?? '(none)'} ${commit.kind} ${commit.stepIds.join(',')}`
  );
}
for (const issue of run.issues ?? []) {
  console.log(`  issue ${issue.id} ${issue.disposition}: ${issue.summary}`);
}
process.exit(run.status === 'active' ? 1 : 0);

function readRun(id) {
  try {
    return JSON.parse(readFileSync(join(runsDir, id, 'run.json'), 'utf-8'));
  } catch (error) {
    console.error(`Cannot read run ${id}: ${error.message}`);
    process.exit(2);
  }
}

function gitBranch(cwd) {
  try {
    return execFileSync('git', ['branch', '--show-current'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}
