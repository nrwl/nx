#!/usr/bin/env node
/**
 * Renders the generated parts of the Nx Cloud CLI reference page from the
 * CLI's own metadata.
 *
 *   node scripts/sync-nx-cloud-cli.mjs           # rewrite the page
 *   node scripts/sync-nx-cloud-cli.mjs --check   # fail when it is stale
 *   node scripts/sync-nx-cloud-cli.mjs --from-cli   # on Netlify: refresh from the CLI first
 *
 * The nx-cloud CLI prints its reference with `nx-cloud cli-reference`, a hidden
 * command. --from-cli runs it and writes the output to
 * src/content/nx-cloud-cli.json before rendering, so a deploy documents the CLI
 * Nx Cloud serves; the committed copy is what local builds and the check use.
 * Each command is rendered between a pair of markers:
 *
 *   <!-- nx-cloud-cli:start pipeline -->
 *   ...generated...
 *   <!-- nx-cloud-cli:end pipeline -->
 *
 * Everything outside the markers is written by hand, so prose such as links to
 * guides can follow a generated block. A command can have a hand-written
 * `### \`nx-cloud <name>\`` section instead: the ones in HAND_WRITTEN must, and
 * one without option metadata gets a generated section with only its
 * description and usage unless it has one.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = join(ROOT, '..');
const REFERENCE = join(ROOT, 'src/content/nx-cloud-cli.json');
const PAGE = join(ROOT, 'src/content/docs/reference/nx-cloud-cli.mdoc');

// Commands whose generated reference would say less than their hand-written
// section: onboard parses its subcommands itself, so its metadata has them
// only as text.
const HAND_WRITTEN = new Set(['onboard']);

const GLOBAL_OPTIONS = 'global-options';
const NEW_BLOCKS_BEFORE = '## Getting help';

/**
 * The page with its generated blocks rendered from `reference`. Problems that
 * need a hand edit are returned as errors. With `removeStale`, blocks of
 * commands the reference no longer has are removed instead of reported, as a
 * deploy must not fail on them.
 */
export function syncPage(page, reference, { removeStale = false } = {}) {
  const errors = [];
  const generated = new Map([[GLOBAL_OPTIONS, renderGlobalOptions(reference)]]);
  for (const command of reference.commands) {
    if (HAND_WRITTEN.has(command.command)) {
      if (!hasHandWrittenSection(page, command.command)) {
        errors.push(
          `\`nx-cloud ${command.command}\` is documented by hand: add a "### \`nx-cloud ${command.command}\`" section.`
        );
      }
    } else if (
      command.optionsDocumented ||
      !hasHandWrittenSection(page, command.command)
    ) {
      generated.set(command.command, renderCommand(command, 3, false));
    }
  }

  let out = page;
  for (const name of markedBlocks(page)) {
    if (generated.has(name)) continue;
    if (removeStale) {
      const range = blockRange(out, name);
      out = out.slice(0, range.from) + out.slice(range.to);
    } else {
      errors.push(
        `The page has a generated block for \`${name}\`, which the CLI reference no longer documents. Remove its markers and content.`
      );
    }
  }
  for (const [name, content] of generated) {
    // The text comes from the CLI's help, so style fixes belong in the CLI.
    const block = `${start(name)}\n<!-- vale off -->\n\n${content.trim()}\n\n<!-- vale on -->\n${end(name)}`;
    const range = blockRange(out, name);
    if (range) {
      out = out.slice(0, range.from) + block + out.slice(range.to);
    } else {
      const at = out.indexOf(NEW_BLOCKS_BEFORE);
      if (at < 0) {
        errors.push(
          `Cannot place \`${name}\`: the page has no "${NEW_BLOCKS_BEFORE}".`
        );
        continue;
      }
      out = `${out.slice(0, at)}${block}\n\n${out.slice(at)}`;
    }
  }
  return { page: out, errors };
}

function start(name) {
  return `<!-- nx-cloud-cli:start ${name} -->`;
}

function end(name) {
  return `<!-- nx-cloud-cli:end ${name} -->`;
}

function markedBlocks(page) {
  return [...page.matchAll(/<!-- nx-cloud-cli:start (\S+) -->/g)].map(
    (match) => match[1]
  );
}

function blockRange(page, name) {
  const from = page.indexOf(start(name));
  if (from < 0) return undefined;
  const to = page.indexOf(end(name), from);
  if (to < 0) throw new Error(`The block for \`${name}\` has no end marker.`);
  return { from, to: to + end(name).length };
}

function hasHandWrittenSection(page, command) {
  return page.includes(`### \`nx-cloud ${command}\``);
}

function renderGlobalOptions(reference) {
  return [
    'Every command in the experimental CLI takes these options:',
    '',
    optionsTable(reference.globalOptions),
  ].join('\n');
}

