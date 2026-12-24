import { existsSync } from 'fs';
import { safeExecFileSync } from '@nx/devkit/internals/child-process';

import { detectMavenExecutable } from './detect-maven-executable';

vi.mock('fs', async () => ({
  ...(await vi.importActual<typeof import('fs')>('fs')),
  existsSync: vi.fn(),
}));

vi.mock('@nx/devkit/internals/child-process', () => ({
  safeExecFileSync: vi.fn(),
}));

describe('detectMavenExecutable', () => {
  const originalPlatform = process.platform;

  function setPlatform(platform: string) {
    Object.defineProperty(process, 'platform', { value: platform });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // Maven Daemon is never available in these tests, so detection
    // falls through to the wrapper / fallback branches.
    vi.mocked(safeExecFileSync).mockImplementation(() => {
      throw new Error('mvnd not found');
    });
  });

  afterEach(() => {
    setPlatform(originalPlatform);
  });

  it('should return a relative path to mvnw.cmd on Windows', () => {
    setPlatform('win32');
    vi.mocked(existsSync).mockReturnValue(true);

    // A bare 'mvnw.cmd' is not found by cmd.exe when
    // NoDefaultCurrentDirectoryInExePath is set, because the current
    // directory is then not searched. Like @nx/gradle's
    // '.\gradlew.bat', the wrapper must be returned as a relative path.
    expect(detectMavenExecutable('/workspace')).toBe('.\\mvnw.cmd');
  });

  it('should return ./mvnw on non-Windows platforms', () => {
    setPlatform('linux');
    vi.mocked(existsSync).mockReturnValue(true);

    expect(detectMavenExecutable('/workspace')).toBe('./mvnw');
  });

  it('should fall back to mvn when no wrapper exists on Windows', () => {
    setPlatform('win32');
    vi.mocked(existsSync).mockReturnValue(false);

    expect(detectMavenExecutable('/workspace')).toBe('mvn');
  });
});
