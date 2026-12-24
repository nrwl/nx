import { execFile } from 'child_process';
import { promisify } from 'util';
import type { NxArgs } from '../../utils/command-line-utils';
import { assertValidGitRevision } from '../../utils/git-revision';
import type { AffectedExplanation } from './affected-reasons';

/**
 * Enrich an already selected task graph, never the selection itself. One
 * bounded Git read covers both directly selected and upstream tasks.
 */
export async function addInputFileLines(
  explanation: AffectedExplanation,
  { files, untracked, uncommitted, base, head }: NxArgs,
  cwd: string
): Promise<void> {
  if (files || untracked) return;
  const refs = uncommitted
    ? ['HEAD']
    : base
      ? head
        ? [base, head]
        : [base]
      : [];
  if (!refs.length) return;
  const inputs = [
    ...Object.values(explanation.affected),
    ...Object.values(explanation.upstream),
  ].flatMap((reasons) =>
    reasons.filter((r) => r.kind === 'input-file' && r.file)
  );
  if (!inputs.length) return;

  refs.forEach(assertValidGitRevision);
  let diff: string;
  try {
    // Match parseFiles' workspace-relative, no-renames comparison. With only
    // a base, show the net edit in the working tree (if it still exists).
    const { stdout } = await promisify(execFile)(
      'git',
      [
        'diff',
        '--relative',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--numstat',
        '-z',
        '--patch',
        '-U0',
        ...refs,
        '--',
        '.',
      ],
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      }
    );
    diff = stdout;
  } catch {
    // Even when the patch is too large, file-level reasons remain valid.
    return;
  }

  // --numstat -z supplies unquoted paths in patch order. Don't infer paths
  // from +++ lines: a changed line can itself look like a file header.
  const end = diff.indexOf('\0\0');
  if (end === -1) return;
  const records = diff.slice(0, end).split('\0');
  const patches = diff.slice(end + 2).split(/(?<=\n)(?=diff --git )/);
  if (records.length !== patches.length) return;

  const { patchCoordinates } =
    await import('@mattbusel/throng-review/coordinates');
  const wanted = new Set(inputs.map((input) => input.file));
  const lines = new Map<string, number>();
  for (const [index, record] of records.entries()) {
    const file = record.replace(/^[0-9-]+\t[0-9-]+\t/, '');
    if (!wanted.has(file)) continue;
    for (const row of patchCoordinates(patches[index])) {
      if (row.type === 'added') {
        lines.set(file, row.newLine);
        break;
      }
    }
  }
  for (const input of inputs) {
    const line = input.file && lines.get(input.file);
    if (line) input.line = line;
  }
}
