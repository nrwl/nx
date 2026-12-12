import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { requireNxTopic } from './require-nx-topic';

describe('requireNxTopic', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'require-nx-topic-'));
    writeFileSync(join(dir, 'barrel.js'), `exports.from = 'barrel';`);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('loads the topic file when nx ships it', () => {
    writeFileSync(join(dir, 'topic.js'), `exports.from = 'topic';`);

    expect(
      requireNxTopic<any>(join(dir, 'topic.js'), join(dir, 'barrel.js')).from
    ).toBe('topic');
  });

  it('falls back to the barrel on an nx without the topic file', () => {
    expect(
      requireNxTopic<any>(join(dir, 'topic.js'), join(dir, 'barrel.js')).from
    ).toBe('barrel');
  });

  it('surfaces an error thrown while loading the topic file', () => {
    writeFileSync(join(dir, 'topic.js'), `throw new Error('broken topic');`);

    expect(() =>
      requireNxTopic(join(dir, 'topic.js'), join(dir, 'barrel.js'))
    ).toThrow('broken topic');
  });
});
