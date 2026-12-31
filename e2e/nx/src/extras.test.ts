import { parseJson } from '@nx/devkit';
import {
  checkFilesExist,
  cleanupProject,
  ensureDefined,
  isNotWindows,
  newProject,
  readFile,
  readJson,
  runCLI,
  uniq,
  updateFile,
  updateJson,
} from '@nx/e2e-utils';
import { join } from 'path';

describe('Extra Nx Misc Tests', () => {
  beforeAll(() =>
    newProject({
      packages: ['@nx/web', '@nx/eslint', '@nx/js', '@nx/react'],
    })
  );
  afterAll(() => cleanupProject());

  describe('Output Style', () => {
    it('should stream output', async () => {
      const myapp = 'abcdefghijklmon';
      runCLI(`generate @nx/web:app apps/${myapp}`);

      updateJson(join('apps', myapp, 'project.json'), (c) => {
        c.targets['inner'] = {
          command: 'echo inner',
        };
        c.targets['echo'] = {
          executor: 'nx:run-commands',
          options: {
            commands: ['echo 1', 'echo 2', `nx inner ${myapp}`],
            parallel: false,
          },
        };
        return c;
      });

      const withPrefixes = runCLI(`echo ${myapp} --output-style=stream`).split(
        isNotWindows() ? '\n' : '\r\n'
      );
      expect(withPrefixes).toContain(`${myapp}: 1`);
      expect(withPrefixes).toContain(`${myapp}: 2`);
      expect(withPrefixes).toContain(`${myapp}: inner`);

      const noPrefixes = runCLI(
        `echo ${myapp} --output-style=stream-without-prefixes`
      );
      expect(noPrefixes).not.toContain(`${myapp}: `);
    });
  });

  describe('Nx Plugins', () => {
    it('should use plugins defined in nx.json', () => {
      const nxJson = readJson('nx.json');
      nxJson.plugins = ['./tools/plugin'];
      updateFile('nx.json', JSON.stringify(nxJson));
      updateFile('test/project.txt', 'plugin-node');
      updateFile('test2/project.txt', 'plugin-node2');
      updateFile('test2/dependencies.txt', 'plugin-node');
      updateFile(
        'tools/plugin.js',
        `
      const { readFileSync } = require('fs');
      const { dirname } = require('path');
      module.exports = {
        createNodesV2: ['**/project.txt', (configFiles) => {
          const results = [];
          for (const configFile of configFiles) {
            const name = readFileSync(configFile, 'utf8');
            results.push([configFile, {
              projects: {
                [dirname(configFile)]: {
                  name: name,
                }
              }
            }]);
          }
          
          return results;
        }],
        createDependencies: () => {
          return [
            {
              
              source: 'plugin-node',
              /**
               * The name of a {@link ProjectGraphProjectNode} that the source project depends on
               */
              target: 'plugin-node2',
            
              type: 'implicit'
            }
          ];
        }
      };
    `
      );

      runCLI('graph --file project-graph.json');
      const projectGraphJson = readJson('project-graph.json');
      expect(projectGraphJson.graph.nodes['plugin-node']).toBeDefined();
      expect(projectGraphJson.graph.nodes['plugin-node2']).toBeDefined();
      expect(projectGraphJson.graph.dependencies['plugin-node']).toContainEqual(
        {
          type: 'implicit',
          source: 'plugin-node',
          target: 'plugin-node2',
        }
      );
    });

    it('should resolve stable project refs in dependsOn when a later plugin renames the referenced project', () => {
      // Scenario:
      // - A plugin infers two projects (project-a and project-b-original) from marker files.
      // - project-a has a dependsOn on "project-b-original" (the name the plugin used).
      // - A project.json at project-b's root renames it to "project-b-renamed".
      // - After all plugins run, project-a's dependsOn should reference the renamed project.

      const nxJson = readJson('nx.json');
      nxJson.plugins = ['./tools/stable-refs-plugin'];
      updateFile('nx.json', JSON.stringify(nxJson));

      // Marker files for the plugin to discover
      updateFile('proj-a/plugin-project.txt', 'project-a-original');
      updateFile('proj-b/plugin-project.txt', 'project-b-original');

      // project.json at proj-b's root renames the project — this simulates a
      // later plugin (or the project.json plugin) overwriting the name.
      updateFile(
        'proj-b/project.json',
        JSON.stringify({
          name: 'project-b-renamed',
          root: 'proj-b',
        })
      );

      // Plugin that reads the name from the marker file and creates projects with
      // a dependsOn cross-reference using the plugin-assigned name.
      updateFile(
        'tools/stable-refs-plugin.js',
        `
        const { readFileSync } = require('fs');
        const { dirname } = require('path');
        module.exports = {
          createNodesV2: ['**/plugin-project.txt', (configFiles) => {
            const results = [];
            // Collect all plugin-assigned names first so we can build cross-references.
            const byRoot = {};
            for (const configFile of configFiles) {
              const root = dirname(configFile);
              const name = readFileSync(configFile, 'utf8').trim();
              byRoot[root] = name;
            }
            for (const configFile of configFiles) {
              const root = dirname(configFile);
              const name = byRoot[root];
              const project = {
                root,
                name,
                targets: {
                  build: {
                    executor: 'nx:run-commands',
                    options: { command: 'echo built ' + name },
                  },
                },
              };
              // project-a depends on project-b using the plugin-assigned name.
              if (name === 'project-a-original') {
                project.targets.build.dependsOn = [
                  { projects: 'project-b-original', target: 'build' },
                ];
              }
              results.push([configFile, { projects: { [root]: project } }]);
            }
            return results;
          }],
        };
      `
      );

      runCLI('graph --file project-graph.json');
      const projectGraphJson = readJson('project-graph.json');

      // The plugin-created project at proj-a should still appear under its plugin name,
      // but project-b should now be known by the name from project.json.
      expect(projectGraphJson.graph.nodes['project-b-renamed']).toBeDefined();

      // Run project-a's build; if dependsOn was resolved correctly, project-b-renamed:build
      // will also be executed.
      const output = runCLI('build project-a-original');
      expect(output).toContain('project-b-renamed');
    });
  });

  describe('Run Commands', () => {
    const mylib = uniq('lib');
    beforeAll(() => {
      runCLI(`generate @nx/js:lib libs/${mylib}`);
    });

    it('should not override environment variables already set when setting a custom env file path', async () => {
      updateFile(
        `.env`,
        'SHARED_VAR=shared-root-value\nROOT_ONLY=root-only-value'
      );

      updateFile(
        `apps/${mylib}/.custom.env`,
        'SHARED_VAR=shared-nested-value\nNESTED_ONLY=nested-only-value'
      );

      const envFile = `apps/${mylib}/.custom.env`;
      runCLI(
        `generate @nx/workspace:run-commands echoEnvVariables --command=echo --envFile=${envFile} --project=${mylib}`
      );

      const command =
        process.platform === 'win32'
          ? `%SHARED_VAR% %ROOT_ONLY% %NESTED_ONLY%` // Windows
          : `$SHARED_VAR $ROOT_ONLY $NESTED_ONLY`;
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        config.targets.echoEnvVariables.options.command += ` ${command}`;
        return config;
      });

      const result = runCLI(`run ${mylib}:echoEnvVariables`);
      expect(result).toContain('shared-root-value');
      expect(result).not.toContain('shared-nested-value');
      expect(result).toContain('root-only-value');
      expect(result).toContain('nested-only-value');
    }, 120000);

    it('should pass options', async () => {
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        config.targets.echo = {
          command: 'echo --var1={args.var1}',
          options: {
            var1: 'a',
          },
        };
        return config;
      });

      const result = runCLI(`run ${mylib}:echo`, { silent: true });
      expect(result).toContain('--var1=a');
    }, 120000);

    it('should pass unknown options', async () => {
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        config.targets.echo = {
          command: 'echo',
          options: {
            var1: 'a',
          },
        };
        return config;
      });

      const result = runCLI(`run ${mylib}:echo`, { silent: true });
      expect(result).toContain('--var1=a');
    }, 120000);

    it('should interpolate provided arguments', async () => {
      const echoTarget = uniq('echo');
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        config.targets[echoTarget] = {
          executor: 'nx:run-commands',
          options: {
            commands: [
              'echo "Arguments:"',
              'echo "  var1: {args.var1}"',
              'echo "  var2: {args.var2}"',
              'echo "  hyphen: {args.var-hyphen}"',
              'echo "  camel: {args.varCamelCase}"',
              'echo ""',
            ],
          },
        };
        return config;
      });

      const result = runCLI(
        `run ${mylib}:${echoTarget} --var1=a --var2=b --var-hyphen=c --varCamelCase=d`
      );
      expect(result).toContain('var1: a');
      expect(result).toContain('var2: b');
      expect(result).toContain('hyphen: c');
      expect(result).toContain('camel: d');

      const resultArgs = runCLI(
        `run ${mylib}:${echoTarget} --args="--var1=a --var2=b --var-hyphen=c --varCamelCase=d"`
      );
      expect(resultArgs).toContain('var1: a');
      expect(resultArgs).toContain('var2: b');
      expect(resultArgs).toContain('hyphen: c');
      expect(resultArgs).toContain('camel: d');
    }, 120000);

    it('should fail when a process exits non-zero', async () => {
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        config.targets.error = {
          executor: 'nx:run-commands',
          options: {
            command: `exit 1`,
          },
        };
        return config;
      });

      expect(() => runCLI(`run ${mylib}:error`)).toThrow(
        expect.objectContaining({
          stderr: expect.stringContaining(
            'command "exit 1" exited with non-zero status code'
          ),
        })
      );
    });

    it('should fail and skip dependents when a command cannot start', () => {
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        config.targets['missing-env'] = {
          executor: 'nx:run-commands',
          options: {
            command: 'echo hi',
            envFile: `libs/${mylib}/.missing.env`,
          },
        };
        config.targets['after-missing-env'] = {
          executor: 'nx:run-commands',
          dependsOn: ['missing-env'],
          options: { command: 'echo DEPENDENT_RAN' },
        };
        return config;
      });

      // Summary, the default in an agent environment, prints no task output
      const output = runCLI(
        `run ${mylib}:after-missing-env --output-style=static`,
        { silenceError: true }
      );

      expect(runCLI.lastExitCode).toBe(1);
      expect(output.match(/no such file or directory/gi)).toHaveLength(1);
      expect(output).toContain(
        `Running target after-missing-env for project ${mylib} and 1 task it depends on failed`
      );
      expect(output).not.toContain('DEPENDENT_RAN');
    });

    it('run command should not break if output property is missing in options and arguments', async () => {
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        config.targets.lint ??= {};
        config.targets.lint.outputs = ['{options.outputFile}'];
        return config;
      });

      expect(() =>
        runCLI(`run ${mylib}:lint --format=json`, {
          silenceError: true,
        })
      ).not.toThrow();
    }, 1000000);

    it('should handle caching output directories containing trailing slashes', async () => {
      // this test relates to https://github.com/nrwl/nx/issues/10549
      // 'cp -a /path/dir/ dest/' operates differently to 'cp -a /path/dir dest/'
      // --> which means actual build works but subsequent populate from cache (using cp -a) does not
      // --> the fix is to remove trailing slashes to ensure consistent & expected behaviour

      const mylib = uniq('lib');

      const folder = `dist/libs/${mylib}/some-folder`;

      runCLI(`generate @nx/js:lib libs/${mylib}`);

      runCLI(
        `generate @nx/workspace:run-commands build --command=echo --outputs=${folder}/ --project=${mylib}`
      );

      const commands = [
        process.platform === 'win32'
          ? `mkdir ${folder}` // Windows
          : `mkdir -p ${folder}`,
        `echo dummy > ${folder}/dummy.txt`,
      ];
      updateJson(join('libs', mylib, 'project.json'), (config) => {
        delete config.targets.build.options.command;
        config.targets.build.options = {
          ...config.targets.build.options,
          parallel: false,
          commands: commands,
        };
        return config;
      });

      // confirm that it builds correctly
      runCLI(`build ${mylib}`);
      checkFilesExist(`${folder}/dummy.txt`);

      // confirm that it populates correctly from the cache
      runCLI(`build ${mylib}`);
      checkFilesExist(`${folder}/dummy.txt`);
    }, 120000);
  });

  describe('generate --quiet', () => {
    it('should not log tree operations or install tasks', () => {
      const output = runCLI('generate @nx/react:app --quiet test-project', {
        verbose: false,
      });
      expect(output).not.toContain('CREATE');
      expect(output).not.toContain('Installed');
    });
  });

  describe('Env File', () => {
    const libName = uniq('lib');

    beforeAll(() => {
      runCLI(
        `generate @nx/js:lib libs/${libName} --bundler=none --unitTestRunner=none --no-interactive`
      );
    });

    it('should have the right env', () => {
      updateFile(
        '.env',
        `FIRSTNAME="firstname"
LASTNAME="lastname"
NX_USERNAME=$FIRSTNAME $LASTNAME`
      );
      updateJson(join('libs', libName, 'project.json'), (config) => {
        config.targets.echo = {
          command: 'echo $NX_USERNAME',
        };
        return config;
      });
      let result = runCLI(`run ${libName}:echo`);
      expect(result).toContain('firstname lastname');

      updateFile('.env', (content) => {
        content = content.replace('firstname', 'firstname2');
        content = content.replace('lastname', 'lastname2');
        return content;
      });
      result = runCLI(`run ${libName}:echo`);
      expect(result).toContain('firstname2 lastname2');
    });

    it('should work with custom env file', () => {
      updateFile(`libs/${libName}/.custom1.env`, `hello="hello1"`);
      updateFile(`libs/${libName}/.custom2.env`, `hello="hello2"`);
      updateJson(join('libs', libName, 'project.json'), (config) => {
        config.targets.hello1 = {
          command: 'echo $hello',
          options: {
            envFile: `libs/${libName}/.custom1.env`,
          },
        };
        config.targets.hello2 = {
          command: 'echo $hello',
          options: {
            envFile: `libs/${libName}/.custom2.env`,
          },
        };
        return config;
      });
      let result = runCLI(`run ${libName}:hello1`);
      expect(result).toContain('hello1');
      result = runCLI(`run ${libName}:hello2`);
      expect(result).toContain('hello2');
      result = runCLI(`run-many --target=hello1,hello2`);
      expect(result).toContain('hello1');
      expect(result).toContain('hello2');
    });

    it('should resolve envFile references against the task env when run directly or forked', () => {
      updateFile('.env', (content) => `${content}\nNX_E2E_PORT=3000`);
      updateFile(`libs/${libName}/.env`, 'NX_E2E_PORT=5000');
      updateFile(
        `libs/${libName}/.serve.env`,
        'NX_E2E_URL=http://localhost:${NX_E2E_PORT}'
      );
      updateJson(join('libs', libName, 'project.json'), (config) => {
        config.targets['print-url'] = {
          command: 'echo "[$NX_E2E_PORT][$NX_E2E_URL]"',
          options: { envFile: `libs/${libName}/.serve.env` },
        };
        return config;
      });

      for (const env of [{}, { NX_RUN_COMMANDS_DIRECTLY: 'false' }]) {
        const result = runCLI(`run ${libName}:print-url --skip-nx-cache`, {
          env,
        });
        expect(result).toContain('[5000][http://localhost:5000]');
      }
    });
  });

  describe('task graph inputs', () => {
    const readExpandedTaskInputResponse = (): Record<
      string,
      Record<string, string[]>
    > =>
      parseJson(
        ensureDefined(
          readFile('static/environment.js').match(
            /window\.expandedTaskInputsResponse\s*=\s*(.*?);/
          ),
          'expandedTaskInputsResponse in environment.js'
        )[1]
      );

    const baseLib = 'lib-base-123';
    beforeAll(() => {
      runCLI(`generate @nx/js:lib libs/${baseLib}`);
    });

    it('should correctly expand default task inputs', () => {
      runCLI('graph --file=graph.html');

      const expandedInputs =
        readExpandedTaskInputResponse()[`${baseLib}:build`];

      // Executor
      expect(expandedInputs.external).toContain('npm:@nx/js');
      // Dependency of the executor package
      expect(expandedInputs.external).toContain('npm:@nx/devkit');

      // Don't include external nodes in the snapshot
      delete expandedInputs.external;
      expect(expandedInputs).toMatchSnapshot();
    });

    it('should correctly expand dependent task inputs', () => {
      const dependentLib = 'lib-dependent-123';
      runCLI(`generate @nx/js:lib libs/${dependentLib}`);

      updateJson(join('libs', baseLib, 'project.json'), (config) => {
        config.targets['build'].inputs = ['default', '^default'];
        config.implicitDependencies = [dependentLib];
        return config;
      });

      updateJson('nx.json', (json) => {
        json.namedInputs = {
          ...json.namedInputs,
          default: ['{projectRoot}/**/*'],
        };
        return json;
      });
      runCLI('graph --file=graph.html');

      const expandedInputs =
        readExpandedTaskInputResponse()[`${baseLib}:build`];

      // Executor
      expect(expandedInputs.external).toContain('npm:@nx/js');
      // Dependency of the executor package
      expect(expandedInputs.external).toContain('npm:@nx/devkit');

      // Don't include external nodes in the snapshot
      delete expandedInputs.external;
      expect(expandedInputs).toMatchSnapshot();
    });
  });
});
