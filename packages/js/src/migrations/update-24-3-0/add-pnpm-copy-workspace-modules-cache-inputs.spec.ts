import {
  addProjectConfiguration,
  readNxJson,
  readProjectConfiguration,
  updateNxJson,
  type NxJsonConfiguration,
  type TargetConfiguration,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import update from './add-pnpm-copy-workspace-modules-cache-inputs';

const EXECUTOR = '@nx/js:copy-workspace-modules';
const VERSION_INPUTS = [
  { json: '{workspaceRoot}/package.json', fields: ['packageManager'] },
  { runtime: 'pnpm --version' },
];

describe('add-pnpm-copy-workspace-modules-cache-inputs migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    tree.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  });

  function addApp(target: TargetConfiguration) {
    addProjectConfiguration(tree, 'app1', {
      root: 'apps/app1',
      targets: { 'copy-workspace-modules': target },
    });
  }

  function setTargetDefaults(
    targetDefaults: NxJsonConfiguration['targetDefaults']
  ) {
    updateNxJson(tree, { ...readNxJson(tree), targetDefaults });
  }

  const readInputs = () =>
    readProjectConfiguration(tree, 'app1').targets?.['copy-workspace-modules']
      .inputs;

  it('spells out the default inputs on a target that declares none, once', async () => {
    addApp({ executor: EXECUTOR });

    await update(tree);
    await update(tree);

    expect(readInputs()).toEqual(['default', '^default', ...VERSION_INPUTS]);
  });

  it('adds only the missing input to a target that declares its own', async () => {
    addApp({
      executor: EXECUTOR,
      inputs: ['production', '{workspaceRoot}/package.json'],
    });

    await update(tree);

    expect(readInputs()).toEqual([
      'production',
      '{workspaceRoot}/package.json',
      { runtime: 'pnpm --version' },
    ]);
  });

  it.each([
    ['the executor', EXECUTOR, { executor: EXECUTOR }],
    ['the target name', 'copy-workspace-modules', { executor: EXECUTOR }],
  ])(
    'appends to the targetDefaults entry keyed by %s that supplies the inputs',
    async (_, key, target) => {
      setTargetDefaults({ [key]: { inputs: ['production'] } });
      addApp(target);

      await update(tree);

      expect(readInputs()).toBeUndefined();
      expect(readNxJson(tree)?.targetDefaults).toEqual({
        [key]: { inputs: ['production', ...VERSION_INPUTS] },
      });
    }
  );

  it('covers a target whose executor comes from targetDefaults', async () => {
    setTargetDefaults({ 'copy-workspace-modules': { executor: EXECUTOR } });
    addApp({ options: { buildTarget: 'build' } });

    await update(tree);

    expect(readInputs()).toEqual(['default', '^default', ...VERSION_INPUTS]);
  });

  it('leaves targets of other executors alone', async () => {
    addApp({ executor: '@nx/js:prune-lockfile' });

    await update(tree);

    expect(readInputs()).toBeUndefined();
  });

  it('does nothing outside a pnpm workspace', async () => {
    tree.delete('pnpm-lock.yaml');
    addApp({ executor: EXECUTOR });

    await update(tree);

    expect(readInputs()).toBeUndefined();
  });
});
