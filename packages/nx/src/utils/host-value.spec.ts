import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostValue, hostValueFor } from './host-value';

const ENV = 'NX_TEST_HOST_VALUE';

describe('hostValueFor', () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nx-host-value-'));
    dir = join(root, 'workspace');
    mkdirSync(dir);
    process.env[ENV] = hostValue(dir, 'from-host');
    process.env.FSTRACE_OUT = '/tmp/worker.log';
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    delete process.env[ENV];
    delete process.env.FSTRACE_OUT;
  });

  it('should return the value for the directory it was resolved in', () => {
    expect(hostValueFor(ENV, dir)).toEqual('from-host');
  });

  it('should match the directory through a symlink', () => {
    const link = join(root, 'link');
    symlinkSync(dir, link, 'dir');
    expect(hostValueFor(ENV, link)).toEqual('from-host');
  });

  it('should ignore a value resolved in another directory', () => {
    expect(hostValueFor(ENV, root)).toBeUndefined();
  });

  it('should ignore the value in a process that is not traced', () => {
    delete process.env.FSTRACE_OUT;
    expect(hostValueFor(ENV, dir)).toBeUndefined();
  });

  it('should ignore a malformed value', () => {
    process.env[ENV] = '{';
    expect(hostValueFor(ENV, dir)).toBeUndefined();
  });
});
