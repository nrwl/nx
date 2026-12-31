#!/usr/bin/env node
//   node publish-version.mjs <nx checkout> [<clone>...] [--from=<package>@<version>,...] [--ids <package>:<name>...]
//
// Prints the version to publish the checkout as. nx plans a migration only
// when the installed version < its entry version <= the target, so the version
// sits above every entry in the checkout and every clone's installed nx. Each
// id under test whose entry does not sit above a clone's installed version, or
// its --from version, is reported on stderr, with exit code 1: nx would leave
// it out of that plan.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const fromArg = argv.find((arg) => arg.startsWith('--from='));
const args = argv.filter((arg) => arg !== fromArg);
const idsIndex = args.indexOf('--ids');
const ids = idsIndex === -1 ? [] : args.slice(idsIndex + 1);
const [checkoutArg, ...cloneArgs] =
  idsIndex === -1 ? args : args.slice(0, idsIndex);
if (!checkoutArg) {
  fail('Pass the nx checkout, then the clones.');
}
const checkout = resolve(checkoutArg);
const clones = cloneArgs.map((clone) => resolve(clone));
let semver;
try {
  semver = createRequire(join(checkout, 'package.json'))('semver');
} catch {
  fail(`Cannot load semver from ${checkout}. Install the checkout first.`);
}

const entries = new Map();
const versions = [];
const groups = new Map();
const packagesDir = join(checkout, 'packages');
for (const dir of readdirSync(packagesDir)) {
  const packageJsonPath = join(packagesDir, dir, 'package.json');
  if (!existsSync(packageJsonPath)) {
    continue;
  }
  const packageJson = readJson(packageJsonPath);
  const { packageGroup } = {
    ...packageJson['ng-update'],
    ...packageJson['nx-migrations'],
  };
  if (packageGroup) {
    groups.set(packageJson.name, normalizeGroup(packageGroup));
  }
  const migrationsPath = join(packagesDir, dir, 'migrations.json');
  if (!existsSync(migrationsPath)) {
    continue;
  }
  const { name } = packageJson;
  const migrations = readJson(migrationsPath);
  for (const [key, entry] of Object.entries({
    ...migrations.schematics,
    ...migrations.generators,
  })) {
    entries.set(`${name}:${key}`, entry.version);
    versions.push(entry.version);
  }
  for (const group of Object.values(migrations.packageJsonUpdates ?? {})) {
    versions.push(group.version);
  }
}
const installed = clones.map((clone) => ({
  clone,
  nx: installedVersion(clone, 'nx'),
}));
for (const { clone, nx } of installed) {
  if (!nx) {
    fail(`nx is not installed in ${clone}.`);
  }
  versions.push(nx);
}

for (const id of ids) {
  if (!entries.has(id)) {
    fail(`${id} is not in any packages/*/migrations.json in ${checkout}.`);
  }
}

const from = new Map();
for (const pair of (fromArg?.slice('--from='.length) ?? '')
  .split(',')
  .filter((pair) => pair.trim())) {
  const at = pair.lastIndexOf('@');
  const packageName = pair.slice(0, at).trim();
  const version = pair.slice(at + 1).trim();
  if (at <= 0 || !packageName || !semver.valid(version)) {
    fail(
      `--from takes <package>@<exact version> pairs separated by commas, not '${pair}'.`
    );
  }
  from.set(packageName, version);
}
// nx walks package groups from `nx`, the package `nx migrate <version>`
// targets, and visits each package once. A visited package with a --from
// version passes it to the `*` members of its group that have none, so a
// version that reaches a package after its visit goes no further.
const visited = new Set();
const queue = ['nx'];
while (queue.length > 0) {
  const packageName = queue.shift();
  if (visited.has(packageName)) {
    continue;
  }
  visited.add(packageName);
  for (const member of groups.get(packageName) ?? []) {
    if (
      member.version === '*' &&
      from.has(packageName) &&
      !from.has(member.package)
    ) {
      from.set(member.package, from.get(packageName));
    }
    queue.push(member.package);
  }
}

const top = versions
  .filter((version) => semver.valid(version))
  .sort(semver.compare)
  .at(-1);
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const parsed = semver.parse(top);
console.log(
  parsed.prerelease.length > 0
    ? `${top}.local.${stamp}`
    : `${parsed.major}.${parsed.minor}.${parsed.patch + 1}-local.${stamp}`
);

let dropped = 0;
for (const id of ids) {
  const version = entries.get(id);
  const packageName = id.slice(0, id.lastIndexOf(':'));
  for (const { clone } of installed) {
    // nx uses a --from version even when the package is not installed.
    const current =
      from.get(packageName) ?? installedVersion(clone, packageName);
    if (!current) {
      dropped++;
      console.error(
        `${id}: ${packageName} is not installed in ${clone}, so nx leaves the migration out.`
      );
    } else if (!semver.gt(version, current)) {
      dropped++;
      console.error(
        `${id}: its version ${version} is not above ${packageName} ${current}${
          from.has(packageName) ? ' from --from' : ''
        } in ${clone}, so nx leaves it out. ${
          from.has(packageName)
            ? 'Pass an older --from version.'
            : semver.prerelease(current)?.includes('local')
              ? 'Check out the commit before the plan in that clone and install again.'
              : 'Restamp an unreleased entry to the next prerelease, or pass --from with an older version for a released one.'
        }`
      );
    }
  }
}
process.exit(dropped > 0 ? 1 : 0);

function normalizeGroup(group) {
  return Array.isArray(group)
    ? group.map((member) =>
        typeof member === 'string' ? { package: member, version: '*' } : member
      )
    : Object.entries(group).map(([member, version]) => ({
        package: member,
        version,
      }));
}

function installedVersion(clone, packageName) {
  const path = join(clone, 'node_modules', packageName, 'package.json');
  return existsSync(path) ? readJson(path).version : undefined;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    fail(`Cannot read ${path}: ${error.message}`);
  }
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
