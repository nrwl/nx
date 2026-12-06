import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { cacheDir } from '../../utils/cache-directory';
import { RustLifeCycles } from './rust-life-cycles';

vi.mock('../../utils/cache-directory', async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  return { cacheDir: mkdtempSync(join(tmpdir(), 'nx-rust-life-cycles-')) };
});

describe('RustLifeCycles', () => {
  const env = { ...process.env };
  let stdout: string[];

  beforeEach(() => {
    stdout = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  it('should write run.json and print timings once the command ends', () => {
    process.env.NX_PERF_LOGGING = 'true';
    delete process.env.NX_PROFILE;
    const lifeCycles = new RustLifeCycles();

    lifeCycles.startCommand();
    lifeCycles.endCommand();

    expect(stdout).toEqual(['Task Execution Timings:\n{}\n']);
    const run = JSON.parse(readFileSync(join(cacheDir, 'run.json'), 'utf8'));
    expect(run.tasks).toEqual([]);
    expect(run.run.inner).toBe(false);
  });

  it('should throw what a life cycle threw, after what came before it', () => {
    const blocker = join(mkdtempSync(join(tmpdir(), 'nx-profile-')), 'file');
    writeFileSync(blocker, '');
    process.env.NX_PERF_LOGGING = 'true';
    process.env.NX_PROFILE = join(blocker, 'profile.json');
    const lifeCycles = new RustLifeCycles();

    expect(() => lifeCycles.endCommand()).toThrow(/profile\.json/);
    expect(stdout).toEqual(['Task Execution Timings:\n{}\n']);
    expect(existsSync(join(blocker, 'profile.json'))).toBe(false);
  });
});
