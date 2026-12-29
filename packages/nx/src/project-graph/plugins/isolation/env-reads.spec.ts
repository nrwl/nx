import { spawnSync } from 'node:child_process';
import { recordEnvReads } from './env-reads';

describe('recordEnvReads', () => {
  afterEach(() => {
    delete process.env.ENV_READS_A;
    delete process.env.ENV_READS_B;
  });

  it('should record reads and presence checks until stopped', () => {
    const recorder = recordEnvReads();
    process.env.ENV_READS_A;
    'ENV_READS_B' in process.env;
    const reads = recorder.stop();
    process.env.ENV_READS_LATER;

    expect(reads).toEqual({
      names: ['ENV_READS_A', 'ENV_READS_B'],
      all: false,
    });
  });

  it('should record enumerating the environment as reading all of it', () => {
    const recorder = recordEnvReads();
    void { ...process.env };
    expect(recorder.stop().all).toBe(true);
  });

  it('should leave the variables the host sets for tracing out', () => {
    const recorder = recordEnvReads();
    process.env.FSTRACE_OUT;
    process.env.LD_PRELOAD;
    process.env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS;
    process.env.NX_PLUGIN_WORKER_REPO_KEY;
    process.env.NX_ANALYTICS_SESSION_ID;
    expect(recorder.stop().names).toEqual([]);
  });

  it('should record reading the package manager the host passes', () => {
    const recorder = recordEnvReads();
    process.env.NX_PLUGIN_WORKER_PACKAGE_MANAGER;
    expect(recorder.stop().names).toEqual(['NX_PLUGIN_WORKER_PACKAGE_MANAGER']);
  });

  it('should hand writes and deletes on to child processes', () => {
    recordEnvReads().stop();
    process.env.ENV_READS_A = 'written';
    process.env.ENV_READS_B = 'deleted';
    delete process.env.ENV_READS_B;

    const child = spawnSync(
      process.execPath,
      [
        '-p',
        'JSON.stringify([process.env.ENV_READS_A, process.env.ENV_READS_B])',
      ],
      { encoding: 'utf8' }
    );
    expect(JSON.parse(child.stdout)).toEqual(['written', null]);
  });
});
