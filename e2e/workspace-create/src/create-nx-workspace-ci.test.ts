import {
  checkFilesDoNotExist,
  checkFilesExist,
  cleanupProject,
  listFiles,
  readFile,
  readJson,
  runCommand,
  runCreateWorkspace,
  uniq,
} from '@nx/e2e-utils';
import { parse } from 'yaml';

describe('create-nx-workspace CI flags', () => {
  afterEach(() => cleanupProject());

  it.each([
    { source: 'template', flag: '--nxCloud=yes', cloud: true },
    { source: 'template', flag: '--ci=nx-cloud', cloud: true, base: 'trunk' },
    { source: 'template', flag: '--ci=skip', cloud: false },
    { source: 'preset', flag: '--nxCloud=yes', cloud: true },
    { source: 'preset', flag: '--ci=nx-cloud', cloud: true, base: 'trunk' },
    { source: 'preset', flag: '--nxCloud=skip', cloud: false },
  ])(
    'creates the expected files for --$source=empty $flag',
    ({ source, flag, cloud, base }) => {
      const output = runCreateWorkspace(uniq('ci'), {
        ...(source === 'template'
          ? { template: 'empty' }
          : { preset: 'empty' }),
        packageManager: 'npm',
        base,
        extraArgs: `${flag} --skipGitHubPush --analytics=false`,
      });

      expect(runCommand('git remote').trim()).toBe('');
      const nxJson = readJson('nx.json');
      expect(nxJson.nxCloudId).toBeUndefined();
      expect(nxJson.nxCloudAccessToken).toBeUndefined();
      checkFilesDoNotExist(
        '.github/workflows',
        '.gitlab-ci.yml',
        '.circleci',
        'azure-pipelines.yml',
        'bitbucket-pipelines.yml',
        '.github/agents/ci-monitor-subagent.agent.md',
        '.github/prompts/monitor-ci.prompt.md',
        '.github/skills/monitor-ci',
        '.codex/agents/ci-monitor-subagent.toml',
        '.agents/skills/monitor-ci'
      );
      if (source === 'template') {
        checkFilesExist('.github/skills/nx-generate/SKILL.md');
      }

      const pipeline = '.nx/pipelines/ci.yaml';
      const inputs = nxJson.namedInputs?.sharedGlobals ?? [];
      if (!cloud) {
        checkFilesDoNotExist('.nx/pipelines');
        expect(inputs).not.toContain(`{workspaceRoot}/${pipeline}`);
        expect(output).not.toContain('nx-cloud onboard');
        return;
      }

      expect(listFiles('.nx/pipelines')).toEqual(['ci.yaml']);
      expect(runCommand(`git ls-files -- ${pipeline}`).trim()).toBe(pipeline);
      expect(inputs).toContain(`{workspaceRoot}/${pipeline}`);
      const workflow = parse(readFile(pipeline));
      const branch = runCommand('git branch --show-current').trim();
      if (base) {
        expect(branch).toBe(base);
        expect(nxJson.defaultBase).toBe(base);
      }
      expect(workflow.on['pull-requests'].event).toBe('PR');
      expect(workflow.on['main-pushes']).toEqual({
        event: 'PUSH',
        branches: [branch],
      });
      expect(workflow['worker-templates']).toBeUndefined();
      expect(Object.keys(workflow.jobs)).toEqual(['main']);
      expect(workflow.jobs.main.workers).toBeUndefined();
      expect(workflow.jobs.main.steps).toEqual([
        { run: 'npx nx affected -t lint test build typecheck' },
      ]);
      expect(output).toContain('npx nx-cloud onboard --skip-ci-optimization');
    }
  );
});
