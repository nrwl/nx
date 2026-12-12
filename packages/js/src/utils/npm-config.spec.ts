import { join } from 'path';
import { detectPackageManager } from '@nx/devkit/workspace';
import { getNpmRegistry, getNpmTag, parseRegistryOptions } from './npm-config';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { PackageJson } from '@nx/devkit/internals/utils';
import { safeSpawn } from '@nx/devkit/internals/executors';

vi.mock('@nx/devkit/workspace', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/workspace')),
  detectPackageManager: vi.fn(() => 'npm'),
}));

vi.mock('@nx/devkit/internals/executors', async () => {
  const { EventEmitter } = await vi.importActual<any>('events');
  const { PassThrough } = await vi.importActual<any>('stream');
  const CONFIG_VALUES: Record<string, Record<string, string>> = {
    npm: {
      '@scope:registry': 'https://scoped-registry.com',
      '@missing:registry': 'undefined',
      '@empty:registry': 'undefined',
      '@nullish:registry': 'undefined',
      registry: 'https://custom-registry.com',
      tag: 'next',
    },
    pnpm: {
      '@pnpm-scope:registry': 'https://pnpm-scoped-registry.com/',
      '@empty:registry': '',
      '@nullish:registry': 'null',
      '@missing:registry': 'undefined',
      '@guarded:registry': 'undefined',
      registry: 'https://pnpm-registry.com/',
      tag: 'undefined',
    },
  };

  return {
    ...(await vi.importActual<any>('@nx/devkit/internals/executors')),
    safeSpawn: vi.fn((binary: string, args: string[]) => {
      const child: any = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();

      const [subcommand, action, key] = args;
      const value =
        subcommand === 'config' && action === 'get'
          ? CONFIG_VALUES[binary]?.[key]
          : undefined;

      process.nextTick(() => {
        child.stdout.end(value === undefined ? '' : `${value}\n`);
        child.stderr.end(value === undefined ? 'ERROR' : '');
        setImmediate(() => child.emit('close', value === undefined ? 1 : 0));
      });

      return child;
    }),
  };
});

