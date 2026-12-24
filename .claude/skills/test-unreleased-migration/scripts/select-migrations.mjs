#!/usr/bin/env node
//   node select-migrations.mjs --plan <copy> <workspace> [<package>:<name>...]
//
// The first call copies <workspace>/migrations.json to <copy>, which must sit
// outside the workspace: nx's per-migration commits pick up untracked files.
// Every call selects from that copy, so each run branch starts from the whole
// plan. With no ids it restores the whole plan.

import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const args = process.argv.slice(2);
const planIndex = args.indexOf('--plan');
if (planIndex === -1 || !args[planIndex + 1]) {
  fail('Pass --plan <path to keep the whole plan at>.');
}
const planCopy = resolve(args[planIndex + 1]);
const [workspaceArg, ...ids] = args.filter(
  (_, i) => i !== planIndex && i !== planIndex + 1
);
if (!workspaceArg) {
  fail('Pass the workspace root.');
}
const workspace = resolve(workspaceArg);
const planRel = relative(workspace, planCopy);
if (
  !(planRel === '..' || planRel.startsWith(`..${sep}`) || isAbsolute(planRel))
) {
  fail(`${planCopy} is inside ${workspace}. Keep the plan copy outside it.`);
}
const migrationsPath = join(workspace, 'migrations.json');
if (!existsSync(planCopy)) {
  if (!existsSync(migrationsPath)) {
    fail(`${migrationsPath} does not exist. Run the generate step first.`);
  }
  copyFileSync(migrationsPath, planCopy);
}

const plan = readPlan(planCopy);
const planIds = plan.migrations.map((m) => `${m.package}:${m.name}`);
if (existsSync(migrationsPath)) {
  const newer = readPlan(migrationsPath)
    .migrations.map((m) => `${m.package}:${m.name}`)
    .filter((id) => !planIds.includes(id));
  if (newer.length > 0) {
    fail(
      `${migrationsPath} lists ${newer.join(', ')}, which ${planCopy} lacks. Delete the copy after generating the plan again.`
    );
  }
}
const missing = ids.filter((id) => !planIds.includes(id));
if (missing.length > 0) {
  console.error(
    `Not in the generated plan: ${missing.join(', ')}.\nThe plan has: ${planIds.join(', ')}.`
  );
  process.exit(1);
}

const selected = new Set(ids);
const migrations =
  ids.length === 0
    ? plan.migrations
    : plan.migrations.filter((m) => selected.has(`${m.package}:${m.name}`));
writeFileSync(
  migrationsPath,
  JSON.stringify({ ...plan, migrations }, null, 2) + '\n'
);
console.log(
  `migrations.json now lists ${migrations.length} of ${planIds.length}: ${migrations
    .map((m) => `${m.package}:${m.name}`)
    .join(', ')}`
);

function readPlan(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    if (!Array.isArray(parsed.migrations)) {
      throw new Error('it has no migrations array');
    }
    return parsed;
  } catch (error) {
    fail(`Cannot read ${path}: ${error.message}`);
  }
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
