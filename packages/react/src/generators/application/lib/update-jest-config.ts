import {
  updateJestConfigContent,
  findProjectJestConfig,
} from '../../../utils/jest-utils';
import { NormalizedSchema } from '../schema';
import { Tree, updateJson } from '@nx/devkit/generators';

export function updateSpecConfig(host: Tree, options: NormalizedSchema) {
  if (options.unitTestRunner === 'none') {
    return;
  }

  updateJson(host, `${options.appProjectRoot}/tsconfig.spec.json`, (json) => {
    const compilerOptions = json.compilerOptions ?? {};
    const types = compilerOptions.types ?? [];
    types.push(
      '@nx/react/typings/cssmodule.d.ts',
      '@nx/react/typings/image.d.ts'
    );
    compilerOptions.types = types;
    json.compilerOptions = compilerOptions;
    return json;
  });

  if (options.unitTestRunner !== 'jest') {
    return;
  }

  const configPath = findProjectJestConfig(host, options.appProjectRoot);
  const originalContent = configPath && host.read(configPath, 'utf-8');
  if (!configPath || originalContent == null) {
    return;
  }
  const content = updateJestConfigContent(originalContent);
  host.write(configPath, content);
}
