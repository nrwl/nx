import { Tree } from '@nx/devkit/generators';
import { updateNxMavenPluginVersion } from '../../utils/pom-xml-updater';

const nxMavenPluginVersion = '0.0.21';

export default async function update(tree: Tree) {
  updateNxMavenPluginVersion(tree, nxMavenPluginVersion);
}
