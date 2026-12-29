import { rmSync } from 'node:fs';

const dataDirectory = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'nx-deps-cache-errors-'));
  process.env.NX_WORKSPACE_DATA_DIRECTORY = dir;
  return dir;
});

import {
  AggregateCreateNodesError,
  formatAggregateCreateNodesError,
  formatProjectGraphError,
  ProjectGraphError,
} from './error-types';
import { readProjectGraphCache, writeCache } from './nx-deps-cache';

describe('project graph cache errors', () => {
  afterAll(() => {
    rmSync(dataDirectory, { recursive: true, force: true });
    delete process.env.NX_WORKSPACE_DATA_DIRECTORY;
  });

  it('should keep plugin error messages for a process reading the cached graph', () => {
    const error = new AggregateCreateNodesError(
      [
        [
          'build.gradle',
          new Error(
            "JAVA_HOME is not set and no 'java' command could be found"
          ),
        ],
      ],
      []
    );
    formatAggregateCreateNodesError(error, '@nx/gradle');
    const computedAt = Date.now();

    writeCache(null, { nodes: {}, dependencies: {} }, {}, [error], computedAt);

    let thrown: unknown;
    try {
      readProjectGraphCache(computedAt);
    } catch (e) {
      thrown = e;
    }

    expect(thrown).toBeInstanceOf(ProjectGraphError);
    expect(
      formatProjectGraphError(thrown as ProjectGraphError, false).bodyLines[0]
    ).toContain(
      'An error occurred while processing files for the @nx/gradle plugin.'
    );
    for (const isVerbose of [true, false]) {
      const output = formatProjectGraphError(
        thrown as ProjectGraphError,
        isVerbose
      ).bodyLines.join('\n');
      expect(output).toContain(
        "JAVA_HOME is not set and no 'java' command could be found"
      );
      expect(output).not.toContain('undefined');
    }
  });
});
