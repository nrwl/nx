import type { NxJsonConfiguration, ProjectConfiguration } from '@nx/devkit';
import {
  checkFilesDoNotExist,
  cleanupProject,
  createNonNxProjectDirectory,
  ensureDefined,
  e2eCwd,
  getPackageManagerCommand,
  getPublishedVersion,
  getSelectedPackageManager,
  getStrippedEnvironmentVariables,
  isNotWindows,
  killProcessAndPorts,
  newProject,
  packageInstall,
  readFile,
  readJson,
  removeFile,
  runCLI,
  runCLIAsync,
  runCommand,
  runCommandAsync,
  runCommandUntil,
  tmpProjPath,
  uniq,
  updateFile,
  updateJson,
} from '@nx/e2e-utils';
import { existsSync, renameSync, writeFileSync } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import { ensureDirSync } from 'fs-extra';
import * as path from 'path';
import { major } from 'semver';
import { join } from 'path';
import { angularDevkitVersion } from '@nx/angular/internal';

describe('Nx Commands', () => {
  beforeAll(() =>
    newProject({
      keepBackup: true,
      packages: [
        '@nx/angular',
        '@nx/eslint',
        '@nx/jest',
        '@nx/next',
        '@nx/playwright',
        '@nx/vite',
        '@nx/vitest',
        '@nx/web',
        '@nx/webpack',
      ],
    })
  );

  afterAll(() => cleanupProject());

  it('should isolate async commands from the parent Nx invocation', async () => {
    const original = process.env.NX_CLI_SET;
    process.env.NX_CLI_SET = 'true';
    try {
      const { stdout } = await runCommandAsync(
        `node -e "console.log(process.env.NX_CLI_SET || 'unset')"`
      );
      expect(stdout.trim()).toBe('unset');
    } finally {
      if (original === undefined) {
        delete process.env.NX_CLI_SET;
      } else {
        process.env.NX_CLI_SET = original;
      }
    }
  });

  describe('show', () => {
    it('should show the list of projects', async () => {
      const app1 = uniq('myapp');
      const app2 = uniq('myapp');
      expect(
        runCLI('show projects').replace(/.*nx show projects( --verbose)?\n/, '')
      ).toEqual('');

      runCLI(`generate @nx/web:app apps/${app1} --tags e2etag`);
      runCLI(`generate @nx/web:app apps/${app2}`);

      const rootProject = readJson('package.json').name;
      const s = runCLI('show projects').trim().split('\n');

      expect(s).toEqual(
        expect.arrayContaining([
          app1,
          app2,
          `${app1}-e2e`,
          `${app2}-e2e`,
          rootProject,
        ])
      );
      expect(s).toHaveLength(5);

      const withTag = JSON.parse(runCLI('show projects -p tag:e2etag --json'));
      expect(withTag).toEqual([app1]);

      const withTargets = JSON.parse(
        runCLI('show projects --with-target e2e --json')
      );
      expect(withTargets).toEqual(
        expect.arrayContaining([`${app1}-e2e`, `${app2}-e2e`])
      );
      expect(withTargets.length).toEqual(2);
    });

    it('should show detailed project info', () => {
      const app = uniq('myapp');
      runCLI(
        `generate @nx/web:app apps/${app} --bundler=webpack --unitTestRunner=vitest --linter=eslint`
      );
      const project: ProjectConfiguration = JSON.parse(
        runCLI(`show project ${app} --json`)
      );
      const targets = ensureDefined(project.targets, 'project targets');
      expect(targets.build).toBeDefined();
      expect(targets.lint).toBeDefined();
    });

    it('should open project details view', async () => {
      const app = uniq('myapp');
      runCLI(`generate @nx/web:app apps/${app}`);
      let url: string | undefined;
      let port: number | undefined;
      const childProcess = await runCommandUntil(
        `show project ${app} --web --open=false`,
        (output) => {
          console.log(output);
          // output should contain 'Project graph started at http://127.0.0.1:{port}'
          if (output.includes('Project graph started at http://')) {
            const match = /https?:\/\/[\d.]+:(?<port>\d+)/.exec(output);
            if (match) {
              port = parseInt(match[1]);
              url = match[0];
              return true;
            }
          }
          return false;
        }
      );
      // Check that url is alive
      const response = await fetch(ensureDefined(url, 'project graph url'));
      expect(response.status).toEqual(200);
      await killProcessAndPorts(
        childProcess.pid,
        ensureDefined(port, 'project graph port')
      );
    }, 700000);

    describe('show target', () => {
      let app: string;

      beforeAll(() => {
        app = uniq('targetapp');
        runCLI(
          `generate @nx/web:app apps/${app} --bundler=webpack --unitTestRunner=vitest --linter=eslint`
        );
        // Add a production configuration so the `-c production` test has something to resolve
        updateJson(`apps/${app}/project.json`, (json) => {
          json.targets ??= {};
          json.targets.build ??= {};
          json.targets.build.configurations ??= {};
          json.targets.build.configurations.production = {
            optimization: true,
          };
          return json;
        });
      });

      /**
       * Replace the random app name with a stable placeholder so
       * snapshot output is deterministic across runs.
       */
      function normalizeOutput(output: string): string {
        return output.replaceAll(app, '<APP>');
      }

      it('should show resolved target configuration', () => {
        const result = JSON.parse(runCLI(`show target ${app}:build --json`));
        expect(result.project).toBe(app);
        expect(result.target).toBe('build');
        expect(result.executor).toBeDefined();
        expect(result.options).toBeDefined();
        expect(result.cache).toBeDefined();
        expect(result.parallelism).toBeDefined();
      });

      it('should show target configuration with a specific config', () => {
        const result = JSON.parse(
          runCLI(`show target ${app}:build -c production --json`)
        );
        expect(result.project).toBe(app);
        expect(result.target).toBe('build');
        expect(result.configuration).toBe('production');
      });

      it('should list resolved input files', () => {
        const result = JSON.parse(
          runCLI(`show target inputs ${app}:build --json`)
        );
        expect(result.project).toBe(app);
        expect(result.target).toBe('build');
        expect(result.files).toBeDefined();
        expect(Array.isArray(result.files)).toBe(true);
        expect(result.files.length).toBeGreaterThan(0);
      });

      it('should list resolved output paths', () => {
        const result = JSON.parse(
          runCLI(`show target outputs ${app}:build --json`)
        );
        expect(result.project).toBe(app);
        expect(result.target).toBe('build');
        expect(result.outputPaths).toBeDefined();
        expect(Array.isArray(result.outputPaths)).toBe(true);
        expect(result.outputPaths.length).toBeGreaterThan(0);
      });

      it('should check a matching input file and exit 0', () => {
        const result = runCLI(
          `show target inputs ${app}:build --check apps/${app}/src/main.ts`,
          { silenceError: true }
        );
        expect(result).toContain('is an input');
        expect(runCLI.lastExitCode).toBe(0);
      });

      it('should report non-matching input file and exit 1', () => {
        const result = runCLI(
          `show target inputs ${app}:build --check definitely/not/an/input.xyz`,
          { silenceError: true }
        );
        expect(result).toContain('is not an input');
        expect(runCLI.lastExitCode).toBe(1);
      });

      it('should check a matching output path and exit 0', () => {
        const result = runCLI(
          `show target outputs ${app}:build --check dist/apps/${app}/main.js`,
          { silenceError: true }
        );
        expect(result).toContain('is an output');
        expect(runCLI.lastExitCode).toBe(0);
      });

      it('should report non-matching output path and exit 1', () => {
        const result = runCLI(
          `show target outputs ${app}:build --check definitely/not/an/output`,
          { silenceError: true }
        );
        expect(result).toContain('is not an output');
        expect(runCLI.lastExitCode).toBe(1);
      });

      it('should check a directory containing input files and exit 0', () => {
        const result = runCLI(
          `show target inputs ${app}:build --check apps/${app}/src`,
          { silenceError: true }
        );
        expect(result).toContain('is a directory containing');
        expect(result).toContain('input file(s)');
        expect(runCLI.lastExitCode).toBe(0);
      });

      it('should error when target not found', () => {
        const output = runCLI(`show target ${app}:nonexistent`, {
          silenceError: true,
        });
        expect(output).toContain('nonexistent');
        expect(output).toContain('not found');
      });

      it('should error when --check is used without a value', () => {
        const output = runCLI(`show target inputs ${app}:build --check`, {
          silenceError: true,
        });
        expect(output).toContain('Not enough arguments following: check');
      });

      describe('human-readable output', () => {
        beforeAll(() => {
          runCLI(`build ${app}`);
        });

        for (const variant of ['pnpm', 'npm-and-yarn']) {
          const selectedVariant =
            getSelectedPackageManager() === 'pnpm' ? 'pnpm' : 'npm-and-yarn';
          // Register the other variant as skipped so Jest retains its snapshot.
          const test = variant === selectedVariant ? it : it.skip;
          test(`should render target info: ${variant}`, () => {
            const output = normalizeOutput(
              runCLI(`show target ${app}:build`, { verbose: false })
            );
            expect(output).toMatchSnapshot();
          });
        }

        it('should render output paths', () => {
          const output = normalizeOutput(
            runCLI(`show target outputs ${app}:build`)
          );
          expect(output).toMatchSnapshot();
        });

        it('should render matching --check input', () => {
          const output = normalizeOutput(
            runCLI(
              `show target inputs ${app}:build --check apps/${app}/src/main.ts`
            )
          );
          expect(output).toMatchSnapshot();
        });

        it('should render non-matching --check input', () => {
          const result = runCLI(
            `show target inputs ${app}:build --check definitely/not/an/input.xyz`,
            { silenceError: true }
          );
          expect(normalizeOutput(result)).toMatchSnapshot();
        });

        it('should render matching --check output', () => {
          const output = normalizeOutput(
            runCLI(`show target outputs ${app}:build --check dist/apps/${app}`)
          );
          expect(output).toMatchSnapshot();
        });

        it('should render non-matching --check output', () => {
          const result = runCLI(
            `show target outputs ${app}:build --check definitely/not/an/output`,
            { silenceError: true }
          );
          expect(normalizeOutput(result)).toMatchSnapshot();
        });

        it('should render directory containing inputs', () => {
          const result = runCLI(
            `show target inputs ${app}:build --check apps/${app}/src`,
            { silenceError: true }
          );
          expect(normalizeOutput(result)).toMatchSnapshot();
        });

        it('should render grouped output when checking multiple inputs', () => {
          const result = runCLI(
            `show target inputs ${app}:build --check apps/${app}/src/main.ts apps/${app}/src/app/app.element.ts definitely/not/an/input.xyz`,
            { silenceError: true }
          );
          expect(normalizeOutput(result)).toMatchSnapshot();
        });

        it('should render grouped output when checking multiple outputs', () => {
          const result = runCLI(
            `show target outputs ${app}:build --check dist/apps/${app}/main.js definitely/not/an/output`,
            { silenceError: true }
          );
          expect(normalizeOutput(result)).toMatchSnapshot();
        });
      });

      describe('command syntax equivalence', () => {
        it('should produce the same JSON from both target info syntaxes', () => {
          const subcommandFirst = JSON.parse(
            runCLI(`show target ${app}:build --json`)
          );
          // The alternative syntax places target identifier first, subcommand second
          // show target <project:target> is the default/info handler
          expect(subcommandFirst.project).toBe(app);
          expect(subcommandFirst.target).toBe('build');
        });

        it('should produce the same inputs JSON from both syntaxes', () => {
          const subcommandFirst = JSON.parse(
            runCLI(`show target inputs ${app}:build --json`)
          );
          const targetFirst = JSON.parse(
            runCLI(`show target ${app}:build inputs --json`)
          );
          expect(subcommandFirst).toEqual(targetFirst);
        });

        it('should produce the same outputs JSON from both syntaxes', () => {
          const subcommandFirst = JSON.parse(
            runCLI(`show target outputs ${app}:build --json`)
          );
          const targetFirst = JSON.parse(
            runCLI(`show target ${app}:build outputs --json`)
          );
          expect(subcommandFirst).toEqual(targetFirst);
        });

        it('should produce the same --check result and exit code from both input syntaxes', () => {
          const subcommandFirst = runCLI(
            `show target inputs ${app}:build --check apps/${app}/src/main.ts`,
            { silenceError: true }
          );
          const subcommandFirstExitCode = runCLI.lastExitCode;
          const targetFirst = runCLI(
            `show target ${app}:build inputs --check apps/${app}/src/main.ts`,
            { silenceError: true }
          );
          const targetFirstExitCode = runCLI.lastExitCode;
          expect(subcommandFirst).toEqual(targetFirst);
          expect(subcommandFirstExitCode).toEqual(targetFirstExitCode);
        });

        it('should produce the same --check result and exit code from both output syntaxes', () => {
          const subcommandFirst = runCLI(
            `show target outputs ${app}:build --check dist/apps/${app}/main.js`,
            { silenceError: true }
          );
          const subcommandFirstExitCode = runCLI.lastExitCode;
          const targetFirst = runCLI(
            `show target ${app}:build outputs --check dist/apps/${app}/main.js`,
            { silenceError: true }
          );
          const targetFirstExitCode = runCLI.lastExitCode;
          expect(subcommandFirst).toEqual(targetFirst);
          expect(subcommandFirstExitCode).toEqual(targetFirstExitCode);
        });
      });
    });

    it('should find alternative port when default port is occupied', async () => {
      const app = uniq('myapp');
      runCLI(`generate @nx/web:app apps/${app}`);

      const http = require('http');

      // Create a server that occupies the default port 4211
      const blockingServer = http.createServer(
        (req: IncomingMessage, res: ServerResponse) => {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('blocking server');
        }
      );

      await new Promise<void>((resolve) => {
        blockingServer.listen(4211, '127.0.0.1', () => {
          console.log('Blocking server started on port 4211');
          resolve();
        });
      });

      let url: string | undefined;
      let port: number | undefined;
      let foundAlternativePort = false;

      try {
        const childProcess = await runCommandUntil(
          `show project ${app} --web --open=false`,
          (output) => {
            console.log(output);
            // Should find alternative port and show message about port being in use
            if (output.includes('Port 4211 was already in use, using port')) {
              foundAlternativePort = true;
            }
            // output should contain 'Project graph started at http://127.0.0.1:{port}'
            if (output.includes('Project graph started at http://')) {
              const match = /https?:\/\/[\d.]+:(?<port>\d+)/.exec(output);
              if (match) {
                port = parseInt(match[1]);
                url = match[0];
                return true;
              }
            }
            return false;
          }
        );

        // Verify that an alternative port was found
        expect(foundAlternativePort).toBe(true);
        expect(port).not.toBe(4211);
        expect(port).toBeGreaterThan(4211);

        // Check that url is alive
        const response = await fetch(ensureDefined(url, 'project graph url'));
        expect(response.status).toEqual(200);

        await killProcessAndPorts(
          childProcess.pid,
          ensureDefined(port, 'project graph port')
        );
      } finally {
        // Clean up the blocking server
        blockingServer.close();
      }
    }, 700000);
  });

  describe('report and list', () => {
    it(`should report package versions`, async () => {
      const reportOutput = runCLI('report');

      expect(reportOutput).toEqual(
        expect.stringMatching(
          new RegExp(`\@nx\/workspace.*:.*${getPublishedVersion()}`)
        )
      );
      expect(reportOutput).toContain('@nx/workspace');
    }, 120000);

    it(`should list plugins`, async () => {
      let listOutput = runCLI('list');

      expect(listOutput).toContain('NX   Installed plugins');

      // just check for some, not all
      expect(listOutput).toContain('@nx/workspace');

      // temporarily make it look like this isn't installed
      // For pnpm, we need to rename the actual package in .pnpm directory, not just the symlink
      const { readdirSync, statSync } = require('fs');
      const pnpmDir = tmpProjPath('node_modules/.pnpm');
      let renamedPnpmEntry = null;

      if (require('fs').existsSync(pnpmDir)) {
        const entries = readdirSync(pnpmDir);
        const nextEntries = entries.filter((entry: string) =>
          entry.includes('nx+next@')
        );

        // Rename all nx+next entries
        const renamedEntries = [];
        for (const entry of nextEntries) {
          const tmpName = entry.replace('@nx+next@', 'tmp_nx_next_');
          renameSync(
            tmpProjPath(`node_modules/.pnpm/${entry}`),
            tmpProjPath(`node_modules/.pnpm/${tmpName}`)
          );
          renamedEntries.push(entry);
        }
        renamedPnpmEntry = renamedEntries;
      }

      // Also rename the symlink
      if (require('fs').existsSync(tmpProjPath('node_modules/@nx/next'))) {
        renameSync(
          tmpProjPath('node_modules/@nx/next'),
          tmpProjPath('node_modules/@nx/next_tmp')
        );
      }

      listOutput = runCLI('list');
      expect(listOutput).toContain('NX   Also available');

      // look for specific plugin
      listOutput = runCLI('list @nx/workspace');

      expect(listOutput).toContain('Capabilities in @nx/workspace');

      // check for schematics
      expect(listOutput).toContain('workspace');
      expect(listOutput).toContain('library');

      // check for builders
      expect(listOutput).toContain('run-commands');

      listOutput = runCLI('list @nx/angular');

      expect(listOutput).toContain('Capabilities in @nx/angular');

      expect(listOutput).toContain('library');
      expect(listOutput).toContain('component');

      // check for builders
      expect(listOutput).toContain('package');

      // look for uninstalled core plugin
      listOutput = runCLI('list @nx/next');

      expect(listOutput).toContain('NX   @nx/next is not currently installed');

      // look for an unknown plugin
      listOutput = runCLI('list @wibble/fish');

      expect(listOutput).toContain(
        'NX   @wibble/fish is not currently installed'
      );

      // put back the @nx/next module (or all the other e2e tests after this will fail)
      if (renamedPnpmEntry && Array.isArray(renamedPnpmEntry)) {
        for (const entry of renamedPnpmEntry) {
          const tmpName = entry.replace('@nx+next@', 'tmp_nx_next_');
          renameSync(
            tmpProjPath(`node_modules/.pnpm/${tmpName}`),
            tmpProjPath(`node_modules/.pnpm/${entry}`)
          );
        }
      }

      if (require('fs').existsSync(tmpProjPath('node_modules/@nx/next_tmp'))) {
        renameSync(
          tmpProjPath('node_modules/@nx/next_tmp'),
          tmpProjPath('node_modules/@nx/next')
        );
      }
    }, 120000);

    it('should list plugins as JSON with --json flag', () => {
      const jsonOutput = runCLI('list --json');
      const parsed = JSON.parse(jsonOutput);

      expect(parsed.installedPlugins).toBeDefined();
      expect(Array.isArray(parsed.installedPlugins)).toBe(true);
      expect(parsed.localWorkspacePlugins).toBeDefined();
      expect(Array.isArray(parsed.localWorkspacePlugins)).toBe(true);

      const workspacePlugin = parsed.installedPlugins.find(
        (p: { name: string }) => p.name === '@nx/workspace'
      );
      expect(workspacePlugin).toBeDefined();
      expect(workspacePlugin.path).toBeDefined();
      expect(workspacePlugin.capabilities).toBeDefined();
      expect(Array.isArray(workspacePlugin.capabilities)).toBe(true);
    }, 120000);

    it('should list plugin capabilities as JSON with --json flag', () => {
      const jsonOutput = runCLI('list @nx/js --json');
      const parsed = JSON.parse(jsonOutput);

      expect(parsed.name).toBe('@nx/js');
      expect(parsed.path).toContain('node_modules/@nx/js');

      // check generator values
      const libGen = parsed.generators['library'];
      expect(libGen).toBeDefined();
      expect(libGen.description).toEqual(expect.any(String));
      expect(libGen.path).toContain('node_modules/@nx/js');
      expect(libGen.schema).toContain('node_modules/@nx/js');
      expect(libGen.schema).toContain('schema.json');

      // check executor values
      const tscExec = parsed.executors['tsc'];
      expect(tscExec).toBeDefined();
      expect(tscExec.description).toEqual(expect.any(String));
      expect(tscExec.path).toContain('node_modules/@nx/js');
      expect(tscExec.schema).toContain('node_modules/@nx/js');
      expect(tscExec.schema).toContain('schema.json');
    }, 120000);
  });

  describe('format', () => {
    const myapp = uniq('myapp');
    const mylib = uniq('mylib');

    beforeAll(async () => {
      runCLI(`generate @nx/web:app apps/${myapp}`);
      runCLI(`generate @nx/js:lib libs/${mylib}`);
    });

    beforeEach(() => {
      updateFile(
        `apps/${myapp}/src/main.ts`,
        `
       const x = 1111;
  `
      );

      updateFile(
        `apps/${myapp}/src/app/app.element.spec.ts`,
        `
       const y = 1111;
  `
      );

      updateFile(
        `apps/${myapp}/src/app/app.element.ts`,
        `
       const z = 1111;
  `
      );

      updateFile(
        `libs/${mylib}/index.ts`,
        `
       const x = 1111;
  `
      );
      updateFile(
        `libs/${mylib}/src/${mylib}.spec.ts`,
        `
       const y = 1111;
  `
      );

      updateFile(
        `README.md`,
        `
       my new readme;
  `
      );
    });

    it('should check libs and apps specific files', async () => {
      if (isNotWindows()) {
        const stdout = runCLI(
          `format:check --files="libs/${mylib}/index.ts" --libs-and-apps`,
          { silenceError: true }
        );
        expect(stdout).toContain(path.normalize(`libs/${mylib}/index.ts`));
        expect(stdout).toContain(
          path.normalize(`libs/${mylib}/src/${mylib}.spec.ts`)
        );
        expect(stdout).not.toContain(path.normalize(`README.md`)); // It will be contained only in case of exception, that we fallback to all

        // package.json affects every project, the workspace root project included, so README.md is checked here even without a fallback.
        // The lib file shows the command didn't fail, and the missing message shows it didn't fall back to all files.
        const withPackageJson = runCLI(
          `format:check --files="libs/${mylib}/index.ts,package.json" --libs-and-apps`,
          { silenceError: true, redirectStderr: true }
        );
        expect(withPackageJson).toContain(
          path.normalize(`libs/${mylib}/index.ts`)
        );
        expect(withPackageJson).not.toContain(
          'Defaulting to all files pattern'
        );
      }
    }, 90000);

    it('should check specific project', async () => {
      if (isNotWindows()) {
        const stdout = runCLI(`format:check --projects=${myapp}`, {
          silenceError: true,
        });
        expect(stdout).toContain(path.normalize(`apps/${myapp}/src/main.ts`));
        expect(stdout).toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.ts`)
        );
        expect(stdout).toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.spec.ts`)
        );
        expect(stdout).not.toContain(path.normalize(`libs/${mylib}/index.ts`));
        expect(stdout).not.toContain(
          path.normalize(`libs/${mylib}/src/${mylib}.spec.ts`)
        );
        expect(stdout).not.toContain(path.normalize(`README.md`));
      }
    }, 90000);

    it('should check multiple projects', async () => {
      if (isNotWindows()) {
        const stdout = runCLI(`format:check --projects=${myapp},${mylib}`, {
          silenceError: true,
        });
        expect(stdout).toContain(path.normalize(`apps/${myapp}/src/main.ts`));
        expect(stdout).toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.spec.ts`)
        );
        expect(stdout).toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.ts`)
        );
        expect(stdout).toContain(path.normalize(`libs/${mylib}/index.ts`));
        expect(stdout).toContain(
          path.normalize(`libs/${mylib}/src/${mylib}.spec.ts`)
        );
        expect(stdout).not.toContain(path.normalize(`README.md`));
      }
    }, 90000);

    it('should check all', async () => {
      if (isNotWindows()) {
        const stdout = runCLI(`format:check --all`, { silenceError: true });
        expect(stdout).toContain(path.normalize(`apps/${myapp}/src/main.ts`));
        expect(stdout).toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.spec.ts`)
        );
        expect(stdout).toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.ts`)
        );
        expect(stdout).toContain(path.normalize(`libs/${mylib}/index.ts`));
        expect(stdout).toContain(
          path.normalize(`libs/${mylib}/src/${mylib}.spec.ts`)
        );
        expect(stdout).toContain(path.normalize(`README.md`));
      }
    }, 90000);

    it('should throw error if passing both projects and --all param', async () => {
      if (isNotWindows()) {
        const { stderr } = await runCLIAsync(
          `format:check --projects=${myapp},${mylib} --all`,
          {
            silenceError: true,
          }
        );
        expect(stderr).toContain(
          'Arguments all and projects are mutually exclusive'
        );
      }
    }, 90000);

    it('should reformat the code', async () => {
      if (isNotWindows()) {
        runCLI(
          `format:write --files="apps/${myapp}/src/app/app.element.spec.ts,apps/${myapp}/src/app/app.element.ts"`
        );
        const stdout = runCLI('format:check --all', { silenceError: true });
        expect(stdout).toContain(path.normalize(`apps/${myapp}/src/main.ts`));
        expect(stdout).not.toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.spec.ts`)
        );
        expect(stdout).not.toContain(
          path.normalize(`apps/${myapp}/src/app/app.element.ts`)
        );

        runCLI('format:write --all');
        expect(runCLI('format:check --all')).not.toContain(
          path.normalize(`apps/${myapp}/src/main.ts`)
        );
      }
    }, 300000);
  });

  it('should report graph errors to a process waiting on another graph build', async () => {
    const started = 'slow-graph-plugin.started';
    const originalNxJson = readFile('nx.json');
    updateFile(
      'tools/slow-graph-plugin.js',
      `
      const { readFileSync, writeFileSync } = require('fs');
      const { join } = require('path');
      exports.createNodesV2 = [
        'slow-graph-plugin.json',
        async (files, _options, context) => {
          writeFileSync(join(context.workspaceRoot, '${started}'), '');
          await new Promise((resolve) => setTimeout(resolve, 10_000));
          for (const file of files) {
            try {
              JSON.parse(readFileSync(join(context.workspaceRoot, file), 'utf-8'));
            } catch (e) {
              throw new Error(\`\${file} is not valid JSON: \${e.message}\`);
            }
          }
          return [];
        },
      ];
      `
    );
    updateFile('slow-graph-plugin.json', '{ "name": ');
    updateJson('nx.json', (json) => {
      json.plugins = [...(json.plugins ?? []), './tools/slow-graph-plugin.js'];
      return json;
    });
    const env = {
      ...getStrippedEnvironmentVariables(),
      NX_ISOLATE_PLUGINS: 'false',
    };

    try {
      const builder = runCLIAsync('show projects', {
        daemon: false,
        silenceError: true,
        env,
      });
      const deadline = Date.now() + 120_000;
      while (!existsSync(tmpProjPath(started))) {
        if (Date.now() > deadline) {
          throw new Error(`The slow plugin never wrote ${started}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const waiter = runCLIAsync('show projects', {
        daemon: false,
        silenceError: true,
        verbose: true,
        env,
      });

      const [built, waited] = await Promise.all([builder, waiter]);

      expect(built.combinedOutput).toContain(
        'slow-graph-plugin.json is not valid JSON'
      );
      expect(waited.combinedOutput).toContain(
        'Waiting for graph construction in another process to complete'
      );
      expect(waited.combinedOutput).toContain(
        'slow-graph-plugin.json is not valid JSON'
      );
      expect(waited.combinedOutput).not.toMatch(/^\s*undefined\s*$/m);
    } finally {
      updateFile('nx.json', originalNxJson);
      removeFile('tools/slow-graph-plugin.js');
      removeFile('slow-graph-plugin.json');
      removeFile(started);
    }
  }, 300_000);

  it('should show help if no command provided', () => {
    const output = runCLI('', { silenceError: true });
    expect(output).toContain('Smart Monorepos · Fast Builds');
    expect(output).toContain('Commands:');
  });
});

// TODO(colum): Change the fetcher to allow incremental migrations over multiple versions, allowing for beforeAll
describe('migrate', () => {
  beforeEach(() => {
    newProject({
      keepBackup: true,
      packages: [],
    });

    // Synthetic migrations use Angular schematics and workspace utilities.
    // Install before patching Nx below, since installs can replace that patch.
    packageInstall(
      '@angular-devkit/core @angular-devkit/schematics @schematics/angular',
      undefined,
      angularDevkitVersion
    );

    updateFile(
      `./node_modules/migrate-parent-package/package.json`,
      JSON.stringify({
        version: '1.0.0',
        name: 'migrate-parent-package',
        'nx-migrations': './migrations.json',
      })
    );

    updateFile(
      `./node_modules/migrate-parent-package/migrations.json`,
      JSON.stringify({
        schematics: {
          run11: {
            version: '1.1.0',
            description: '1.1.0',
            factory: './run11',
          },
        },
        generators: {
          run20: {
            version: '2.0.0',
            description: '2.0.0',
            implementation: './run20',
          },
        },
      })
    );

    updateFile(
      `./node_modules/migrate-parent-package/run11.js`,
      `
        var angular_devkit_core1 = require("@angular-devkit/core");
        exports.default = function default_1() {
          return function(host) {
            host.create('file-11', 'content11')
          }
        }
        `
    );

    updateFile(
      `./node_modules/migrate-parent-package/run20.js`,
      `
        exports.default = function (host) {
           host.write('file-20', 'content20')
        }
        `
    );

    updateFile(
      `./node_modules/migrate-child-package/package.json`,
      JSON.stringify({
        name: 'migrate-child-package',
        version: '1.0.0',
      })
    );

    updateFile(
      './node_modules/nx/dist/src/command-line/migrate/migrate.js',
      (content) => {
        const start = content.indexOf('// testing-fetch-start');
        const end = content.indexOf('// testing-fetch-end');

        const before = content.substring(0, start);
        const after = content.substring(end);
        const newFetch = `
             function createFetcher(logger) {
              return function fetch(packageName) {
                if (packageName === 'migrate-parent-package') {
                  return Promise.resolve({
                    version: '2.0.0',
                    generators: {
                      'run11': {
                        version: '1.1.0'
                      },
                      'run20': {
                        version: '2.0.0',
                        cli: 'nx'
                      }
                    },
                    packageJsonUpdates: {
                      'run-11': {version: '1.1.0', packages: {
                        'migrate-child-package': {version: '9.0.0', alwaysAddToPackageJson: true},
                        'migrate-child-package-2': {version: '9.0.0', alwaysAddToPackageJson: false},
                        'migrate-child-package-3': {version: '9.0.0', addToPackageJson: false},
                        'migrate-child-package-4': {version: '9.0.0', addToPackageJson: 'dependencies'},
                        'migrate-child-package-5': {version: '9.0.0', addToPackageJson: 'devDependencies'},
                        'react': {version: '18.2.0', addToPackageJson: false},
                        'react-dom': {version: '18.2.0', addToPackageJson: false},
                        'lodash': {version: '4.17.21', addToPackageJson: false},
                      }},
                    }
                  });
                } else if (packageName === 'nx-token-migration-package') {
                  return Promise.resolve({
                    version: '2.0.0',
                    generators: {
                      'some-migration': {
                        version: '2.0.0'
                      }
                    }
                  });
                } else if (packageName === 'react') {
                  return Promise.resolve({version: '18.2.0'});
                } else if (packageName === 'react-dom') {
                  return Promise.resolve({version: '18.2.0'});
                } else if (packageName === 'lodash') {
                  return Promise.resolve({version: '4.17.21'});
                } else {
                  return Promise.resolve({version: '9.0.0'});
                }
              }
            }
            `;

        return `${before}${newFetch}${after}`;
      }
    );
  });

  it('should run migrations', () => {
    // Ensure package.json has a trailing newline so migration can preserve it
    const packageJsonContent = readFile('package.json');
    if (!packageJsonContent.endsWith('\n')) {
      updateFile('package.json', packageJsonContent + '\n');
    }

    updateJson('nx.json', (j: NxJsonConfiguration) => {
      j.installation = {
        version: getPublishedVersion(),
        plugins: {
          'migrate-child-package': '1.0.0',
        },
      };
      return j;
    });
    runCLI(
      'migrate migrate-parent-package@2.0.0 --from="migrate-parent-package@1.0.0"',
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );

    // updates package.json
    const packageJson = readJson(`package.json`);
    expect(packageJson.dependencies['migrate-child-package']).toEqual('9.0.0');
    expect(
      packageJson.dependencies['migrate-child-package-2']
    ).not.toBeDefined();
    expect(
      packageJson.dependencies['migrate-child-package-3']
    ).not.toBeDefined();
    expect(packageJson.dependencies['migrate-child-package-4']).toEqual(
      '9.0.0'
    );
    expect(packageJson.devDependencies['migrate-child-package-5']).toEqual(
      '9.0.0'
    );
    const nxJson: NxJsonConfiguration = readJson(`nx.json`);
    expect(
      ensureDefined(
        nxJson.installation?.plugins,
        'nx.json installation plugins'
      )['migrate-child-package']
    ).toEqual('9.0.0');
    // should keep new line on package
    const packageContent = readFile('package.json');
    console.log('[DEBUG]: Package contents', packageContent);
    expect(packageContent.charCodeAt(packageContent.length - 1)).toEqual(10);

    // creates migrations.json
    const migrationsJson = readJson(`migrations.json`);
    expect(migrationsJson).toEqual({
      migrations: [
        {
          package: 'migrate-parent-package',
          version: '1.1.0',
          name: 'run11',
        },
        {
          package: 'migrate-parent-package',
          version: '2.0.0',
          name: 'run20',
          cli: 'nx',
        },
      ],
    });

    // runs migrations
    runCLI('migrate --run-migrations=migrations.json', {
      env: {
        NX_MIGRATE_SKIP_INSTALL: 'true',
        NX_MIGRATE_USE_LOCAL: 'true',
      },
    });
    expect(readFile('file-11')).toEqual('content11');
    expect(readFile('file-20')).toEqual('content20');
  });

  it('should run migrations and create individual git commits when createCommits is enabled', () => {
    runCLI(
      'migrate migrate-parent-package@2.0.0 --from="migrate-parent-package@1.0.0"',
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );

    // runs migrations with createCommits enabled
    runCLI('migrate --run-migrations=migrations.json --create-commits', {
      env: {
        NX_MIGRATE_SKIP_INSTALL: 'true',
        NX_MIGRATE_USE_LOCAL: 'true',
      },
    });

    const recentCommits = runCommand('git --no-pager log --oneline -n 10');

    expect(recentCommits).toContain('chore: [nx migration] run11');
    expect(recentCommits).toContain('chore: [nx migration] run20');
  });

  it('should run migrations and create individual git commits using a provided custom commit prefix', () => {
    runCLI(
      'migrate migrate-parent-package@2.0.0 --from="migrate-parent-package@1.0.0"',
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );

    runCLI(
      `migrate --run-migrations=migrations.json --create-commits --commit-prefix="chore(core): AUTOMATED - "`,
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );

    const recentCommits = runCommand('git --no-pager log --oneline -n 10');

    expect(recentCommits).toContain('chore(core): AUTOMATED - run11');
    expect(recentCommits).toContain('chore(core): AUTOMATED - run20');
  });

  it('should run a single migration with --run-migration without recording run state', () => {
    runCLI(
      'migrate migrate-parent-package@2.0.0 --from="migrate-parent-package@1.0.0"',
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );

    runCLI('migrate --run-migration=migrate-parent-package:run20', {
      env: {
        NX_MIGRATE_SKIP_INSTALL: 'true',
        NX_MIGRATE_USE_LOCAL: 'true',
      },
    });

    // only the requested migration runs
    expect(readFile('file-20')).toEqual('content20');
    checkFilesDoNotExist('file-11');
    // no durable run dir and no commit without --create-commits
    checkFilesDoNotExist('.nx/migrate-runs');
    expect(runCommand('git --no-pager log --oneline -n 10')).not.toContain(
      'chore: [nx migration] run20'
    );

    // commits are opt-in with --create-commits
    runCLI(
      'migrate --run-migration=migrate-parent-package:run11 --create-commits',
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );

    expect(readFile('file-11')).toEqual('content11');
    const recentCommits = runCommand('git --no-pager log --oneline -n 10');
    expect(recentCommits).toContain('chore: [nx migration] run11');
    expect(recentCommits).not.toContain('chore: [nx migration] run20');
  });

  it('should fail if a custom commit prefix is provided when --create-commits is not enabled', () => {
    runCLI(
      'migrate migrate-parent-package@2.0.0 --from="migrate-parent-package@1.0.0"',
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );

    // Invalid: runs migrations with a custom commit-prefix but without enabling --create-commits
    const output = runCLI(
      `migrate --run-migrations=migrations.json --commit-prefix CUSTOM_PREFIX`,
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
        silenceError: true,
      }
    );

    expect(output).toContain(
      `A custom migrate commit prefix requires commits to be enabled`
    );
  });

  it('should fail if no migrations are present', () => {
    removeFile(`./migrations.json`);

    // Invalid: runs migrations with a custom commit-prefix but without enabling --create-commits
    const output = runCLI(`migrate --run-migrations`, {
      env: {
        NX_MIGRATE_SKIP_INSTALL: 'true',
        NX_MIGRATE_USE_LOCAL: 'true',
      },
      silenceError: true,
    });

    expect(output).toContain(
      `File 'migrations.json' doesn't exist, can't run migrations. Use flag --if-exists to run migrations only if the file exists`
    );
  });

  it('should not run migrations if no migrations are present and flag --if-exists is used', () => {
    removeFile(`./migrations.json`);

    // Invalid: runs migrations with a custom commit-prefix but without enabling --create-commits
    const output = runCLI(`migrate --run-migrations --if-exists`, {
      env: {
        NX_MIGRATE_SKIP_INSTALL: 'true',
        NX_MIGRATE_USE_LOCAL: 'true',
      },
      silenceError: true,
    });

    expect(output).toContain(`Migrations file 'migrations.json' doesn't exist`);
  });

  it('should handle Nx tokens correctly in Angular CLI migration schematics', () => {
    const app1 = uniq('app1');

    updateFile(
      `apps/${app1}/project.json`,
      JSON.stringify(
        {
          name: app1,
          projectType: 'application',
          sourceRoot: `apps/${app1}/src`,
          prefix: 'app',
          targets: {
            build: {
              outputs: ['{options.outputPath}'],
              executor: '@angular/build:application',
              options: {
                outputPath: '{workspaceRoot}/dist/{projectName}',
                browser: '{projectRoot}/src/main.ts',
                polyfills: ['zone.js'],
                tsConfig: '{projectRoot}/tsconfig.app.json',
                assets: [
                  {
                    glob: '**/*',
                    input: '{projectRoot}/public',
                  },
                ],
                styles: [
                  '{projectRoot}/src/styles.css',
                  '{workspaceRoot}/shared/styles.css',
                ],
              },
            },
          },
        },
        null,
        2
      )
    );

    // Create an Angular CLI migration schematic that reads and modifies the angular.json (Nx project.json)
    updateFile(
      `./node_modules/nx-token-migration-package/package.json`,
      JSON.stringify({
        name: 'nx-token-migration-package',
        version: '1.0.0',
        'ng-update': {
          migrations: './migrations.json',
        },
      })
    );
    updateFile(
      `./node_modules/nx-token-migration-package/migrations.json`,
      JSON.stringify({
        schematics: {
          'some-migration': {
            version: '2.0.0',
            factory: './some-migration',
            description: 'A description of the migration',
          },
        },
      })
    );
    // Create a migration schematic that validates Nx tokens are properly resolved
    updateFile(
      `./node_modules/nx-token-migration-package/some-migration.js`,
      `
        const { readWorkspace, writeWorkspace } = require('@schematics/angular/utility');

        exports.default = function migration() {
          return async function (host) {
            const workspace = await readWorkspace(host);
            const project = workspace.projects.get('${app1}');
            const buildTarget = project.targets.get('build');

            // write the build target data to a file to verify it outside of the migration
            host.create('project-data.json', JSON.stringify(buildTarget, null, 2));

            // make some changes to verify to the build target to verify how it's written
            // back to the project.json file
            buildTarget.options.outputPath = 'dist/apps/${app1}';
            buildTarget.options.styles = ['apps/${app1}/src/base_styles.css', 'shared/styles.css'];

            writeWorkspace(host, workspace);
          };
        };
      `
    );

    // Run the migration
    const output = runCLI(
      'migrate nx-token-migration-package@2.0.0 --from="nx-token-migration-package@1.0.0"',
      {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      }
    );
    runCLI('migrate --run-migrations=migrations.json', {
      env: {
        NX_MIGRATE_SKIP_INSTALL: 'true',
        NX_MIGRATE_USE_LOCAL: 'true',
      },
      verbose: true,
    });

    // Verify that the Angular CLI migration schematic read the build target
    // with the Nx tokens resolved to actual values
    const angularJsonBuildTarget = readJson('project-data.json');
    expect(angularJsonBuildTarget.options).toStrictEqual({
      outputPath: `dist/${app1}`,
      browser: `apps/${app1}/src/main.ts`,
      polyfills: ['zone.js'],
      tsConfig: `apps/${app1}/tsconfig.app.json`,
      assets: [
        {
          glob: '**/*',
          input: `apps/${app1}/public`,
        },
      ],
      styles: [`apps/${app1}/src/styles.css`, 'shared/styles.css'],
    });
    // Verify that the project.json file has been updated with the new values
    // and the Nx tokens have been restored where appropriate
    const projectJson = readJson(`apps/${app1}/project.json`);
    expect(projectJson.targets.build.options).toStrictEqual({
      // this was changed, so only the {workspaceRoot} token is restored
      outputPath: `{workspaceRoot}/dist/apps/${app1}`,
      // these were all unchanged, so the Nx tokens are restored
      browser: '{projectRoot}/src/main.ts',
      polyfills: ['zone.js'],
      tsConfig: '{projectRoot}/tsconfig.app.json',
      assets: [
        {
          glob: '**/*',
          input: '{projectRoot}/public',
        },
      ],
      styles: [
        // this was changed, but it still starts with {projectRoot}, so the
        // {projectRoot} token is restored
        '{projectRoot}/src/base_styles.css',
        // this was unchanged, so the {workspaceRoot} token is restored
        '{workspaceRoot}/shared/styles.css',
      ],
    });
  });

  if (getSelectedPackageManager() === 'pnpm') {
    it('should handle pnpm catalog references and update catalog definitions during migration', () => {
      // Setup pnpm-workspace.yaml with both default and named catalogs. Include
      // packages that WILL be updated and packages that SHOULD remain unchanged
      // to test both scenarios.
      updateFile(
        'pnpm-workspace.yaml',
        `
packages:
  - packages/*

catalog:
  migrate-parent-package: ^1.0.0
  migrate-child-package: ^1.0.0
  typescript: ^5.3.0

catalogs:
  react17:
    react: ^17.0.2
    react-dom: ^17.0.2

  tools:
    eslint: ^8.0.0
    prettier: ^3.0.0
`
      );
      // Update package.json to use MIXED catalog references and explicit versions
      updateJson('package.json', (json) => {
        json.dependencies = {
          'migrate-parent-package': 'catalog:',
          react: 'catalog:react17',
          'react-dom': 'catalog:react17',
          typescript: 'catalog:',
          eslint: 'catalog:tools',
          lodash: '^4.17.0', // explicit version that WILL be updated
          axios: '^1.6.0', // explicit version that SHOULD stay unchanged
        };
        json.devDependencies = {
          'migrate-child-package': 'catalog:',
          prettier: 'catalog:tools',
        };
        return json;
      });
      // Create mock node_modules with RESOLVED versions for packages that will be updated
      updateFile(
        `./node_modules/react/package.json`,
        JSON.stringify({
          name: 'react',
          version: '17.0.2',
        })
      );
      updateFile(
        `./node_modules/react-dom/package.json`,
        JSON.stringify({
          name: 'react-dom',
          version: '17.0.2',
        })
      );
      // Create mock node_modules for packages that should stay unchanged
      updateFile(
        `./node_modules/typescript/package.json`,
        JSON.stringify({
          name: 'typescript',
          version: '5.3.0',
        })
      );
      updateFile(
        `./node_modules/eslint/package.json`,
        JSON.stringify({
          name: 'eslint',
          version: '8.0.0',
        })
      );
      updateFile(
        `./node_modules/prettier/package.json`,
        JSON.stringify({
          name: 'prettier',
          version: '3.0.0',
        })
      );
      // Create mock node_modules for explicit version packages
      updateFile(
        `./node_modules/lodash/package.json`,
        JSON.stringify({
          name: 'lodash',
          version: '4.17.0',
        })
      );
      updateFile(
        `./node_modules/axios/package.json`,
        JSON.stringify({
          name: 'axios',
          version: '1.6.0',
        })
      );

      // Run the migration
      runCLI(
        'migrate migrate-parent-package@2.0.0 --from="migrate-parent-package@1.0.0"',
        {
          env: {
            NX_MIGRATE_SKIP_INSTALL: 'true',
            NX_MIGRATE_USE_LOCAL: 'true',
          },
        }
      );

      // Verify ALL catalog references are PRESERVED in package.json
      const packageJson = readJson('package.json');
      expect(packageJson.dependencies['migrate-parent-package']).toEqual(
        'catalog:'
      );
      expect(packageJson.devDependencies['migrate-child-package']).toEqual(
        'catalog:'
      );
      expect(packageJson.dependencies['typescript']).toEqual('catalog:');
      expect(packageJson.dependencies['react']).toEqual('catalog:react17');
      expect(packageJson.dependencies['react-dom']).toEqual('catalog:react17');
      expect(packageJson.dependencies['eslint']).toEqual('catalog:tools');
      expect(packageJson.devDependencies['prettier']).toEqual('catalog:tools');

      // Verify catalog definitions in pnpm-workspace.yaml
      const workspaceYaml = readFile('pnpm-workspace.yaml');
      // UPDATED packages (no ^ prefix as migrations provide resolved versions)
      expect(workspaceYaml).toContain('migrate-parent-package: 2.0.0');
      expect(workspaceYaml).toContain('migrate-child-package: 9.0.0');
      expect(workspaceYaml).toContain('react: 18.2.0');
      expect(workspaceYaml).toContain('react-dom: 18.2.0');
      // PRESERVED packages (retain original format with ^ prefix)
      expect(workspaceYaml).toContain('typescript: ^5.3.0');
      expect(workspaceYaml).toContain('eslint: ^8.0.0');
      expect(workspaceYaml).toContain('prettier: ^3.0.0');

      // Verify explicit version packages: updated and preserved
      expect(packageJson.dependencies['lodash']).toEqual('4.17.21');
      expect(packageJson.dependencies['axios']).toEqual('^1.6.0');

      // Verify migrations.json was created correctly
      const migrationsJson = readJson('migrations.json');
      expect(migrationsJson.migrations).toEqual([
        {
          package: 'migrate-parent-package',
          version: '1.1.0',
          name: 'run11',
        },
        {
          package: 'migrate-parent-package',
          version: '2.0.0',
          name: 'run20',
          cli: 'nx',
        },
      ]);

      // Run migrations to ensure they execute successfully
      runCLI('migrate --run-migrations=migrations.json', {
        env: {
          NX_MIGRATE_SKIP_INSTALL: 'true',
          NX_MIGRATE_USE_LOCAL: 'true',
        },
      });

      expect(readFile('file-20')).toEqual('content20');
    });
  }
});

describe('global installation', () => {
  // Additionally, installing Nx under e2eCwd like this still acts like a global install,
  // but is easier to cleanup and doesn't mess with the users PC if running tests locally.
  const globalsPath = path.join(e2eCwd, 'globals', 'node_modules', '.bin');

  let oldPath: string | undefined;

  beforeAll(() => {
    ensureDirSync(globalsPath);
    writeFileSync(
      path.join(path.dirname(path.dirname(globalsPath)), 'package.json'),
      JSON.stringify(
        {
          dependencies: {
            nx: getPublishedVersion(),
          },
        },
        null,
        2
      )
    );

    runCommand(getPackageManagerCommand().install, {
      cwd: path.join(e2eCwd, 'globals'),
    });

    // Update process.path to have access to modules installed in e2ecwd/node_modules/.bin,
    // this lets commands run things like `nx`. We put it at the beginning so they are found first.
    oldPath = process.env.PATH;
    process.env.PATH = globalsPath + path.delimiter + process.env.PATH;
  });

  afterAll(() => {
    process.env.PATH = oldPath;
  });

  describe('inside nx directory', () => {
    beforeEach(() => {
      newProject({
        keepBackup: true,
        packages: [],
      });
    });

    afterEach(() => {
      cleanupProject();
    });

    it('should invoke Nx commands from local repo', () => {
      const nxJsContents = readFile('node_modules/nx/dist/bin/nx.js');
      updateFile(
        'node_modules/nx/dist/bin/nx.js',
        `console.log('local install');`
      );
      let output: string | undefined;
      expect(() => {
        output = runCommand(`nx show projects`);
      }).not.toThrow();
      expect(output).toContain('local install');
      updateFile('node_modules/nx/dist/bin/nx.js', nxJsContents);
    });

    it('should warn if local Nx has higher major version', async () => {
      const packageJsonContents = readFile('node_modules/nx/package.json');
      updateJson('node_modules/nx/package.json', (json) => {
        json.version = `${major(getPublishedVersion()) + 2}.0.0`;
        return json;
      });
      const { stderr } = await runCommandAsync(`nx show projects`);
      expect(stderr).toContain(`It's time to update Nx`);
      updateFile('node_modules/nx/package.json', packageJsonContents);
    });

    it('--version should display global installs version', () => {
      const packageJsonContents = readFile('node_modules/nx/package.json');
      const localVersion = `${major(getPublishedVersion()) + 2}.0.0`;
      updateJson('node_modules/nx/package.json', (json) => {
        json.version = localVersion;
        return json;
      });
      let output: string | undefined;
      expect(() => {
        output = runCommand(`nx --version`);
      }).not.toThrow();
      expect(output).toContain(`- Local: v${localVersion}`);
      expect(output).toContain(`- Global: v${getPublishedVersion()}`);
      updateFile('node_modules/nx/package.json', packageJsonContents);
    });

    it('report should display global installs version', () => {
      const packageJsonContents = readFile('node_modules/nx/package.json');
      const localVersion = `${major(getPublishedVersion()) + 2}.0.0`;
      updateJson('node_modules/nx/package.json', (json) => {
        json.version = localVersion;
        return json;
      });
      let output: string | undefined;
      expect(() => {
        output = runCommand(`nx report`);
      }).not.toThrow();
      expect(output).toEqual(
        expect.stringMatching(new RegExp(`nx.*:.*${localVersion}`))
      );
      expect(output).toEqual(
        expect.stringMatching(
          new RegExp(`nx \\(global\\).*:.*${getPublishedVersion()}`)
        )
      );
      updateFile('node_modules/nx/package.json', packageJsonContents);
    });
  });

  describe('non-nx directory', () => {
    beforeAll(() => {
      createNonNxProjectDirectory();
    });

    it('--version should report global version and local not found', () => {
      let output: string | undefined;
      expect(() => {
        output = runCommand(`nx --version`);
      }).not.toThrow();
      expect(output).toContain(`- Local: Not found`);
      expect(output).toContain(`- Global: v${getPublishedVersion()}`);
    });

    it('graph should work in npm workspaces repo', () => {
      expect(() => {
        runCommand(`nx graph --file graph.json`);
      }).not.toThrow();
      const { graph } = readJson('graph.json');
      expect(graph).toHaveProperty('nodes');
    });
  });
});

describe('cross-workspace implicit dependencies', () => {
  beforeAll(() =>
    newProject({
      keepBackup: true,
      packages: ['@nx/js'],
    })
  );

  afterAll(() => cleanupProject());

  it('should successfully build a project graph when cross-workspace implicit dependencies are present', () => {
    const npmPackage = uniq('npm-package');
    runCLI(`generate @nx/workspace:npm-package ${npmPackage}`);

    function setImplicitDependencies(deps: string[]) {
      updateFile(join(npmPackage, 'package.json'), (content) => {
        const json = JSON.parse(content);
        json.nx = {
          ...json.nx,
          implicitDependencies: deps,
        };
        return JSON.stringify(json, null, 2);
      });
    }

    // First set the implicit dependencies to an intentionally invalid value to prove the command fails during project graph construction
    setImplicitDependencies(['this-project-does-not-exist']);
    expect(
      runCLI(`test ${npmPackage}`, {
        silenceError: true,
      })
    ).toContain('Failed to process project graph');

    // Now set the implicit dependencies to a cross-workspace reference to prove that it is valid, despite not being resolvable in the current workspace
    setImplicitDependencies(['nx-cloud:another-workspace']);
    expect(
      runCLI(`test ${npmPackage}`, {
        silenceError: true,
      })
    ).toContain('Successfully ran target test');
  });
});
