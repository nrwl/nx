import type { Mock } from 'vitest';
import { createDependencies } from './dependencies';
import { getCurrentMavenData } from './maven-data-cache';
import type { CreateDependenciesContext } from '@nx/devkit';

vi.mock('./maven-data-cache');

describe('createDependencies', () => {
  const context = {
    projects: {
      'koala-common': { name: 'koala-common', root: 'backend/common' },
    },
  } as unknown as CreateDependenciesContext;

  beforeEach(() => vi.clearAllMocks());

  it('should resolve dependencies from OS-separated cached paths', async () => {
    (getCurrentMavenData as Mock).mockReturnValue({
      createNodesResults: [],
      createDependenciesResults: [
        {
          type: 'static',
          source: 'backend\\common',
          target: 'maven:org.springframework:spring-core',
          sourceFile: 'backend\\common\\pom.xml',
        },
      ],
    });

    const dependencies = await createDependencies({}, context);

    expect(dependencies).toEqual([
      {
        type: 'static',
        source: 'koala-common',
        target: 'maven:org.springframework:spring-core',
        sourceFile: 'backend/common/pom.xml',
      },
    ]);
  });

  it('should pass through dependencies with no sourceFile, such as external-to-external edges', async () => {
    (getCurrentMavenData as Mock).mockReturnValue({
      createNodesResults: [],
      createDependenciesResults: [
        {
          type: 'static',
          source: 'maven:org.springframework:spring-core',
          target: 'maven:org.springframework:spring-jcl',
        },
      ],
    });

    const dependencies = await createDependencies({}, context);

    expect(dependencies).toEqual([
      {
        type: 'static',
        source: 'maven:org.springframework:spring-core',
        target: 'maven:org.springframework:spring-jcl',
      },
    ]);
  });

  it('should return no dependencies when the analyzer produced no data', async () => {
    (getCurrentMavenData as Mock).mockReturnValue(null);

    expect(await createDependencies({}, context)).toEqual([]);
  });
});