describe('npm-config', () => {
  let tempFs: TempFs;

  beforeEach(() => {
    tempFs = new TempFs('npm-config');
    vi.mocked(detectPackageManager).mockReturnValue('npm');
  });

  describe('getNpmRegistry', () => {
    it('should return scoped registry if it exists', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir, '@scope');
      expect(registry).toEqual('https://scoped-registry.com');
    });

    it('should return registry if scoped registry does not exist', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir, '@missing');
      expect(registry).toEqual('https://custom-registry.com');
    });

    it('should not fall back to the unscoped registry if npm refuses to print the scoped registry', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir, '@protected');
      expect(registry).toBeUndefined();
    });

    it('should return registry if package is not scoped', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir);
      expect(registry).toEqual('https://custom-registry.com');
    });

    it('should pass a scope carrying shell syntax to npm as a single argv element', async () => {
      // the scope comes from the package's own manifest name
      const scope = '@evil$(touch NX_PWNED)';

      await getNpmRegistry(tempFs.tempDir, scope);

      expect(safeSpawn).toHaveBeenCalledWith(
        'npm',
        ['config', 'get', `${scope}:registry`],
        expect.anything()
      );
    });
  });

  describe('getNpmRegistry with pnpm', () => {
    beforeEach(() => {
      vi.mocked(detectPackageManager).mockReturnValue('pnpm');
    });

    it('should read the scoped registry from pnpm config', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir, '@pnpm-scope');
      expect(registry).toEqual('https://pnpm-scoped-registry.com/');
    });

    it('should use the pnpm registry if the scoped registry does not exist', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir, '@missing');
      expect(registry).toEqual('https://pnpm-registry.com/');
    });

    it.each(['@empty', '@nullish'])(
      'should treat an empty or null pnpm value for %s as unset',
      async (scope) => {
        const registry = await getNpmRegistry(tempFs.tempDir, scope);
        expect(registry).toEqual('https://pnpm-registry.com/');
      }
    );

    it('should not fall back to the unscoped registry if pnpm reports the scope as unset but npm refuses to print it', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir, '@guarded');
      expect(registry).toBeUndefined();
    });

    it('should fall back to npm config if pnpm config fails', async () => {
      const registry = await getNpmRegistry(tempFs.tempDir, '@scope');
      expect(registry).toEqual('https://scoped-registry.com');
    });
  });

  describe('getNpmTag', () => {
    it('should return tag from npm config', async () => {
      const tag = await getNpmTag(tempFs.tempDir);
      expect(tag).toEqual('next');
    });
  });

  describe('getNpmTag with pnpm', () => {
    it('should fall back to npm config when pnpm has no tag set', async () => {
      vi.mocked(detectPackageManager).mockReturnValue('pnpm');
      const tag = await getNpmTag(tempFs.tempDir);
      expect(tag).toEqual('next');
    });
  });

  describe('parseRegistryOptions', () => {
    let logMessage: string;
    const logFn = (message: string) => {
      logMessage += message;
    };

    beforeEach(() => {
      logMessage = '';
    });

    it('should warn if .npmrc exists in the package root', async () => {
      await tempFs.createFile(
        join('packages', 'pkg1', '.npmrc'),
        'registry=https://custom-registry.com'
      );
      await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: join(tempFs.tempDir, 'packages', 'pkg1'),
          packageJson: {
            name: 'pkg1',
          } as PackageJson,
        },
        {},
        logFn
      );

      expect(logMessage).toContain(
        'Ignoring .npmrc file detected in the package root'
      );
    });

    it('should warn and return registry set in publishConfig', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: 'pkg1',
            publishConfig: {
              registry: 'https://publish-config.com',
            } as PackageJson['publishConfig'],
          } as PackageJson,
        },
        {},
        logFn
      );

      expect(logMessage).toContain("Registry detected in the 'publishConfig'");
      expect(logMessage).toContain(
        'prevents the registry from being overridden'
      );
      expect(registry).toEqual('https://publish-config.com');
      expect(registryConfigKey).toEqual('registry');
    });

    it('should warn and return registry set in publishConfig instead of registry arg', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: 'pkg1',
            publishConfig: {
              registry: 'https://publish-config.com',
            } as PackageJson['publishConfig'],
          } as PackageJson,
        },
        {
          registry: 'https://ignored-registry.com',
        },
        logFn
      );

      expect(logMessage).toContain("Registry detected in the 'publishConfig'");
      expect(logMessage).toContain('This will override your registry option');
      expect(registry).toEqual('https://publish-config.com');
      expect(registryConfigKey).toEqual('registry');
    });

    it('should warn and return scoped registry set in publishConfig instead of registry arg for a scoped package', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: '@scope/pkg1',
            publishConfig: {
              '@scope:registry': 'https://publish-config.com',
            } as PackageJson['publishConfig'],
          } as PackageJson,
        },
        {
          registry: 'https://ignored-registry.com',
        },
        logFn
      );

      expect(logMessage).toContain("Registry detected in the 'publishConfig'");
      expect(registry).toContain('https://publish-config.com');
      expect(registryConfigKey).toEqual('@scope:registry');
    });

    it('should warn if registry is set in publishConfig for a scoped package, but still return registry arg', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: '@scope/pkg1',
            publishConfig: {
              registry: 'https://publish-config.com',
            } as PackageJson['publishConfig'],
          } as PackageJson,
        },
        {
          registry: 'https://registry-arg.com',
        },
        logFn
      );

      expect(logMessage).toContain("Registry detected in the 'publishConfig'");
      expect(registry).toContain('https://registry-arg.com');
      expect(registryConfigKey).toEqual('@scope:registry');
    });

    it('should return registry arg over npm config', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: 'pkg1',
          } as PackageJson,
        },
        {
          registry: 'https://registry-arg.com',
        },
        logFn
      );

      expect(registry).toEqual('https://registry-arg.com');
      expect(registryConfigKey).toEqual('registry');
    });

    it('should return registry arg over npm config for scoped packages', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: '@scope/pkg1',
          } as PackageJson,
        },
        {
          registry: 'https://registry-arg.com',
        },
        logFn
      );

      expect(registry).toEqual('https://registry-arg.com');
      expect(registryConfigKey).toEqual('@scope:registry');
    });

    it('should defer to npm config for scoped registry', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: '@scope/pkg1',
          } as PackageJson,
        },
        {},
        logFn
      );

      expect(registry).toEqual('https://scoped-registry.com');
      expect(registryConfigKey).toEqual('@scope:registry');
    });

    it('should defer to npm config for registry if scoped registry does not exist', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: '@missing/pkg1',
          } as PackageJson,
        },
        {},
        logFn
      );

      expect(registry).toEqual('https://custom-registry.com');
      expect(registryConfigKey).toEqual('@missing:registry');
    });

    it('should leave the registry to npm if npm refuses to print the scoped registry', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: '@protected/pkg1',
          } as PackageJson,
        },
        {},
        logFn
      );

      expect(registry).toBeUndefined();
      expect(registryConfigKey).toEqual('@protected:registry');
    });

    it('should defer to npm config for registry if package is not scoped', async () => {
      const { registry, registryConfigKey } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: 'pkg1',
          } as PackageJson,
        },
        {},
        logFn
      );

      expect(registry).toEqual('https://custom-registry.com');
      expect(registryConfigKey).toEqual('registry');
    });

    it('should return npm tag from config', async () => {
      const { tag } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: 'pkg1',
          } as PackageJson,
        },
        {},
        logFn
      );

      expect(tag).toEqual('next');
    });

    it('should override npm tag when tag option is passed', async () => {
      const { tag } = await parseRegistryOptions(
        tempFs.tempDir,
        {
          packageRoot: tempFs.tempDir,
          packageJson: {
            name: 'pkg1',
          } as PackageJson,
        },
        {
          tag: 'alpha',
        },
        logFn
      );

      expect(tag).toEqual('alpha');
    });

    it('should fall back to the latest tag when npm config has none', async () => {
      const spawn = vi.mocked(safeSpawn);
      const configured = spawn.getMockImplementation()!;
      spawn.mockImplementation((binary, args) =>
        configured(
          binary,
          args?.[2] === 'tag' ? ['config', 'get', 'unset-key'] : args
        )
      );

      try {
        const { tag } = await parseRegistryOptions(
          tempFs.tempDir,
          {
            packageRoot: tempFs.tempDir,
            packageJson: {
              name: 'pkg1',
            } as PackageJson,
          },
          {},
          logFn
        );

        expect(tag).toEqual('latest');
      } finally {
        spawn.mockImplementation(configured);
      }
    });
  });
});
