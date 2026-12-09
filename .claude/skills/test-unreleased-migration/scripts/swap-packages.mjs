#!/usr/bin/env node
//   node swap-packages.mjs --target <workspace> [--check] <built package dir>...
//
// The installed package.json stays: the local one has version 0.0.1 and
// workspace: specifiers. A changed file is deleted before the copy, because an
// installed file can be a hard link into a store other projects share.

import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const args = process.argv.slice(2);
const targetIndex = args.indexOf('--target');
if (targetIndex === -1 || !args[targetIndex + 1]) {
  fail('Pass --target <workspace root>.');
}
const target = resolve(args[targetIndex + 1]);
const check = args.includes('--check');
const unknown = args.filter(
  (arg) => arg.startsWith('--') && arg !== '--target' && arg !== '--check'
);
if (unknown.length > 0) {
  fail(`Unknown option ${unknown[0]}. Pass --target <workspace> separately.`);
}
const packageDirs = args.filter(
  (arg, i) => !arg.startsWith('--') && i !== targetIndex + 1
);
if (packageDirs.length === 0) {
  fail('Pass at least one package dir, such as packages/eslint.');
}

let mismatches = 0;
for (const packageDir of packageDirs.map((dir) => resolve(dir))) {
  const { name } = readJson(join(packageDir, 'package.json'));
  const installedLink = join(target, 'node_modules', name);
  if (!existsSync(installedLink)) {
    fail(`${name} is not installed in ${target}.`);
  }
  // pnpm links node_modules/<name> into its virtual store: edit the real copy.
  const installed = realpathSync(installedLink);
  if (!isInside(realpathSync(target), installed)) {
    fail(
      `${name} resolves to ${installed}, outside ${target}. Other projects may share it, so it is left alone.`
    );
  }
  const files = packedFiles(packageDir).filter(
    (path) => path !== 'package.json'
  );
  for (const file of files) {
    if (!existsSync(join(packageDir, file))) {
      fail(`${name}: ${file} is missing. Build the package first.`);
    }
  }
  const differing = files.filter(
    (file) =>
      !existsSync(join(installed, file)) ||
      hash(join(installed, file)) !== hash(join(packageDir, file))
  );
  const packed = new Set(files);
  const extra = [...new Set(files.map((file) => file.split('/')[0]))]
    .flatMap((entry) => filesUnder(installed, entry))
    .filter((file) => !packed.has(file));

  if (check) {
    mismatches += differing.length + extra.length;
    console.log(
      differing.length + extra.length === 0
        ? `${name}: matches the local build (${files.length} files).`
        : `${name}: ${differing.length} of ${files.length} files differ from the local build and ${extra.length} are not in it, e.g. ${differing[0] ?? extra[0]}.`
    );
    continue;
  }

  const replace = (file, copy) => {
    const dest = join(installed, file);
    try {
      rmSync(dest, { force: true });
      if (copy) {
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(join(packageDir, file), dest);
      }
    } catch (e) {
      // Windows refuses to delete a native binary that a running process loaded.
      const held = ['EBUSY', 'EPERM'].includes(e.code)
        ? ` A running process may hold it: stop the nx processes and agents in ${target}, then swap again.`
        : '';
      fail(`Could not replace ${dest} (${e.code ?? e.message}).${held}`);
    }
  };
  differing.forEach((file) => replace(file, true));
  extra.forEach((file) => replace(file, false));
  console.log(
    `${name}: copied ${differing.length} changed files and removed ${extra.length} into ${installed}.`
  );
}

if (check && mismatches > 0) {
  process.exit(1);
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

// Paths relative to root, with / separators like npm pack's file list.
function filesUnder(root, entry) {
  const path = join(root, entry);
  if (!existsSync(path)) {
    return [];
  }
  if (!statSync(path).isDirectory()) {
    return [entry];
  }
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((dirent) => !dirent.isDirectory())
    .map((dirent) =>
      relative(root, join(dirent.parentPath, dirent.name)).split(sep).join('/')
    );
}

function packedFiles(packageDir) {
  try {
    // A shell command, so Windows finds npm.cmd.
    const output = execSync('npm pack --dry-run --json --ignore-scripts', {
      cwd: packageDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(output)[0].files.map((file) => file.path);
  } catch (error) {
    fail(`npm pack --dry-run failed in ${packageDir}: ${error.message}`);
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    fail(`Cannot read ${path}: ${error.message}`);
  }
}

function hash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