export function renderCommand(command, depth, parentExperimental) {
  const out = [];
  out.push(`${'#'.repeat(depth)} \`nx-cloud ${command.command}\``, '');
  if (command.experimental && !parentExperimental) {
    out.push('{% badge text="Experimental CLI" variant="caution" /%}', '');
  }
  if (command.description) out.push(sentence(command.description), '');

  // A group that only holds subcommands has nothing to show but their list.
  const isGroupOnly =
    command.subcommands.length > 0 &&
    !command.arguments.length &&
    !command.options.length &&
    command.usage === `nx-cloud ${command.command}`;
  if (!isGroupOnly) {
    const { usage, notes } = splitUsage(command.usage);
    out.push('**Usage:**', '', '```shell', ...usage, '```', '');
    for (const note of notes) out.push(prose(note), '');
  }

  if (command.arguments.length) {
    out.push('**Arguments:**', '', argumentsTable(command.arguments), '');
  }
  if (command.options.length) {
    out.push('**Options:**', '', optionsTable(command.options), '');
  }
  if (command.details) out.push(renderDetails(command.details), '');
  if (command.examples.length) {
    out.push(
      '**Examples:**',
      '',
      '```shell',
      ...command.examples.map(withNpx),
      '```',
      ''
    );
  }
  for (const sub of command.subcommands) {
    out.push(
      renderCommand(sub, Math.min(depth + 1, 6), !!command.experimental)
    );
  }
  return out.join('\n').trim() + '\n';
}

/** Usage lines, and the lines around them that are not a command line. */
function splitUsage(usage) {
  const usageLines = [];
  const notes = [];
  for (const line of usage.split('\n').map((l) => l.trim())) {
    if (line.startsWith('nx-cloud')) usageLines.push(withNpx(line));
    else if (line) notes.push(line);
  }
  return { usage: usageLines, notes };
}

function withNpx(line) {
  return line.startsWith('nx-cloud ') || line === 'nx-cloud'
    ? `npx ${line}`
    : line;
}

function argumentsTable(args) {
  const rows = args.map((a) => [
    `\`<${a.name}>\``,
    typeOf(a),
    cell(describe(a)),
  ]);
  return table(['Argument', 'Type', 'Description'], rows);
}

function optionsTable(options) {
  const rows = options.map((o) => [
    [flag(o.name), ...(o.aliases ?? []).map(flag)]
      .map((f) => `\`${f}\``)
      .join(', '),
    typeOf(o),
    cell(describe(o)),
    o.default === undefined ? '' : `\`${formatDefault(o.default)}\``,
  ]);
  return table(['Option', 'Type', 'Description', 'Default'], rows);
}

function describe(option) {
  const parts = [];
  if (option.description) parts.push(sentence(option.description));
  if (option.choices?.length) {
    parts.push(
      `One of ${option.choices.map((c) => `\`${String(c)}\``).join(', ')}.`
    );
  }
  if (option.required) parts.push('Required.');
  if (option.deprecated) {
    parts.push(
      typeof option.deprecated === 'string'
        ? `Deprecated: ${option.deprecated}`
        : 'Deprecated.'
    );
  }
  return parts.join(' ');
}

function flag(name) {
  return name.length === 1 ? `-${name}` : `--${name}`;
}

function typeOf(option) {
  return option.type === 'array' && option.items
    ? `${option.items}[]`
    : option.type;
}

function formatDefault(value) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function table(header, rows) {
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ];
  return lines.join('\n');
}

function cell(text) {
  return text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

/** The CLI's descriptions are fragments; the reference prints sentences. */
function sentence(text) {
  const trimmed = prose(text.trim());
  return /[.!?:)`]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * A command's help text after its options (cli-forge's epilogue), hard-wrapped
 * for a terminal: unwraps paragraphs, keeps aligned blocks such as JSON shapes
 * as code, and turns "Label:" lines into bold labels.
 */
export function renderDetails(details) {
  const out = [];
  for (const block of details.split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim());
    if (!lines.length) continue;
    const [first, ...rest] = lines;
    const labelled =
      !isIndented(first) && /:$/.test(first.trim()) && rest.every(isIndented);
    if (labelled) {
      out.push(`**${prose(first.trim().slice(0, -1))}:**`, '');
      out.push(indentedBlock(rest), '');
    } else if (lines.every(isIndented)) {
      out.push(indentedBlock(lines), '');
    } else {
      out.push(prose(unwrap(lines)), '');
    }
  }
  return out.join('\n').trim();
}

function isIndented(line) {
  return /^\s/.test(line);
}

/**
 * Indented text is a list when its lines start with "- ", prose when it reads
 * as wrapped sentences, and code otherwise.
 */
