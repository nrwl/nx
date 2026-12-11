#!/usr/bin/env node
/**
 * Writes the Nx Cloud CLI reference page from a hand-written template and the
 * CLI's own metadata. Runs before `astro build` and `astro dev`.
 *
 *   node scripts/generate-nx-cloud-cli.mjs
 *
 * The CLI prints its reference with `nx-cloud cli-reference`, a hidden command,
 * fetched from cloud.nx.app so the page documents the CLI users get. There is
 * no fallback: when the command fails, so does the build.
 *
 * The template, reference/_nx-cloud-cli.mdoc, is ignored by Starlight because of
 * its underscore. Each `<!-- nx-cloud-cli <command> -->` line in it is replaced
 * with that command's section. A command without a placeholder is added before
 * the next command that has one, or before "## Commands that run in CI". The
 * generated reference/nx-cloud-cli.mdoc is gitignored.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = join(ROOT, '..');
const TEMPLATE = join(ROOT, 'src/content/docs/reference/_nx-cloud-cli.mdoc');
const PAGE = join(ROOT, 'src/content/docs/reference/nx-cloud-cli.mdoc');
const NX_CLOUD_URL = 'https://cloud.nx.app';

const GLOBAL_OPTIONS = 'global-options';
const NEW_SECTIONS_BEFORE = '## Commands that run in CI';
const PLACEHOLDER = /^<!-- nx-cloud-cli (\S+) -->$/gm;

/**
 * The template with every placeholder replaced by its generated section.
 * Placeholders for commands the reference no longer has are dropped and
 * reported in `warnings`, so a removed command doesn't fail a deploy.
 */
export function renderPage(template, reference) {
  const warnings = [];
  const sections = new Map([[GLOBAL_OPTIONS, renderGlobalOptions(reference)]]);
  for (const command of reference.commands) {
    sections.set(command.command, renderCommand(command, 3, false));
  }

  const placed = new Set();
  let page = template.replace(PLACEHOLDER, (_, name) => {
    placed.add(name);
    if (sections.has(name)) return sections.get(name).trim();
    warnings.push(
      `The CLI no longer has \`${name}\`; its placeholder is dropped.`
    );
    return '';
  });

  const names = [...sections.keys()];
  for (const [index, name] of names.entries()) {
    if (placed.has(name)) continue;
    // Before the next command that is already on the page, so the page keeps
    // the reference's order.
    const next = names
      .slice(index + 1)
      .filter((later) => placed.has(later))
      .map((later) => page.indexOf(heading(later)))
      .find((at) => at >= 0);
    const at = next ?? page.indexOf(NEW_SECTIONS_BEFORE);
    if (at < 0) {
      throw new Error(
        `Cannot place \`${name}\`: the template has no "${NEW_SECTIONS_BEFORE}".`
      );
    }
    page = `${page.slice(0, at)}${sections.get(name).trim()}\n\n${page.slice(at)}`;
    placed.add(name);
  }
  return { page, warnings };
}

function heading(name) {
  return `### \`nx-cloud ${name}\``;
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
 * Formats the page as `format-mdoc.mjs` does (oxfmt only reads .mdoc as .md).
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
  const stdout = execFileSync(
    'npx',
    ['--no-install', 'nx-cloud', 'cli-reference'],
    {
      cwd: WORKSPACE_ROOT,
      encoding: 'utf-8',
      // nx.json points this workspace at staging; document the CLI users get.
      env: { ...process.env, NX_CLOUD_API: NX_CLOUD_URL },
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 120_000,
    }
  );
  const reference = JSON.parse(stdout.slice(stdout.indexOf('{')));
  if (reference.schemaVersion !== 1 || !Array.isArray(reference.commands)) {
    throw new Error(
      `Unsupported nx-cloud CLI reference schema ${reference.schemaVersion}.`
    );
  }
  return reference;
}

function main() {
  const { page, warnings } = renderPage(
    readFileSync(TEMPLATE, 'utf-8'),
    referenceFromCli()
  );
  for (const warning of warnings) console.warn(warning);
  writeFileSync(PAGE, format(page));
  console.log(`Generated the Nx Cloud CLI reference from ${NX_CLOUD_URL}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
