import { Preset } from '../utils/presets';
import { PackageManager } from '@nx/devkit/workspace';

export interface Schema {
  name: string;
  preset: Preset;
  style?: string;
  linter?: string;
  formatter?: 'none' | 'prettier' | 'oxfmt';
  skipInstall?: boolean;
  workspaces?: boolean;
  framework?: string;
  packageManager?: string;
  bundler?: string;
  docker?: boolean;
  nextAppDir?: boolean;
  nextSrcDir?: boolean;
  routing?: boolean;
  useReactRouter?: boolean;
  standaloneApi?: boolean;
  unitTestRunner?: string;
  e2eTestRunner?: string;
  js?: boolean;
  ssr?: boolean;
  serverRouting?: boolean;
  prefix?: string;
  zoneless?: boolean;
  nxCloudToken?: string;
  useProjectJson?: boolean;
}
