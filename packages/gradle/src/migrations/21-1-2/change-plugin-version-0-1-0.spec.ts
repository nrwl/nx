import { Tree } from '@nx/devkit/generators';
import update from './change-plugin-version-0-1-0';
import { gradleProjectGraphPluginName } from '../../utils/versions';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { FsTree } from '@nx/devkit/internals/generators';

describe('change-plugin-version-0-1-0 migration', () => {
  let tempFs: TempFs;
  let cwd: string;
  let tree: Tree;

  beforeEach(async () => {
    tempFs = new TempFs('test');
    cwd = process.cwd();
    process.chdir(tempFs.tempDir);
    tree = new FsTree(tempFs.tempDir, false);
  });

  afterEach(() => {
    vi.resetModules();
    process.chdir(cwd);
  });

  it('should update plugin version to 0.1.0 in Groovy DSL', async () => {
    await tempFs.createFiles({
      'nx.json': JSON.stringify({
        plugins: ['@nx/gradle'],
      }),
      'proj/settings.gradle': '',
      'proj/build.gradle': `plugins {
    id 'java'
    id "${gradleProjectGraphPluginName}" version "0.0.1"
}`,
    });

    await update(tree);

    const content = tree.read('proj/build.gradle', 'utf-8');
    expect(content).toContain(
      `id "${gradleProjectGraphPluginName}" version "0.1.0"`
    );
    expect(content).not.toContain('version "0.0.1"');
  });

  it('should update plugin version to 0.1.0 in Kotlin DSL', async () => {
    await tempFs.createFiles({
      'nx.json': JSON.stringify({
        plugins: ['@nx/gradle'],
      }),
      'proj/settings.gradle.kts': '',
      'proj/build.gradle.kts': `plugins {
    id("java")
    id("${gradleProjectGraphPluginName}") version("0.0.1")
}`,
    });

    await update(tree);

    const content = tree.read('proj/build.gradle.kts', 'utf-8');
    expect(content).toContain(
      `id("${gradleProjectGraphPluginName}") version("0.1.0")`
    );
    expect(content).not.toContain('version("0.0.1")');
  });

  it('should not update if nx.json is missing', async () => {
    await tempFs.createFiles({
      'proj/settings.gradle': '',
      'proj/build.gradle': `plugins {
    id 'java'
    id "${gradleProjectGraphPluginName}" version "0.0.1"
}`,
    });

    await update(tree);

    const content = tree.read('proj/build.gradle', 'utf-8');
    expect(content).toContain('version "0.0.1"');
    expect(content).not.toContain('version "0.1.0"');
  });

  it('should not update if Gradle plugin is not present', async () => {
    await tempFs.createFiles({
      'nx.json': JSON.stringify({}),
      'proj/settings.gradle': '',
      'proj/build.gradle': `plugins {
    id 'java'
}`,
    });

    await update(tree);

    const content = tree.read('proj/build.gradle', 'utf-8');
    expect(content).not.toContain(gradleProjectGraphPluginName);
  });

  it('should handle multiple build.gradle files', async () => {
    await tempFs.createFiles({
      'nx.json': JSON.stringify({
        plugins: ['@nx/gradle'],
      }),
      'proj1/settings.gradle': '',
      'proj1/build.gradle': `plugins {
    id 'java'
    id "${gradleProjectGraphPluginName}" version "0.0.1"
}`,
      'proj2/settings.gradle': '',
      'proj2/build.gradle': `plugins {
    id 'java'
    id "${gradleProjectGraphPluginName}" version "0.0.1"
}`,
    });

    await update(tree);

    const proj1Content = tree.read('proj1/build.gradle', 'utf-8');
    const proj2Content = tree.read('proj2/build.gradle', 'utf-8');

    expect(proj1Content).toContain(
      `id "${gradleProjectGraphPluginName}" version "0.1.0"`
    );
    expect(proj2Content).toContain(
      `id "${gradleProjectGraphPluginName}" version "0.1.0"`
    );
    expect(proj1Content).not.toContain('version "0.0.1"');
    expect(proj2Content).not.toContain('version "0.0.1"');
  });
});
