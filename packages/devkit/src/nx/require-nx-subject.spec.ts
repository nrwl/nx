import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { requireNxSubject } from './require-nx-subject';

describe('requireNxSubject', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'require-nx-subject-'));
    writeFileSync(join(dir, 'barrel.js'), `exports.from = 'barrel';`);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('loads the subject file when nx ships it', () => {
    writeFileSync(join(dir, 'subject.js'), `exports.from = 'subject';`);

    expect(
      requireNxSubject<any>(join(dir, 'subject.js'), join(dir, 'barrel.js'))
        .from
    ).toBe('subject');
  });

  it('falls back to the barrel on an nx without the subject file', () => {
    expect(
      requireNxSubject<any>(join(dir, 'subject.js'), join(dir, 'barrel.js'))
        .from
    ).toBe('barrel');
  });

  it('surfaces an error thrown while loading the subject file', () => {
    writeFileSync(
      join(dir, 'subject.js'),
      `throw new Error('broken subject');`
    );

    expect(() =>
      requireNxSubject(join(dir, 'subject.js'), join(dir, 'barrel.js'))
    ).toThrow('broken subject');
  });
});
