import { recordFieldReads } from './field-reads';

describe('recordFieldReads', () => {
  const context = () => ({
    fileMap: { projectFileMap: {} },
    projects: { a: { root: 'a' } },
    workspaceRoot: '/ws',
  });

  it('should record only the fields read', () => {
    const fields = new Set<string>();
    const recorded = recordFieldReads(context(), fields);

    expect(recorded.projects).toEqual({ a: { root: 'a' } });

    expect([...fields]).toEqual(['projects']);
  });

  it('should stay cloneable, recording every field', () => {
    const fields = new Set<string>();
    const recorded = recordFieldReads(context(), fields);

    expect(structuredClone(recorded)).toEqual(context());
    expect([...fields].sort()).toEqual([
      'fileMap',
      'projects',
      'workspaceRoot',
    ]);
  });

  it('should record every field a spread copies', () => {
    const fields = new Set<string>();

    expect({ ...recordFieldReads(context(), fields) }).toEqual(context());
    expect(fields.size).toBe(3);
  });

  it('should pass writes through to the context', () => {
    const target = context();
    const recorded = recordFieldReads(target, new Set());

    recorded.workspaceRoot = '/other';

    expect(target.workspaceRoot).toBe('/other');
  });
});
