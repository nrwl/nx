import type { CreateNodesContext } from '@nx/devkit/create-nodes';
import { loadConfigFile } from '@nx/devkit/internals/config-files';
import { createNodes } from './plugin';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { nxReadySignal } from '../utils/ready-signal';

vi.mock('@nx/devkit/internals/config-files', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internals/config-files')),
  loadConfigFile: vi.fn().mockImplementation(() => {
    return Promise.resolve({
      buildDir: '../dist/my-app/.nuxt',
    });
  }),
}));

vi.mock('../utils/executor-utils', () => ({
  loadNuxtKitDynamicImport: vi.fn().mockResolvedValue({
    loadNuxtConfig: vi.fn().mockResolvedValue({
      buildDir: '../dist/my-app/.nuxt',
    }),
  }),
}));
describe('@nx/nuxt/plugin', () => {
  let createNodesFunction = createNodes[1];
  let context: CreateNodesContext;

  describe('root project', () => {
    let tempFs: TempFs;
    beforeEach(async () => {
      tempFs = new TempFs('nuxt-root-plugin');
      context = {
        nxJsonConfiguration: {
          // These defaults should be overridden by plugin
          targetDefaults: {
            build: {
              cache: false,
              inputs: ['foo', '^foo'],
            },
          },
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            production: ['!{projectRoot}/**/*.spec.ts'],
          },
        },
        workspaceRoot: tempFs.tempDir,
      };
      tempFs.createFileSync('nuxt.config.ts', '');
      tempFs.createFileSync('package.json', JSON.stringify({ name: 'nuxt' }));
      tempFs.createFileSync('package-lock.json', '{}');
    });

    afterEach(() => {
      vi.resetModules();
      tempFs.cleanup();
    });

    it('should create nodes', async () => {
      const nodes = await createNodesFunction(
        ['nuxt.config.ts'],
        {
          buildTargetName: 'build',
          serveTargetName: 'serve',
          buildStaticTargetName: 'build-static',
          serveStaticTargetName: 'serve-static',
        },
        context
      );

      expect(nodes).toMatchSnapshot();
    });
  });

  describe('not root project', () => {
    const tempFs = new TempFs('test');
    beforeEach(() => {
      context = {
        nxJsonConfiguration: {
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            production: ['!{projectRoot}/**/*.spec.ts'],
          },
        },
        workspaceRoot: tempFs.tempDir,
      };

      tempFs.createFileSync(
        'my-app/project.json',
        JSON.stringify({ name: 'my-app' })
      );
      tempFs.createFileSync('my-app/nuxt.config.ts', '');
      tempFs.createFileSync('package-lock.json', '{}');
    });

    afterEach(() => {
      vi.resetModules();
    });

    it('should create nodes', async () => {
      const nodes = await createNodesFunction(
        ['my-app/nuxt.config.ts'],
        {
          buildTargetName: 'build-something',
          serveTargetName: 'my-serve',
          buildStaticTargetName: 'acme-build-static',
          serveStaticTargetName: 'acme-serve-static',
        },
        context
      );

      expect(nodes).toMatchSnapshot();
    });
  });

  describe('dev server readiness', () => {
    let tempFs: TempFs;

    afterEach(() => {
      tempFs.cleanup();
    });

    it.each([
      [`'@nx/nuxt/ready-signal'`, ['@nx/nuxt/ready-signal'], { signal: true }],
      ['nxReadySignal', [nxReadySignal], { signal: true }],
      ['[nxReadySignal, {}]', [[nxReadySignal, {}]], { signal: true }],
      [
        `'@nuxt/devtools'`,
        ['@nuxt/devtools'],
        {
          command: `node -e "require('@nx/nuxt/ready-check').waitForDevServer()"`,
          interval: 1000,
        },
      ],
    ])(
      'infers the serve readyWhen for modules: [%s]',
      async (source, modules, readyWhen) => {
        // Targets are cached by a hash of the project's files
        tempFs = new TempFs('nuxt-ready-signal');
        tempFs.createFileSync('my-app/project.json', '{}');
        tempFs.createFileSync(
          'my-app/nuxt.config.ts',
          `export default defineNuxtConfig({ modules: [${source}] });`
        );
        tempFs.createFileSync('package-lock.json', '{}');
        vi.mocked(loadConfigFile).mockResolvedValueOnce({ modules });

        const nodes = await createNodesFunction(
          ['my-app/nuxt.config.ts'],
          {},
          { nxJsonConfiguration: {}, workspaceRoot: tempFs.tempDir }
        );

        expect(nodes[0][1].projects['my-app'].targets.serve.readyWhen).toEqual(
          readyWhen
        );
      }
    );
  });
});
