import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@nx/devkit/project-graph', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit/project-graph')>()),
  createProjectGraphAsync: vi.fn(async () => ({ nodes: {}, dependencies: {} })),
}));
vi.mock('@nx/devkit/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit/utils')>()),
  writeJsonFile: vi.fn(),
}));

vi.mock('@nx/devkit/internals/generators', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit/internals/generators')>()),
  flushChanges: vi.fn(),
}));
vi.mock('@nx/devkit/internals/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit/internals/utils')>()),
  handleErrors: async (_verbose: boolean, fn: () => Promise<number>) => fn(),
}));
vi.mock('@nx/devkit/internals/project-graph', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@nx/devkit/internals/project-graph')
  >()),
  readFileMapCache: vi.fn(() => ({ fileMap: { projectFileMap: {} } })),
}));
vi.mock('@nx/devkit/internals/workspace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit/internals/workspace')>()),
  readNxJsonFromDisk: vi.fn(() => ({
    conformance: {
      outputPath: false,
      rules: [
        { rule: 'my-rule', projects: ['a'] },
        { rule: 'my-rule', projects: ['b'], status: 'evaluated' },
      ],
    },
  })),
}));

vi.mock('../../terminal-reporter', () => ({ terminalReporter: vi.fn() }));

vi.mock('../../resolve-rule', () => ({
  resolveRule: vi.fn(async ({ rule, projects, status }) => ({
    error: null,
    data: { ruleSpecifier: rule, projects, status },
  })),
}));

vi.mock('../../rules-runner', () => ({
  conformanceRulesRunner: vi.fn(async ({ loadedRules }) => ({
    ruleResults: loadedRules.map(({ status }) => {
      const resolvedStatus = status ?? 'enforced';
      return {
        severity: 'high',
        details: { violations: [{ message: 'violation', sourceProject: 'a' }] },
        ruleData: { name: 'my-rule' },
        resolvedStatus,
        runnerData: {
          status: resolvedStatus,
          countOfOriginalViolations: 1,
          countOfViolationsFilteredByProjects: 0,
        },
      };
    }),
  })),
}));

import { conformanceHandler } from './conformance';

describe('conformanceHandler', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should keep the result of each configuration of a rule listed twice after fixes are applied', async () => {
    expect(await conformanceHandler({}, true)).toBe(1);
  });
});