function indentedBlock(lines) {
  if (lines.every((l) => /^\s*- /.test(l))) {
    return lines.map((l) => `- ${prose(l.trim().slice(2))}`).join('\n');
  }
  const looksLikeCode =
    lines.some((l) => /\S {2,}\S/.test(l.trim()) || /^\{/.test(l.trim())) ||
    new Set(lines.map((l) => l.match(/^\s*/)[0].length)).size > 1;
  if (looksLikeCode) {
    const indent = Math.min(...lines.map((l) => l.match(/^\s*/)[0].length));
    return ['```text', ...lines.map((l) => l.slice(indent)), '```'].join('\n');
  }
  return prose(unwrap(lines));
}

function unwrap(lines) {
  return lines.map((l) => l.trim()).join(' ');
}

/**
 * Plain help text as Markdown: flags, placeholders and command lines in code,
 * and characters Markdown would read as markup escaped.
 */
function prose(text) {
  return text
    .replace(/(^|\s)(https?:\/\/[^\s)]*[^\s).,;])/g, (url, before, href) =>
      // An example URL with a placeholder, such as /cipes/<id>, is not a link.
      href.includes('<') ? url : `${before}[${href}](${href})`
    )
    .split(/(`[^`]*`|\[[^\]]*\]\([^)]*\))/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/\*/g, '\\*')
            .replace(/(^|[\s(])([^\s`<]*<[^<>\s]+>[^\s,;.)]*)/g, '$1`$2`')
            .replace(
              /(^|[\s(\[])(--?[a-zA-Z][\w-]*(?:\.[\w-]+)*(?:=[^\s,;)]*[^\s,;).])?)/g,
              '$1`$2`'
            )
    )
    .join('');
}

/**
 * Formats the page as `format-mdoc.mjs` does (oxfmt only reads .mdoc as .md),
 * so a synced page passes the format check and `--check` compares like with
 * like.
 */
function format(page) {
  const dir = mkdtempSync(join(tmpdir(), 'nx-cloud-cli-'));
  try {
    const file = join(dir, 'nx-cloud-cli.md');
    writeFileSync(file, page);
    oxfmt(file);
    return readFileSync(file, 'utf-8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function oxfmt(file) {
  const require = createRequire(import.meta.url);
  const pkg = require.resolve('oxfmt/package.json', {
    paths: [WORKSPACE_ROOT],
  });
  const { bin } = require(pkg);
  execFileSync(
    process.execPath,
    [
      join(dirname(pkg), typeof bin === 'string' ? bin : bin.oxfmt),
      '-c',
      join(WORKSPACE_ROOT, '.oxfmtrc.json'),
      file,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] }
  );
}

function referenceFromCli() {
  try {
    const stdout = execFileSync(
      'npx',
      ['--no-install', 'nx-cloud', 'cli-reference'],
      {
        cwd: WORKSPACE_ROOT,
        encoding: 'utf-8',
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
      }
    );
    const reference = JSON.parse(stdout.slice(stdout.indexOf('{')));
    if (reference.schemaVersion !== 1 || !Array.isArray(reference.commands)) {
      throw new Error(`unsupported schema ${reference.schemaVersion}`);
    }
    return reference;
  } catch (error) {
    const detail = [error.stderr, error.stdout, error.message]
      .flatMap((text) => (text ?? '').split('\n'))
      .map((line) => line.trim())
      .find(Boolean);
    console.warn(
      `Could not get the reference from \`nx-cloud cli-reference\` (${detail}); using the committed copy.`
    );
    return undefined;
  }
}

async function main() {
  const check = process.argv.includes('--check');
  const fromCli = process.argv.includes('--from-cli');
  if (
    fromCli &&
    !process.env.NETLIFY &&
    process.env.NX_CLOUD_CLI_REFERENCE_FROM_CLI !== 'true'
  ) {
    console.log(
      'Not a Netlify build, keeping the committed nx-cloud CLI reference. Set NX_CLOUD_CLI_REFERENCE_FROM_CLI=true to refresh it from the CLI.'
    );
    return;
  }
  if (fromCli) {
    const live = referenceFromCli();
    if (live) writeFileSync(REFERENCE, JSON.stringify(live, null, 2) + '\n');
  }

  const reference = JSON.parse(readFileSync(REFERENCE, 'utf-8'));
  if (reference.schemaVersion !== 1) {
    throw new Error(
      `Unsupported nx-cloud CLI reference schema ${reference.schemaVersion}.`
    );
  }
  const page = readFileSync(PAGE, 'utf-8');
  const { page: unformatted, errors } = syncPage(page, reference, {
    removeStale: fromCli,
  });
  const synced = format(unformatted);
  for (const error of errors) console.error(error);
  if (check) {
    if (synced !== page) {
      console.error(
        'The Nx Cloud CLI reference is out of date. Run `pnpm nx run astro-docs:sync-nx-cloud-cli`.'
      );
    }
    process.exitCode = errors.length || synced !== page ? 1 : 0;
    return;
  }
  writeFileSync(PAGE, synced);
  // The CLI writes the reference with JSON.stringify; the repo formats it.
  oxfmt(REFERENCE);
  console.log('Synced the Nx Cloud CLI reference.');
  process.exitCode = errors.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
