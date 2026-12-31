import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { TempFs } from '../../../internal-testing-utils/temp-fs';
import { setWorkspaceRoot } from '../../../utils/workspace-root';
import { readRawVersionPlans } from '../config/version-plans';
import { filterVersionPlansByCommitRange } from './version-plan-filtering';

describe('filterVersionPlansByCommitRange in a git repository', () => {
  let tempFs: TempFs;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: tempFs.tempDir, encoding: 'utf-8' });

  const commitFile = async (path: string, content: string) => {
    await tempFs.createFile(path, content);
    git('add', '-A');
    git('commit', '-q', '-m', `chore: add ${path}`);
    return git('rev-parse', 'HEAD').trim();
  };

  beforeEach(() => {
    tempFs = new TempFs('version-plan-filtering');
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    git('config', 'commit.gpgsign', 'false');
  });

  afterEach(() => {
    tempFs.cleanup();
  });

  it.each([
    ['at the git root', '.'],
    ['below the git root', 'workspace'],
  ])(
    'should only keep version plans added in the commit range for a workspace %s',
    async (_, workspaceDir) => {
      const plan = '---\npkg-a: patch\n---\n\nA change\n';
      const plansDir = `${workspaceDir}/.nx/version-plans`;
      await commitFile(`${workspaceDir}/nx.json`, '{}');
      const from = await commitFile(`${plansDir}/before.md`, plan);
      const to = await commitFile(`${plansDir}/in-range.md`, plan);

      setWorkspaceRoot(join(tempFs.tempDir, workspaceDir));

      const filtered = await filterVersionPlansByCommitRange(
        await readRawVersionPlans(),
        from,
        to,
        false
      );

      expect(filtered.map((p) => p.fileName)).toEqual(['in-range.md']);
    }
  );
});
