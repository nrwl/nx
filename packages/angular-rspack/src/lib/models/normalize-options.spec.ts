import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { AngularRspackPluginOptions } from './angular-rspack-plugin-options';
import { normalizeOptions, validateOutputMode } from './normalize-options';

describe('validateOutputMode', () => {
  const ssr = { entry: './src/server.ts' };

  it('should accept an undefined output mode', () => {
    expect(() => validateOutputMode(undefined, undefined, false)).not.toThrow();
  });

  it('should reject the "static" output mode', () => {
    expect(() =>
      validateOutputMode('static', './src/main.server.ts', ssr)
    ).toThrow('Only "server" is currently supported');
  });

  it('should require the "server" option for the "server" output mode', () => {
    expect(() => validateOutputMode('server', undefined, ssr)).toThrow(
      'The "server" option is required'
    );
  });

  it('should require the "ssr.entry" option for the "server" output mode', () => {
    expect(() =>
      validateOutputMode('server', './src/main.server.ts', false)
    ).toThrow('The "ssr.entry" option is required');
  });

  it('should accept the "server" output mode with server and ssr entry', () => {
    expect(() =>
      validateOutputMode('server', './src/main.server.ts', ssr)
    ).not.toThrow();
  });
});

describe('normalizeOptions', () => {
  let root: string;
  let baseOptions: AngularRspackPluginOptions;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'normalize-options-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'main.server.ts'), '');
    await writeFile(join(root, 'src', 'server.ts'), '');
    baseOptions = {
      root,
      index: './src/index.html',
      browser: './src/main.ts',
      tsConfig: './tsconfig.app.json',
    };
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('should not consider the prerender and appShell options when an output mode is set', async () => {
    const normalized = await normalizeOptions({
      ...baseOptions,
      outputMode: 'server',
      server: './src/main.server.ts',
      ssr: { entry: './src/server.ts' },
      prerender: true,
      appShell: true,
    });

    expect(normalized.outputMode).toBe('server');
    expect(normalized.prerender).toBe(false);
    expect(normalized.appShell).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      'The "prerender" option is not considered when "outputMode" is specified.'
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'The "appShell" option is not considered when "outputMode" is specified.'
    );
  });

  it('should warn that build-time prerendering is not performed under an output mode', async () => {
    await normalizeOptions({
      ...baseOptions,
      outputMode: 'server',
      server: './src/main.server.ts',
      ssr: { entry: './src/server.ts' },
    });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Build-time prerendering of server routes')
    );
  });

  it('should not warn about build-time prerendering when serving', async () => {
    vi.stubEnv('RSPACK_SERVE', 'true');

    await normalizeOptions({
      ...baseOptions,
      outputMode: 'server',
      server: './src/main.server.ts',
      ssr: { entry: './src/server.ts' },
    });

    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('Build-time prerendering of server routes')
    );
  });

  it.each([
    [{ format: 'file' as const }, true],
    [{ discoverRoutes: false }, false],
    [{ routes: ['/legal'] }, false],
    [{ routes: [] }, false],
    [{ routesFile: './routes.txt' }, false],
    [{ routes: ['/legal'], discoverRoutes: true }, true],
  ])(
    'should normalize the %o prerender option to discoverRoutes %s',
    async (prerender, discoverRoutes) => {
      const normalized = await normalizeOptions({
        ...baseOptions,
        prerender,
      });

      expect(normalized.prerender).toEqual({ ...prerender, discoverRoutes });
    }
  );

  it.each([
    ['file', true],
    ['directory', false],
  ] as const)(
    'should warn that the "%s" prerender format is not considered with a server: %s',
    async (format, warns) => {
      await normalizeOptions({
        ...baseOptions,
        server: './src/main.server.ts',
        ssr: { entry: './src/server.ts' },
        prerender: { format },
      });

      expect(
        warnSpy.mock.calls.some(
          ([message]: unknown[]) =>
            message ===
            'The "prerender.format" option is not considered when the build produces a server.'
        )
      ).toBe(warns);
    }
  );

  it('should reject an output mode when the server file is missing', async () => {
    await expect(
      normalizeOptions({
        ...baseOptions,
        outputMode: 'server',
        server: './src/does-not-exist.server.ts',
        ssr: { entry: './src/server.ts' },
      })
    ).rejects.toThrow(
      'The "outputMode" option is set to "server", but "./src/does-not-exist.server.ts" does not exist.'
    );
  });

  it('should reject an output mode when the ssr entry file is missing', async () => {
    await expect(
      normalizeOptions({
        ...baseOptions,
        outputMode: 'server',
        server: './src/main.server.ts',
        ssr: { entry: './src/does-not-exist.ts' },
      })
    ).rejects.toThrow(
      'The "outputMode" option is set to "server", but "./src/does-not-exist.ts" does not exist.'
    );
  });

  it('should keep the prerender and appShell options without an output mode', async () => {
    const normalized = await normalizeOptions({
      ...baseOptions,
      prerender: true,
      appShell: true,
    });

    expect(normalized.outputMode).toBeUndefined();
    expect(normalized.prerender).toBe(true);
    expect(normalized.appShell).toBe(true);
  });

  it('should reject the "security.autoCsp" option', async () => {
    await expect(
      normalizeOptions({ ...baseOptions, security: { autoCsp: true } })
    ).rejects.toThrow('The "security.autoCsp" option is not supported');
  });

  it.each([
    [true, false],
    [{ hidden: true }, true],
  ])(
    'should normalize the source map option %j to hidden=%s',
    async (sourceMap, hidden) => {
      const normalized = await normalizeOptions({ ...baseOptions, sourceMap });

      expect(normalized.sourceMap).toMatchObject({ scripts: true, hidden });
    }
  );

  it('should carry the "security.allowedHosts" option through', async () => {
    const normalized = await normalizeOptions({
      ...baseOptions,
      security: { allowedHosts: ['example.com'] },
    });

    expect(normalized.security).toEqual({ allowedHosts: ['example.com'] });
  });

  it.each([
    [undefined, true],
    [[], true],
    [['zone.js'], false],
  ])(
    'should normalize polyfills %j to zoneless=%s',
    async (polyfills, zoneless) => {
      const normalized = await normalizeOptions({
        ...baseOptions,
        polyfills,
      });

      expect(normalized.zoneless).toBe(zoneless);
    }
  );

  it('should accept the "security.allowedHosts" option with an old "@angular/ssr" version in a browser-only build', async () => {
    const browserOnlyRoot = await mkdtemp(
      join(tmpdir(), 'normalize-options-browser-only-')
    );
    try {
      const ssrPackageDir = join(
        browserOnlyRoot,
        'node_modules',
        '@angular',
        'ssr'
      );
      await mkdir(ssrPackageDir, { recursive: true });
      await writeFile(
        join(ssrPackageDir, 'package.json'),
        JSON.stringify({
          name: '@angular/ssr',
          version: '21.1.0',
          main: 'index.js',
        })
      );
      await writeFile(join(ssrPackageDir, 'index.js'), '');

      const normalized = await normalizeOptions({
        ...baseOptions,
        root: browserOnlyRoot,
        security: { allowedHosts: ['example.com'] },
      });

      expect(normalized.hasServer).toBe(false);
      expect(normalized.security).toEqual({ allowedHosts: ['example.com'] });
    } finally {
      await rm(browserOnlyRoot, { recursive: true, force: true });
    }
  });
});
