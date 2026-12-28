import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushNxCloudId } from './git';

describe('pushNxCloudId', () => {
  let root: string;
  let directory: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const writeConfig = (config: object) =>
    writeFileSync(join(directory, 'nx.json'), JSON.stringify(config));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cnw-push-'));
    directory = root;
    git('init', '--bare', 'remote.git');
    git('init', '-b', 'main', 'workspace');
    directory = join(root, 'workspace');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', join(root, 'remote.git'));
    writeConfig({ analytics: false });
    git('add', 'nx.json');
    git('commit', '-m', 'Initial commit');
    git('push', '-u', 'origin', 'main');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('publishes only the Cloud connection and leaves other staged changes alone', async () => {
    writeFileSync(join(directory, 'other.txt'), 'other');
    git('add', 'other.txt');
    const connected = {
      analytics: false,
      nxCloudId: 'workspace-id',
      nxCloudUrl: 'https://eu.nx.app',
    };
    writeConfig(connected);
    await pushNxCloudId(directory, 'main');
    expect(
      JSON.parse(
        git('--git-dir', join(root, 'remote.git'), 'show', 'main:nx.json')
      )
    ).toEqual(connected);
    expect(git('diff', '--cached', '--name-only')).toBe('other.txt');
    expect(git('diff', '--name-only', 'HEAD^', 'HEAD')).toBe('nx.json');
    await pushNxCloudId(directory, 'main');
    expect(git('rev-list', '--count', 'main')).toBe('2');
  });

  it('does not commit extra edits or a missing ID', async () => {
    await expect(pushNxCloudId(directory, 'main')).rejects.toThrow(
      'did not write nxCloudId'
    );
    writeConfig({ analytics: true, nxCloudId: 'workspace-id' });
    await expect(pushNxCloudId(directory, 'main')).rejects.toThrow(
      'other changes'
    );
    expect(git('rev-list', '--count', 'main')).toBe('1');
  });

  it('does not push intervening commits from onboarding', async () => {
    git('commit', '--allow-empty', '-m', 'Unrelated commit');
    writeConfig({ analytics: false, nxCloudId: 'workspace-id' });
    await expect(pushNxCloudId(directory, 'main')).rejects.toThrow(
      'branch changed'
    );
    expect(git('rev-list', '--count', 'origin/main')).toBe('1');
  });
});
