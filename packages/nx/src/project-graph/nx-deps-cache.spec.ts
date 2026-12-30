import {
  createProjectFileMapCache as _createCache,
  extractCachedFileData,
  FileMapCache,
  shouldRecomputeWholeGraph,
} from './nx-deps-cache';
import { ProjectConfiguration } from '../config/workspace-json-project-json';
import { NxJsonConfiguration } from '../config/nx-json';
import { nxVersion } from '../utils/versions';
import { hashObject } from '../hasher/file-hasher';

describe('nx deps utils', () => {
  describe('shouldRecomputeWholeGraph', () => {
    it('should be false when nothing changes', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({ version: '6.0' }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(false);
    });

    it('should be true if cache version is outdated', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({ version: '4.0' }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when version of nx changes', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({ nxVersion: '12.0.1' }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when a cached project is missing', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({
            fileMap: {
              projectFileMap: {
                'renamed-mylib': [],
              } as any,
              nonProjectFiles: [],
            },
          }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when a path mapping changes', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({}),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson({ mylib: ['libs/mylib/changed.ts'] }),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when number of plugins changed', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({}),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({
            plugins: ['plugin', 'plugin2'],
          }),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when plugin version changed', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({}),
          createPackageJsonDeps({ plugin: '2.0.0' }),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when plugin config changes', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({}),
          createPackageJsonDeps({ plugin: '2.0.0' }),
          createProjectsConfiguration({}),
          createNxJson({ pluginsConfig: { somePlugin: { one: 1 } } }),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be false when external nodes did not change', () => {
      const externalNodesHash = hashObject({ 'npm:react': '18.0.0' });

      expect(
        shouldRecomputeWholeGraph(
          createCache({ externalNodesHash }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          externalNodesHash,
          '',
          true,
          ''
        )
      ).toEqual(false);
    });

    it('should be false when external nodes are both empty', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({ externalNodesHash: hashObject({}) }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          hashObject({}),
          '',
          true,
          ''
        )
      ).toEqual(false);
    });

    it('should be true when external nodes are added', () => {
      const externalNodesHash = hashObject({ 'npm:react': '18.0.0' });

      expect(
        shouldRecomputeWholeGraph(
          createCache({ externalNodesHash: hashObject({}) }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          externalNodesHash,
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when external nodes are removed', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({
            externalNodesHash: hashObject({ 'npm:react': '18.0.0' }),
          }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          hashObject({}),
          '',
          true,
          ''
        )
      ).toEqual(true);
    });
    it('should be true when the lock files change', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({ lockFileHash: 'lock-files-before-install' }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          'lock-files-after-install',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when typescript becomes resolvable', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({ typescriptResolvable: false }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          '',
          true,
          ''
        )
      ).toEqual(true);
    });

    it('should be true when the catalog definitions change', () => {
      expect(
        shouldRecomputeWholeGraph(
          createCache({ catalogsHash: 'catalogs-before-edit' }),
          createPackageJsonDeps({}),
          createProjectsConfiguration({}),
          createNxJson({}),
          createTsConfigJson(),
          '',
          '',
          true,
          'catalogs-after-edit'
        )
      ).toEqual(true);
    });
  });

  describe('extractCachedPartOfProjectGraph', () => {
    it('should return the cache project graph when nothing has changed', () => {
      const r = extractCachedFileData(
        {
          nonProjectFiles: [],
          projectFileMap: {
            mylib: [
              {
                file: 'index.ts',
                hash: 'hash1',
              },
            ],
          },
        },
        createCache({
          fileMap: {
            nonProjectFiles: [],
            projectFileMap: {
              mylib: [
                {
                  file: 'index.ts',
                  hash: 'hash1',
                },
              ],
            },
          },
        }),
        {},
        {},
        {}
      );
      expect(r.filesToProcess).toEqual({
        projectFileMap: {},
        nonProjectFiles: [],
      });
      expect(r.cachedFileData).toEqual({
        nonProjectFiles: {},
        projectFileMap: {
          mylib: {
            'index.ts': {
              file: 'index.ts',
              hash: 'hash1',
            },
          },
        },
      });
    });

    describe('when a project is added', () => {
      const fileMap = {
        nonProjectFiles: [],
        projectFileMap: {
          mylib: [
            { file: 'libs/mylib/a.ts', hash: 'a1' },
            { file: 'libs/mylib/b.ts', hash: 'b1' },
            { file: 'libs/mylib/c.ts', hash: 'c1' },
          ],
          secondlib: [{ file: 'libs/secondlib/index.ts', hash: 's1' }],
        },
      };
      const cache = createCache({
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {
            mylib: [
              { file: 'libs/mylib/a.ts', hash: 'a1' },
              {
                file: 'libs/mylib/b.ts',
                hash: 'b1',
                deps: ['npm:@proj/secondlib'],
              },
              {
                file: 'libs/mylib/c.ts',
                hash: 'c1',
                deps: ['npm:lodash'],
              },
            ],
          },
        },
      });
      const projects = {
        mylib: { root: 'libs/mylib' },
        secondlib: {
          root: 'libs/secondlib',
          metadata: { js: { packageName: '@proj/secondlib' } },
        },
      };
      const externalNodes = {
        'npm:@proj/secondlib': {
          type: 'npm' as const,
          name: 'npm:@proj/secondlib' as const,
          data: { version: '1.0.0', packageName: '@proj/secondlib' },
        },
        'npm:lodash': {
          type: 'npm' as const,
          name: 'npm:lodash' as const,
          data: { version: '4.0.0', packageName: 'lodash' },
        },
      };

      it('should reprocess every file without a record of unresolved imports', () => {
        const r = extractCachedFileData(
          fileMap,
          cache,
          projects,
          externalNodes,
          null
        );
        expect(r.filesToProcess).toEqual(fileMap);
        expect(r.cachedFileData).toEqual({
          nonProjectFiles: {},
          projectFileMap: {},
        });
      });

      it('should reprocess files with unresolved imports or deps on the added package', () => {
        const r = extractCachedFileData(
          fileMap,
          cache,
          projects,
          externalNodes,
          { 'libs/mylib/a.ts': 'a1' }
        );
        expect(r.filesToProcess.projectFileMap).toEqual({
          mylib: [
            { file: 'libs/mylib/a.ts', hash: 'a1' },
            { file: 'libs/mylib/b.ts', hash: 'b1' },
          ],
          secondlib: [{ file: 'libs/secondlib/index.ts', hash: 's1' }],
        });
        expect(r.cachedFileData.projectFileMap.mylib).toEqual({
          'libs/mylib/c.ts': {
            file: 'libs/mylib/c.ts',
            hash: 'c1',
            deps: ['npm:lodash'],
          },
        });
      });

      it('should ignore unresolved imports recorded for an older version of a file', () => {
        const r = extractCachedFileData(
          fileMap,
          cache,
          projects,
          externalNodes,
          { 'libs/mylib/a.ts': 'a0' }
        );
        expect(r.filesToProcess.projectFileMap.mylib).toEqual([
          { file: 'libs/mylib/b.ts', hash: 'b1' },
        ]);
      });
    });

    it('should handle cases when files change', () => {
      const r = extractCachedFileData(
        {
          nonProjectFiles: [],
          projectFileMap: {
            mylib: [
              {
                file: 'index1.ts',
                hash: 'hash1',
              },
              {
                file: 'index2.ts',
                hash: 'hash2b',
              },
              {
                file: 'index4.ts',
                hash: 'hash4',
              },
            ],
          },
        },
        createCache({
          fileMap: {
            nonProjectFiles: [],
            projectFileMap: {
              mylib: [
                {
                  file: 'index1.ts',
                  hash: 'hash1',
                },
                {
                  file: 'index2.ts',
                  hash: 'hash2',
                },
                {
                  file: 'index3.ts',
                  hash: 'hash3',
                },
              ],
            },
          },
        }),
        {},
        {},
        {}
      );
      expect(r.filesToProcess).toEqual({
        nonProjectFiles: [],
        projectFileMap: {
          mylib: [
            {
              file: 'index2.ts',
              hash: 'hash2b',
            },
            {
              file: 'index4.ts',
              hash: 'hash4',
            },
          ],
        },
      });
      expect(r.cachedFileData).toEqual({
        nonProjectFiles: {},
        projectFileMap: {
          mylib: {
            'index1.ts': {
              file: 'index1.ts',
              hash: 'hash1',
            },
          },
        },
      });
    });
  });

  describe('createCache', () => {
    it('should work with empty tsConfig', () => {
      _createCache(
        createNxJson({}),
        createPackageJsonDeps({}),
        {} as any,
        {},
        '',
        '',
        true,
        ''
      );
    });

    it('should work with no tsconfig', () => {
      const result = _createCache(
        createNxJson({}),
        createPackageJsonDeps({}),
        {} as any,
        undefined,
        '',
        '',
        true,
        ''
      );

      expect(result).toBeDefined();
    });
  });

  function createCache(p: Partial<FileMapCache>): FileMapCache {
    const defaults: FileMapCache = {
      version: '6.0',
      nxVersion: nxVersion,
      pathMappings: {
        mylib: ['libs/mylib/index.ts'],
      },
      nxJsonPlugins: [{ name: 'plugin', version: '1.0.0' }],
      fileMap: {
        nonProjectFiles: [],
        projectFileMap: {
          mylib: [],
        },
      },
      externalNodesHash: '',
      lockFileHash: '',
      typescriptResolvable: true,
      catalogsHash: '',
    };
    return { ...defaults, ...p };
  }

  function createPackageJsonDeps(
    p: Record<string, string>
  ): Record<string, string> {
    const defaults = {
      '@nx/workspace': '12.0.0',
      plugin: '1.0.0',
    };
    return { ...defaults, ...p };
  }

  function createProjectsConfiguration(
    p: any
  ): Record<string, ProjectConfiguration> {
    return { mylib: {}, ...p };
  }

  function createNxJson(p: Partial<NxJsonConfiguration>): NxJsonConfiguration {
    const defaults: NxJsonConfiguration = {
      workspaceLayout: {} as any,
      plugins: ['plugin'],
    };
    return { ...defaults, ...p };
  }

  function createTsConfigJson(paths?: { [k: string]: any }): any {
    const r = {
      compilerOptions: {
        paths: {
          mylib: ['libs/mylib/index.ts'],
        },
      },
    } as any;
    if (paths) {
      r.compilerOptions.paths = paths;
    }
    return r;
  }
});
