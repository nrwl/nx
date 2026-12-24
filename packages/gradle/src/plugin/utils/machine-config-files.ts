import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * What configures a Gradle build without being tracked in the workspace, whether
 * or not it exists.
 */
export function getMachineConfigFiles(gradlewFiles: string[]): {
  paths: string[];
  directories: string[];
} {
  const userHome = process.env.GRADLE_USER_HOME || join(homedir(), '.gradle');
  const initScriptsDir = join(userHome, 'init.d');
  const paths = [
    join(userHome, 'gradle.properties'),
    join(userHome, 'init.gradle'),
    join(userHome, 'init.gradle.kts'),
    ...listInitScripts(initScriptsDir),
    ...gradlewFiles.map((file) => join(dirname(file), 'local.properties')),
  ];
  if (process.env.JAVA_HOME) {
    paths.push(join(process.env.JAVA_HOME, 'release'));
  }
  return { paths, directories: [initScriptsDir] };
}

function listInitScripts(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => /\.gradle(\.kts)?$/.test(name))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}
