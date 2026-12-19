import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AffectedExplanation,
  formatAffectedExplanation,
} from './affected-reasons';
import { addInputFileLines } from './input-file-lines';

describe('input locations for --explain', () => {
  let cwd: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd });
  const write = (file: string, text: string) =>
    writeFileSync(join(cwd, file), text);
  const explanation = (): AffectedExplanation => ({
    affected: {
      'app:build': [
        { kind: 'input-file', file: 'src one.ts', pattern: '**/*.ts' },
      ],
    },
    upstream: {
      'lib:build': [{ kind: 'input-file', file: 'lib.ts' }],
    },
    touched: ['app:build', 'lib:build'],
  });

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'nx-explain-'));
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.autocrlf', 'false');
    write('src one.ts', 'keep\nold\n');
    write('lib.ts', 'remove\nkeep\n');
    git('add', '.');
    git('commit', '-qm', 'base');
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it('shows the new-side line while leaving deletions and file keys intact', async () => {
    write('src one.ts', 'keep\n++ b/not-a-file');
    write('lib.ts', 'keep\n');
    const result = explanation();
    await addInputFileLines(result, { uncommitted: true }, cwd);
    expect(result.affected['app:build'][0]).toMatchObject({
      file: 'src one.ts',
      line: 2,
    });
    expect(result.upstream['lib:build'][0]).not.toHaveProperty('line');
    expect(formatAffectedExplanation(result, 'Affected tasks')).toContain(
      'src one.ts:2'
    );
    expect(
      formatAffectedExplanation(result, 'Affected tasks', { verbose: true })
    ).toContain('src one.ts:2 (**/*.ts)');
  });

  it('uses the selected history range for upstream reasons even when the working tree differs', async () => {
    write('lib.ts', 'remove\nkeep\nnew\n');
    git('commit', '-qam', 'add line');
    write('lib.ts', 'uncommitted\n');
    const result = explanation();
    await addInputFileLines(result, { base: 'HEAD^', head: 'HEAD' }, cwd);
    expect(result.upstream['lib:build'][0].line).toBe(3);
  });

  it('does not shift paths when a binary change precedes a text file', async () => {
    write('lib.ts', 'binary\0content');
    write('src one.ts', 'keep\nold\nmore\n');
    const result = explanation();
    await addInputFileLines(result, { base: 'HEAD' }, cwd);
    expect(result.upstream['lib:build'][0]).not.toHaveProperty('line');
    expect(result.affected['app:build'][0].line).toBe(3);
  });

  it('keeps file-only reasons for explicit files and unavailable comparisons', async () => {
    write('src one.ts', 'new\n');
    for (const options of [
      { files: ['src one.ts'], base: 'HEAD' },
      { base: 'missing-ref' },
    ]) {
      const result = explanation();
      await addInputFileLines(result, options, cwd);
      expect(result).toEqual(explanation());
    }
  });
});
