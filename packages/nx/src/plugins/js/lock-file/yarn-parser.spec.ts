import { joinPathFragments } from '../../../utils/path';
import {
  getYarnLockfileNodes,
  getYarnLockfileDependencies,
  stringifyYarnLockfile,
} from './yarn-parser';
import { pruneProjectGraph } from './project-graph-pruning';
import { createLockFile, getLockFileNodesForName } from './lock-file';
import { output } from '../../../utils/output';
import { parseSyml } from '../../../utils/yarn-syml';
import { vol } from 'memfs';
import { ProjectGraph } from '../../../config/project-graph';
import { PackageJson } from '../../../utils/package-json';
import { ProjectGraphBuilder } from '../../../project-graph/project-graph-builder';
import { CreateDependenciesContext } from '../../../project-graph/plugins';

vi.mock('node:fs', async () => {
  const memFs = (await import('memfs')).fs;
  return {
    ...memFs,
    existsSync: (p) => (p.endsWith('.node') ? true : memFs.existsSync(p)),
  };
});

const { readFileSync: realReadFileSync } =
  await vi.importActual<typeof import('fs')>('fs');
function loadJsonFixture(path: string) {
  return JSON.parse(realReadFileSync(path, 'utf-8'));
}

vi.mock('../../../utils/workspace-root', () => ({
  workspaceRoot: '/root',
}));

vi.mock('../../../hasher/file-hasher', () => ({
  hashArray: (values: string[]) => values.join('|'),
}));

describe('yarn LockFile utility', () => {
  afterEach(() => {
    vol.reset();
  });

  describe('next.js generated', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/@jest/reporters/package.json': '{"version": "28.1.1"}',
        'node_modules/@jest/test-result/package.json': '{"version": "28.1.3"}',
        'node_modules/@jridgewell/gen-mapping/package.json':
          '{"version": "0.3.2"}',
        'node_modules/@jridgewell/trace-mapping/package.json':
          '{"version": "0.3.17"}',
        'node_modules/@rollup/pluginutils/package.json': '{"version": "3.1.0"}',
        'node_modules/@swc/helpers/package.json': '{"version": "0.4.11"}',
        'node_modules/@types/estree/package.json': '{"version": "1.0.0"}',
        'node_modules/@types/node/package.json': '{"version": "18.11.9"}',
        'node_modules/@types/react/package.json': '{"version": "18.0.25"}',
        'node_modules/acorn-walk/package.json': '{"version": "8.2.0"}',
        'node_modules/acorn/package.json': '{"version": "8.8.1"}',
        'node_modules/ajv-keywords/package.json': '{"version": "3.5.2"}',
        'node_modules/ajv/package.json': '{"version": "6.12.6"}',
        'node_modules/ansi-styles/package.json': '{"version": "4.3.0"}',
        'node_modules/argparse/package.json': '{"version": "2.0.1"}',
        'node_modules/aria-query/package.json': '{"version": "4.2.2"}',
        'node_modules/array-flatten/package.json': '{"version": "1.1.1"}',
        'node_modules/array-union/package.json': '{"version": "2.1.0"}',
        'node_modules/async/package.json': '{"version": "3.2.4"}',
        'node_modules/babel-jest/package.json': '{"version": "28.1.1"}',
        'node_modules/bluebird/package.json': '{"version": "3.7.2"}',
        'node_modules/brace-expansion/package.json': '{"version": "1.1.11"}',
        'node_modules/bytes/package.json': '{"version": "3.1.2"}',
        'node_modules/camelcase/package.json': '{"version": "6.3.0"}',
        'node_modules/chalk/package.json': '{"version": "4.1.2"}',
        'node_modules/cliui/package.json': '{"version": "7.0.4"}',
        'node_modules/color-convert/package.json': '{"version": "2.0.1"}',
        'node_modules/color-name/package.json': '{"version": "1.1.4"}',
        'node_modules/colorette/package.json': '{"version": "2.0.19"}',
        'node_modules/commander/package.json': '{"version": "5.1.0"}',
        'node_modules/core-util-is/package.json': '{"version": "1.0.2"}',
        'node_modules/cosmiconfig/package.json': '{"version": "7.1.0"}',
        'node_modules/cssom/package.json': '{"version": "0.5.0"}',
        'node_modules/debug/package.json': '{"version": "4.3.4"}',
        'node_modules/depd/package.json': '{"version": "2.0.0"}',
        'node_modules/diff-sequences/package.json': '{"version": "28.1.1"}',
        'node_modules/doctrine/package.json': '{"version": "2.1.0"}',
        'node_modules/emoji-regex/package.json': '{"version": "9.2.2"}',
        'node_modules/entities/package.json': '{"version": "4.4.0"}',
        'node_modules/escape-string-regexp/package.json':
          '{"version": "1.0.5"}',
        'node_modules/eslint-scope/package.json': '{"version": "5.1.1"}',
        'node_modules/eslint-visitor-keys/package.json': '{"version": "3.3.0"}',
        'node_modules/estraverse/package.json': '{"version": "5.3.0"}',
        'node_modules/estree-walker/package.json': '{"version": "2.0.2"}',
        'node_modules/execa/package.json': '{"version": "5.1.1"}',
        'node_modules/extsprintf/package.json': '{"version": "1.3.0"}',
        'node_modules/fast-glob/package.json': '{"version": "3.2.12"}',
        'node_modules/find-up/package.json': '{"version": "4.1.0"}',
        'node_modules/form-data/package.json': '{"version": "4.0.0"}',
        'node_modules/fs-extra/package.json': '{"version": "10.1.0"}',
        'node_modules/get-stream/package.json': '{"version": "5.2.0"}',
        'node_modules/glob-parent/package.json': '{"version": "5.1.2"}',
        'node_modules/glob/package.json': '{"version": "7.2.3"}',
        'node_modules/globals/package.json': '{"version": "11.12.0"}',
        'node_modules/globby/package.json': '{"version": "11.1.0"}',
        'node_modules/has-flag/package.json': '{"version": "4.0.0"}',
        'node_modules/http-errors/package.json': '{"version": "2.0.0"}',
        'node_modules/human-signals/package.json': '{"version": "2.1.0"}',
        'node_modules/iconv-lite/package.json': '{"version": "0.4.24"}',
        'node_modules/inherits/package.json': '{"version": "2.0.4"}',
        'node_modules/ipaddr.js/package.json': '{"version": "2.0.1"}',
        'node_modules/is-plain-object/package.json': '{"version": "2.0.4"}',
        'node_modules/isarray/package.json': '{"version": "2.0.5"}',
        'node_modules/jest-config/package.json': '{"version": "28.1.3"}',
        'node_modules/jest-diff/package.json': '{"version": "28.1.3"}',
        'node_modules/jest-get-type/package.json': '{"version": "28.0.2"}',
        'node_modules/jest-matcher-utils/package.json': '{"version": "28.1.3"}',
        'node_modules/jest-resolve/package.json': '{"version": "28.1.3"}',
        'node_modules/jest-util/package.json': '{"version": "28.1.3"}',
        'node_modules/jest-worker/package.json': '{"version": "28.1.3"}',
        'node_modules/js-yaml/package.json': '{"version": "4.1.0"}',
        'node_modules/jsesc/package.json': '{"version": "2.5.2"}',
        'node_modules/json-schema-traverse/package.json':
          '{"version": "0.4.1"}',
        'node_modules/json5/package.json': '{"version": "2.2.1"}',
        'node_modules/jsonfile/package.json': '{"version": "6.1.0"}',
        'node_modules/levn/package.json': '{"version": "0.4.1"}',
        'node_modules/loader-utils/package.json': '{"version": "2.0.4"}',
        'node_modules/locate-path/package.json': '{"version": "5.0.0"}',
        'node_modules/make-dir/package.json': '{"version": "3.1.0"}',
        'node_modules/minimatch/package.json': '{"version": "3.1.2"}',
        'node_modules/mkdirp/package.json': '{"version": "0.5.6"}',
        'node_modules/ms/package.json': '{"version": "2.0.0"}',
        'node_modules/optionator/package.json': '{"version": "0.9.1"}',
        'node_modules/p-limit/package.json': '{"version": "3.1.0"}',
        'node_modules/p-locate/package.json': '{"version": "4.1.0"}',
        'node_modules/parse5/package.json': '{"version": "6.0.1"}',
        'node_modules/pify/package.json': '{"version": "2.3.0"}',
        'node_modules/pkg-dir/package.json': '{"version": "4.2.0"}',
        'node_modules/postcss/package.json': '{"version": "8.4.20"}',
        'node_modules/prelude-ls/package.json': '{"version": "1.1.2"}',
        'node_modules/pretty-format/package.json': '{"version": "28.1.3"}',
        'node_modules/proxy-from-env/package.json': '{"version": "1.0.0"}',
        'node_modules/qs/package.json': '{"version": "6.11.0"}',
        'node_modules/react-is/package.json': '{"version": "18.2.0"}',
        'node_modules/readable-stream/package.json': '{"version": "3.6.0"}',
        'node_modules/regenerator-runtime/package.json':
          '{"version": "0.13.7"}',
        'node_modules/resolve-from/package.json': '{"version": "5.0.0"}',
        'node_modules/resolve/package.json': '{"version": "1.22.1"}',
        'node_modules/rxjs/package.json': '{"version": "6.6.7"}',
        'node_modules/safe-buffer/package.json': '{"version": "5.2.1"}',
        'node_modules/schema-utils/package.json': '{"version": "3.1.1"}',
        'node_modules/semver/package.json': '{"version": "6.3.0"}',
        'node_modules/setprototypeof/package.json': '{"version": "1.2.0"}',
        'node_modules/slash/package.json': '{"version": "3.0.0"}',
        'node_modules/slice-ansi/package.json': '{"version": "3.0.0"}',
        'node_modules/source-map-support/package.json': '{"version": "0.5.13"}',
        'node_modules/source-map/package.json': '{"version": "0.6.1"}',
        'node_modules/statuses/package.json': '{"version": "2.0.1"}',
        'node_modules/string_decoder/package.json': '{"version": "1.3.0"}',
        'node_modules/strip-bom/package.json': '{"version": "3.0.0"}',
        'node_modules/supports-color/package.json': '{"version": "7.2.0"}',
        'node_modules/tough-cookie/package.json': '{"version": "4.1.2"}',
        'node_modules/tslib/package.json': '{"version": "2.4.1"}',
        'node_modules/type-check/package.json': '{"version": "0.3.2"}',
        'node_modules/type-fest/package.json': '{"version": "0.20.2"}',
        'node_modules/universalify/package.json': '{"version": "2.0.0"}',
        'node_modules/whatwg-url/package.json': '{"version": "10.0.0"}',
        'node_modules/wrap-ansi/package.json': '{"version": "7.0.0"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    let lockFile;
    let packageJson;

    let graph: ProjectGraph;

    beforeEach(() => {
      lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/nextjs/yarn.lock')
      ).default;
      packageJson = loadJsonFixture(
        joinPathFragments(__dirname, '__fixtures__/nextjs/package.json.fixture')
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      graph = builder.getUpdatedProjectGraph();
    });

    it('should parse root lock file', async () => {
      expect(Object.keys(graph.externalNodes).length).toEqual(1244);
    });

    it('should prune lock file', async () => {
      const appPackageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/nextjs/app/package.json.fixture'
        )
      );

      // this is our pruned lock file structure
      const prunedGraph = pruneProjectGraph(graph, appPackageJson);
      expect(Object.keys(prunedGraph.externalNodes).length).toEqual(864);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        appPackageJson
      );
      expect(result).toEqual(
        require(
          joinPathFragments(__dirname, '__fixtures__/nextjs/app/yarn.lock')
        ).default
      );
    });

    it('should match pruned lock file', () => {
      const appPackageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/nextjs/app/package.json.fixture'
        )
      );
      const prunedGraph = pruneProjectGraph(graph, appPackageJson);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        appPackageJson
      );
      expect(result).toEqual(
        require(
          joinPathFragments(__dirname, '__fixtures__/nextjs/app/yarn.lock')
        ).default
      );
    });
  });

  describe('auxiliary packages', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/@eslint/eslintrc/package.json': '{"version": "1.3.3"}',
        'node_modules/@humanwhocodes/config-array/package.json':
          '{"version": "0.11.7"}',
        'node_modules/@humanwhocodes/module-importer/package.json':
          '{"version": "1.0.1"}',
        'node_modules/@humanwhocodes/object-schema/package.json':
          '{"version": "1.2.1"}',
        'node_modules/@nodelib/fs.scandir/package.json': '{"version": "2.1.5"}',
        'node_modules/@nodelib/fs.stat/package.json': '{"version": "2.0.5"}',
        'node_modules/@nodelib/fs.walk/package.json': '{"version": "1.2.8"}',
        'node_modules/@nrwl/devkit/package.json': '{"version": "15.0.13"}',
        'node_modules/@phenomnomnominal/tsquery/package.json':
          '{"version": "4.1.1"}',
        'node_modules/acorn/package.json': '{"version": "8.8.1"}',
        'node_modules/acorn-jsx/package.json': '{"version": "5.3.2"}',
        'node_modules/ajv/package.json': '{"version": "6.12.6"}',
        'node_modules/ansi-regex/package.json': '{"version": "5.0.1"}',
        'node_modules/ansi-styles/package.json': '{"version": "4.3.0"}',
        'node_modules/app-root-path/package.json': '{"version": "3.1.0"}',
        'node_modules/argparse/package.json': '{"version": "2.0.1"}',
        'node_modules/async/package.json': '{"version": "3.2.4"}',
        'node_modules/balanced-match/package.json': '{"version": "1.0.2"}',
        'node_modules/brace-expansion/package.json': '{"version": "1.1.11"}',
        'node_modules/callsites/package.json': '{"version": "3.1.0"}',
        'node_modules/chalk/package.json': '{"version": "4.1.2"}',
        'node_modules/cliui/package.json': '{"version": "8.0.1"}',
        'node_modules/color-convert/package.json': '{"version": "2.0.1"}',
        'node_modules/color-name/package.json': '{"version": "1.1.4"}',
        'node_modules/concat-map/package.json': '{"version": "0.0.1"}',
        'node_modules/cross-spawn/package.json': '{"version": "7.0.3"}',
        'node_modules/debug/package.json': '{"version": "4.3.4"}',
        'node_modules/deep-is/package.json': '{"version": "0.1.4"}',
        'node_modules/doctrine/package.json': '{"version": "3.0.0"}',
        'node_modules/ejs/package.json': '{"version": "3.1.8"}',
        'node_modules/emoji-regex/package.json': '{"version": "8.0.0"}',
        'node_modules/escalade/package.json': '{"version": "3.1.1"}',
        'node_modules/escape-string-regexp/package.json':
          '{"version": "4.0.0"}',
        'node_modules/eslint/package.json': '{"version": "8.29.0"}',
        'node_modules/eslint-plugin-disable-autofix/package.json':
          '{"version": "3.0.0"}',
        'node_modules/eslint-rule-composer/package.json':
          '{"version": "0.3.0"}',
        'node_modules/eslint-scope/package.json': '{"version": "7.1.1"}',
        'node_modules/eslint-utils/package.json': '{"version": "3.0.0"}',
        'node_modules/eslint-visitor-keys/package.json': '{"version": "3.3.0"}',
        'node_modules/espree/package.json': '{"version": "9.4.1"}',
        'node_modules/esquery/package.json': '{"version": "1.4.0"}',
        'node_modules/esrecurse/package.json': '{"version": "4.3.0"}',
        'node_modules/estraverse/package.json': '{"version": "5.3.0"}',
        'node_modules/esutils/package.json': '{"version": "2.0.3"}',
        'node_modules/fast-deep-equal/package.json': '{"version": "3.1.3"}',
        'node_modules/fast-json-stable-stringify/package.json':
          '{"version": "2.1.0"}',
        'node_modules/fast-levenshtein/package.json': '{"version": "2.0.6"}',
        'node_modules/fastq/package.json': '{"version": "1.14.0"}',
        'node_modules/file-entry-cache/package.json': '{"version": "6.0.1"}',
        'node_modules/filelist/package.json': '{"version": "1.0.4"}',
        'node_modules/find-up/package.json': '{"version": "5.0.0"}',
        'node_modules/flat-cache/package.json': '{"version": "3.0.4"}',
        'node_modules/flatted/package.json': '{"version": "3.2.7"}',
        'node_modules/fs.realpath/package.json': '{"version": "1.0.0"}',
        'node_modules/get-caller-file/package.json': '{"version": "2.0.5"}',
        'node_modules/glob/package.json': '{"version": "7.2.3"}',
        'node_modules/glob-parent/package.json': '{"version": "6.0.2"}',
        'node_modules/globals/package.json': '{"version": "13.18.0"}',
        'node_modules/grapheme-splitter/package.json': '{"version": "1.0.4"}',
        'node_modules/has-flag/package.json': '{"version": "4.0.0"}',
        'node_modules/ignore/package.json': '{"version": "5.2.1"}',
        'node_modules/import-fresh/package.json': '{"version": "3.3.0"}',
        'node_modules/imurmurhash/package.json': '{"version": "0.1.4"}',
        'node_modules/inflight/package.json': '{"version": "1.0.6"}',
        'node_modules/inherits/package.json': '{"version": "2.0.4"}',
        'node_modules/is-extglob/package.json': '{"version": "2.1.1"}',
        'node_modules/is-fullwidth-code-point/package.json':
          '{"version": "3.0.0"}',
        'node_modules/is-glob/package.json': '{"version": "4.0.3"}',
        'node_modules/is-path-inside/package.json': '{"version": "3.0.3"}',
        'node_modules/isexe/package.json': '{"version": "2.0.0"}',
        'node_modules/jake/package.json': '{"version": "10.8.5"}',
        'node_modules/js-sdsl/package.json': '{"version": "4.2.0"}',
        'node_modules/js-tokens/package.json': '{"version": "4.0.0"}',
        'node_modules/js-yaml/package.json': '{"version": "4.1.0"}',
        'node_modules/json-schema-traverse/package.json':
          '{"version": "0.4.1"}',
        'node_modules/json-stable-stringify-without-jsonify/package.json':
          '{"version": "1.0.1"}',
        'node_modules/levn/package.json': '{"version": "0.4.1"}',
        'node_modules/locate-path/package.json': '{"version": "6.0.0"}',
        'node_modules/lodash.merge/package.json': '{"version": "4.6.2"}',
        'node_modules/loose-envify/package.json': '{"version": "1.4.0"}',
        'node_modules/lru-cache/package.json': '{"version": "6.0.0"}',
        'node_modules/minimatch/package.json': '{"version": "3.1.2"}',
        'node_modules/ms/package.json': '{"version": "2.1.2"}',
        'node_modules/natural-compare/package.json': '{"version": "1.4.0"}',
        'node_modules/once/package.json': '{"version": "1.4.0"}',
        'node_modules/optionator/package.json': '{"version": "0.9.1"}',
        'node_modules/p-limit/package.json': '{"version": "3.1.0"}',
        'node_modules/p-locate/package.json': '{"version": "5.0.0"}',
        'node_modules/parent-module/package.json': '{"version": "1.0.1"}',
        'node_modules/path-exists/package.json': '{"version": "4.0.0"}',
        'node_modules/path-is-absolute/package.json': '{"version": "1.0.1"}',
        'node_modules/path-key/package.json': '{"version": "3.1.1"}',
        'node_modules/postgres/package.json': '{"version": "3.2.4"}',
        'node_modules/prelude-ls/package.json': '{"version": "1.2.1"}',
        'node_modules/punycode/package.json': '{"version": "2.1.1"}',
        'node_modules/queue-microtask/package.json': '{"version": "1.2.3"}',
        'node_modules/react/package.json': '{"version": "18.2.0"}',
        'node_modules/regexpp/package.json': '{"version": "3.2.0"}',
        'node_modules/require-directory/package.json': '{"version": "2.1.1"}',
        'node_modules/resolve-from/package.json': '{"version": "4.0.0"}',
        'node_modules/reusify/package.json': '{"version": "1.0.4"}',
        'node_modules/rimraf/package.json': '{"version": "3.0.2"}',
        'node_modules/run-parallel/package.json': '{"version": "1.2.0"}',
        'node_modules/semver/package.json': '{"version": "7.3.4"}',
        'node_modules/shebang-command/package.json': '{"version": "2.0.0"}',
        'node_modules/shebang-regex/package.json': '{"version": "3.0.0"}',
        'node_modules/string-width/package.json': '{"version": "4.2.3"}',
        'node_modules/strip-ansi/package.json': '{"version": "6.0.1"}',
        'node_modules/strip-json-comments/package.json': '{"version": "3.1.1"}',
        'node_modules/supports-color/package.json': '{"version": "7.2.0"}',
        'node_modules/text-table/package.json': '{"version": "0.2.0"}',
        'node_modules/tslib/package.json': '{"version": "2.4.1"}',
        'node_modules/type-check/package.json': '{"version": "0.4.0"}',
        'node_modules/type-fest/package.json': '{"version": "0.20.2"}',
        'node_modules/uri-js/package.json': '{"version": "4.4.1"}',
        'node_modules/which/package.json': '{"version": "2.0.2"}',
        'node_modules/word-wrap/package.json': '{"version": "1.2.3"}',
        'node_modules/wrap-ansi/package.json': '{"version": "7.0.0"}',
        'node_modules/wrappy/package.json': '{"version": "1.0.2"}',
        'node_modules/y18n/package.json': '{"version": "5.0.8"}',
        'node_modules/yallist/package.json': '{"version": "4.0.0"}',
        'node_modules/yargs/package.json': '{"version": "17.6.2"}',
        'node_modules/yargs-parser/package.json': '{"version": "21.1.1"}',
        'node_modules/yocto-queue/package.json': '{"version": "0.1.0"}',
        'node_modules/@types/prop-types/package.json': '{"version": "15.7.5"}',
        'node_modules/@docusaurus/core/package.json': '{"version": "2.4.1"}',
        'node_modules/@docusaurus/react-loadable/package.json':
          '{"version": "5.5.2"}',
        'node_modules/react-loadable/package.json': '{"version": "5.5.2"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should parse yarn classic', async () => {
      const classicLockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn.lock'
        )
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        classicLockFile,
        hash,
        packageJson
      );

      expect(Object.keys(externalNodes).length).toEqual(127);

      expect(externalNodes['npm:minimatch@3.1.2']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "sha512-J7p63hRiAjw1NDEww1W7i37+ByIrOWO5XQQAzZ3VOcL0PNybwpfmV/N05zFAzwQ9USyEcX6t3UO+K5aqBQOIHw==",
            "packageName": "minimatch",
            "version": "3.1.2",
          },
          "name": "npm:minimatch@3.1.2",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:minimatch@5.1.1']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "sha512-362NP+zlprccbEt/SkxKfRMHnNY85V74mVnpUpNyr3F35covl09Kec7/sEFLt3RA4oXmewtoaanoIf67SE5Y5g==",
            "packageName": "minimatch",
            "version": "5.1.1",
          },
          "name": "npm:minimatch@5.1.1",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:postgres']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "postgres|https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
            "packageName": "postgres",
            "version": "https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
          },
          "name": "npm:postgres",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:eslint-plugin-disable-autofix'])
        .toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "sha512-zYDdpaj+1Al8Ki3WpY2I9bOAd8NSgFWGT7yR6KemSi25qWwDMNArnR2q6gDEDKSw+KuYY4shFxkY/JpoNF64tg==",
            "packageName": "eslint-plugin-disable-autofix",
            "version": "npm:@mattlewis92/eslint-plugin-disable-autofix@3.0.0",
          },
          "name": "npm:eslint-plugin-disable-autofix",
          "type": "npm",
        }
      `);
    });

    it('should prune yarn classic', () => {
      const lockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn.lock'
        )
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/package.json.fixture'
        )
      );
      const normalizedPackageJson = {
        name: 'test',
        version: '0.0.0',
        license: 'MIT',
        dependencies: {
          '@nrwl/devkit': '15.0.13',
          'eslint-plugin-disable-autofix':
            'npm:@mattlewis92/eslint-plugin-disable-autofix@3.0.0',
          postgres:
            'https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb',
          yargs: '17.6.2',
        },
        devDependencies: {
          react: '18.2.0',
        },
      };
      const prunedLockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn.lock.pruned'
        )
      ).default;

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      const prunedGraph = pruneProjectGraph(graph, normalizedPackageJson);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        normalizedPackageJson
      );
      expect(result).toEqual(prunedLockFile);
    });

    it('should prune yarn classic with package json with ranges', () => {
      const lockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn.lock'
        )
      ).default;
      const normalizedPackageJson = {
        name: 'test',
        version: '0.0.0',
        license: 'MIT',
        dependencies: {
          '@nrwl/devkit': '^15.0.0',
          'eslint-plugin-disable-autofix':
            'npm:@mattlewis92/eslint-plugin-disable-autofix@3.0.0',
          postgres:
            'https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb',
          yargs: '~17.6.0',
        },
        devDependencies: {
          react: '>=18 < 19',
        },
      };
      const prunedLockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn.lock.pruned'
        )
      ).default;

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        normalizedPackageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      const prunedGraph = pruneProjectGraph(graph, normalizedPackageJson);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        normalizedPackageJson
      );
      expect(result).toEqual(
        prunedLockFile
          .replace('"@nrwl/devkit@15.0.13":', '"@nrwl/devkit@^15.0.0":')
          .replace('react@18.2.0:', '"react@>=18 < 19":')
          .replace('yargs@17.6.2:', 'yargs@~17.6.0:')
      );
    });

    it('should parse yarn berry', async () => {
      const berryLockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn-berry.lock'
        )
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        berryLockFile,
        hash,
        packageJson
      );

      expect(Object.keys(externalNodes).length).toEqual(129);

      expect(externalNodes['npm:minimatch@3.1.2']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "c154e566406683e7bcb746e000b84d74465b3a832c45d59912b9b55cd50dee66e5c4b1e5566dba26154040e51672f9aa450a9aef0c97cfc7336b78b7afb9540a",
            "packageName": "minimatch",
            "version": "3.1.2",
          },
          "name": "npm:minimatch@3.1.2",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:minimatch@5.1.1']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "215edd0978320a3354188f84a537d45841f2449af4df4379f79b9b777e71aa4f5722cc9d1717eabd2a70d38ef76ab7b708d24d83ea6a6c909dfd8833de98b437",
            "packageName": "minimatch",
            "version": "5.1.1",
          },
          "name": "npm:minimatch@5.1.1",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:postgres']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "521660853e0c9f1c604cf43d32c75e2b4675e2d912eaec7bb6749716539dd53f1dfaf575a422087f6a53362f5162f9a4b8a88cc1dadf9d7580423fc05137767a",
            "packageName": "postgres",
            "version": "https://github.com/charsleysa/postgres.git#commit=3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
          },
          "name": "npm:postgres",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:eslint-plugin-disable-autofix'])
        .toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "fb7272c37e5701df14a79d0f8a9d6a0cb521972011ba91d70290eefc33fca589307908a6fb63e2985257b1c7cc3839c076d1c8def0caabddf21a91f13d7c8fc1",
            "packageName": "eslint-plugin-disable-autofix",
            "version": "npm:@mattlewis92/eslint-plugin-disable-autofix@3.0.0",
          },
          "name": "npm:eslint-plugin-disable-autofix",
          "type": "npm",
        }
      `);
    });

    it('should prune yarn berry', () => {
      const lockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn-berry.lock'
        )
      ).default;
      const normalizedPackageJson = {
        name: 'test',
        version: '0.0.0',
        license: 'MIT',
        dependencies: {
          '@nrwl/devkit': '15.0.13',
          'eslint-plugin-disable-autofix':
            'npm:@mattlewis92/eslint-plugin-disable-autofix@3.0.0',
          postgres:
            'https://github.com/charsleysa/postgres.git#commit=3b1a01b2da3e2fafb1a79006f838eff11a8de3cb',
          typescript: '4.8.4',
          yargs: '17.6.2',
        },
        devDependencies: {
          react: '18.2.0',
        },
      };
      const prunedLockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn-berry.lock.pruned'
        )
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      const prunedGraph = pruneProjectGraph(graph, normalizedPackageJson);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        normalizedPackageJson
      );
      expect(result.split('\n').slice(2)).toEqual(
        prunedLockFile.split('\n').slice(2)
      );
    });

    describe('alias duplicate', () => {
      it('should parse yarn berry', async () => {
        const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 6
  cacheKey: 8

"@docusaurus/core@npm:2.4.1":
  version: 2.4.1
  resolution: "@docusaurus/core@npm:2.4.1"
  dependencies:
    "@docusaurus/react-loadable": 5.5.2
    react-loadable: "npm:@docusaurus/react-loadable@5.5.2"
  bin:
    docusaurus: bin/docusaurus.mjs
  checksum: 40c887ef662f7679d803695d4193268c2c177c6d4e13b43b56cc519322522a1608b4bfc4999f6355be778ca7a0256f0d27ab18a19b352a9da1aed66e2644dc82
  languageName: node
  linkType: hard

"@docusaurus/react-loadable@npm:5.5.2, react-loadable@npm:@docusaurus/react-loadable@5.5.2":
  version: 5.5.2
  resolution: "@docusaurus/react-loadable@npm:5.5.2"
  checksum: 930fb9e2936412a12461f210acdc154a433283921ca43ac3fc3b84cb6c12eb738b3a3719373022bf68004efeb1a928dbe36c467d7a1f86454ed6241576d936e7
  languageName: node
  linkType: hard
`;

        const packageJson: PackageJson = {
          name: '@my-ns/example',
          version: '0.0.1',
          type: 'commonjs',
          dependencies: {
            '@docusaurus/core': '2.4.1',
          },
        };

        const hash = uniq('mock-hash');
        const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
          lockFile,
          hash,
          packageJson
        );
        const pg = {
          nodes: {},
          dependencies: {},
          externalNodes,
        };
        const ctx: CreateDependenciesContext = {
          projects: {},
          externalNodes,
          fileMap: {
            nonProjectFiles: [],
            projectFileMap: {},
          },
          filesToProcess: {
            nonProjectFiles: [],
            projectFileMap: {},
          },
          nxJsonConfiguration: null,
          workspaceRoot: '/virtual',
        };
        const dependencies = getYarnLockfileDependencies(
          lockFile,
          hash,
          ctx,
          keyMap
        );

        const builder = new ProjectGraphBuilder(pg);
        for (const dep of dependencies) {
          builder.addDependency(
            dep.source,
            dep.target,
            dep.type,
            'sourceFile' in dep ? dep.sourceFile : null
          );
        }
        const graph = builder.getUpdatedProjectGraph();

        expect(graph.externalNodes).toMatchInlineSnapshot(`
          {
            "npm:@docusaurus/core": {
              "data": {
                "hash": "40c887ef662f7679d803695d4193268c2c177c6d4e13b43b56cc519322522a1608b4bfc4999f6355be778ca7a0256f0d27ab18a19b352a9da1aed66e2644dc82",
                "packageName": "@docusaurus/core",
                "version": "2.4.1",
              },
              "name": "npm:@docusaurus/core",
              "type": "npm",
            },
            "npm:@docusaurus/react-loadable": {
              "data": {
                "hash": "930fb9e2936412a12461f210acdc154a433283921ca43ac3fc3b84cb6c12eb738b3a3719373022bf68004efeb1a928dbe36c467d7a1f86454ed6241576d936e7",
                "packageName": "@docusaurus/react-loadable",
                "version": "5.5.2",
              },
              "name": "npm:@docusaurus/react-loadable",
              "type": "npm",
            },
            "npm:react-loadable": {
              "data": {
                "hash": "930fb9e2936412a12461f210acdc154a433283921ca43ac3fc3b84cb6c12eb738b3a3719373022bf68004efeb1a928dbe36c467d7a1f86454ed6241576d936e7",
                "packageName": "react-loadable",
                "version": "npm:@docusaurus/react-loadable@5.5.2",
              },
              "name": "npm:react-loadable",
              "type": "npm",
            },
          }
        `);
      });

      it('should parse yarn classic', async () => {
        const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@docusaurus/core@2.4.1":
  version "2.4.1"
  resolved "https://registry.yarnpkg.com/@docusaurus/core/-/core-2.4.1.tgz#4b8ff5766131ce3fbccaad0b1daf2ad4dc76f62d"
  integrity sha512-SNsY7PshK3Ri7vtsLXVeAJGS50nJN3RgF836zkyUfAD01Fq+sAk5EwWgLw+nnm5KVNGDu7PRR2kRGDsWvqpo0g==
  dependencies:
    "@docusaurus/react-loadable" "5.5.2"
    react-loadable "npm:@docusaurus/react-loadable@5.5.2"

"@docusaurus/react-loadable@5.5.2", "react-loadable@npm:@docusaurus/react-loadable@5.5.2":
  version "5.5.2"
  resolved "https://registry.yarnpkg.com/@docusaurus/react-loadable/-/react-loadable-5.5.2.tgz#81aae0db81ecafbdaee3651f12804580868fa6ce"
  integrity sha512-A3dYjdBGuy0IGT+wyLIGIKLRE+sAk1iNk0f1HjNDysO7u8lhL4N3VEm+FAubmJbAztn94F7MxBTPmnixbiyFdQ==
`;

        const packageJson: PackageJson = {
          name: '@my-ns/example',
          version: '0.0.1',
          type: 'commonjs',
          dependencies: {
            '@docusaurus/core': '2.4.1',
          },
        };

        const hash = uniq('mock-hash');
        const { nodes: externalNodes } = getYarnLockfileNodes(
          lockFile,
          hash,
          packageJson
        );

        expect(externalNodes).toMatchInlineSnapshot(`
                  {
                    "npm:@docusaurus/core": {
                      "data": {
                        "hash": "sha512-SNsY7PshK3Ri7vtsLXVeAJGS50nJN3RgF836zkyUfAD01Fq+sAk5EwWgLw+nnm5KVNGDu7PRR2kRGDsWvqpo0g==",
                        "packageName": "@docusaurus/core",
                        "version": "2.4.1",
                      },
                      "name": "npm:@docusaurus/core",
                      "type": "npm",
                    },
                    "npm:@docusaurus/react-loadable": {
                      "data": {
                        "hash": "sha512-A3dYjdBGuy0IGT+wyLIGIKLRE+sAk1iNk0f1HjNDysO7u8lhL4N3VEm+FAubmJbAztn94F7MxBTPmnixbiyFdQ==",
                        "packageName": "@docusaurus/react-loadable",
                        "version": "5.5.2",
                      },
                      "name": "npm:@docusaurus/react-loadable",
                      "type": "npm",
                    },
                    "npm:react-loadable": {
                      "data": {
                        "hash": "sha512-A3dYjdBGuy0IGT+wyLIGIKLRE+sAk1iNk0f1HjNDysO7u8lhL4N3VEm+FAubmJbAztn94F7MxBTPmnixbiyFdQ==",
                        "packageName": "react-loadable",
                        "version": "npm:@docusaurus/react-loadable@5.5.2",
                      },
                      "name": "npm:react-loadable",
                      "type": "npm",
                    },
                  }
              `);
      });

      it('should parse external module by yarn classic', () => {
        const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@babel/runtime@7.26.0", "@babel/runtime@^7.1.2", "@babel/runtime@^7.10.3", "@babel/runtime@^7.12.1", "@babel/runtime@^7.12.13", "@babel/runtime@^7.12.5", "@babel/runtime@^7.17.8", "@babel/runtime@^7.20.13", "@babel/runtime@^7.21.0", "@babel/runtime@^7.22.6", "@babel/runtime@^7.23.2", "@babel/runtime@^7.23.8", "@babel/runtime@^7.23.9", "@babel/runtime@^7.24.4", "@babel/runtime@^7.25.9", "@babel/runtime@^7.5.5", "@babel/runtime@^7.6.2", "@babel/runtime@^7.6.3", "@babel/runtime@^7.7.2", "@babel/runtime@^7.7.6", "@babel/runtime@^7.8.4", "@babel/runtime@^7.9.2":
  version "7.26.0"
  resolved "https://registry.yarnpkg.com/@babel/runtime/-/runtime-7.26.0.tgz#8600c2f595f277c60815256418b85356a65173c1"
  integrity sha512-FDSOghenHTiToteC/QRlv2q3DhPZ/oOXTBoirfWNx1Cx3TMVcGWQtMMmQcSvb/JjpNeGzx8Pq/b4fKEJuWm1sw==

"@docusaurus/core@3.7.0":
  version "3.7.0"
  resolved "https://registry.yarnpkg.com/@docusaurus/core/-/core-3.7.0.tgz#e871586d099093723dfe6de81c1ce610aeb20292"
  integrity sha512-b0fUmaL+JbzDIQaamzpAFpTviiaU4cX3Qz8cuo14+HGBCwa0evEK0UYCBFY3n4cLzL8Op1BueeroUD2LYAIHbQ==
  dependencies:
    "@docusaurus/module-type-aliases" "3.7.0"
    react-helmet-async "npm:@slorber/react-helmet-async@1.3.0"

"@docusaurus/module-type-aliases@3.7.0":
  version "3.7.0"
  resolved "https://registry.yarnpkg.com/@docusaurus/module-type-aliases/-/module-type-aliases-3.7.0.tgz#15c0745b829c6966c5b3b2c2527c72b54830b0e5"
  integrity sha512-g7WdPqDNaqA60CmBrr0cORTrsOit77hbsTj7xE2l71YhBn79sxdm7WMK7wfhcaafkbpIh7jv5ef5TOpf1Xv9Lg==
  dependencies:
    react-helmet-async "npm:@slorber/react-helmet-async@*"

"react-helmet-async@npm:@slorber/react-helmet-async@*", "react-helmet-async@npm:@slorber/react-helmet-async@1.3.0":
  version "1.3.0"
  resolved "https://registry.yarnpkg.com/@slorber/react-helmet-async/-/react-helmet-async-1.3.0.tgz#11fbc6094605cf60aa04a28c17e0aab894b4ecff"
  integrity sha512-e9/OK8VhwUSc67diWI8Rb3I0YgI9/SBQtnhe9aEuK6MhZm7ntZZimXgwXnd8W96YTmSOb9M4d8LwhRZyhWr/1A==
  dependencies:
    "@babel/runtime" "^7.12.5"
`;

        const packageJson: PackageJson = {
          name: '@my-ns/example',
          version: '0.0.1',
          type: 'commonjs',
          dependencies: {
            '@docusaurus/core': '3.7.0',
          },
        };

        const hash = uniq('mock-hash');
        const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
          lockFile,
          hash,
          packageJson
        );
        const pg = {
          nodes: {},
          dependencies: {},
          externalNodes,
        };
        const ctx: CreateDependenciesContext = {
          projects: {},
          externalNodes,
          fileMap: {
            nonProjectFiles: [],
            projectFileMap: {},
          },
          filesToProcess: {
            nonProjectFiles: [],
            projectFileMap: {},
          },
          nxJsonConfiguration: null,
          workspaceRoot: '/virtual',
        };
        const dependencies = getYarnLockfileDependencies(
          lockFile,
          hash,
          ctx,
          keyMap
        );
        const builder = new ProjectGraphBuilder(pg);
        for (const dep of dependencies) {
          builder.addDependency(
            dep.source,
            dep.target,
            dep.type,
            'sourceFile' in dep ? dep.sourceFile : null
          );
        }
        const graph = builder.getUpdatedProjectGraph();

        expect(graph.externalNodes).toMatchInlineSnapshot(`
          {
            "npm:@babel/runtime": {
              "data": {
                "hash": "sha512-FDSOghenHTiToteC/QRlv2q3DhPZ/oOXTBoirfWNx1Cx3TMVcGWQtMMmQcSvb/JjpNeGzx8Pq/b4fKEJuWm1sw==",
                "packageName": "@babel/runtime",
                "version": "7.26.0",
              },
              "name": "npm:@babel/runtime",
              "type": "npm",
            },
            "npm:@docusaurus/core": {
              "data": {
                "hash": "sha512-b0fUmaL+JbzDIQaamzpAFpTviiaU4cX3Qz8cuo14+HGBCwa0evEK0UYCBFY3n4cLzL8Op1BueeroUD2LYAIHbQ==",
                "packageName": "@docusaurus/core",
                "version": "3.7.0",
              },
              "name": "npm:@docusaurus/core",
              "type": "npm",
            },
            "npm:@docusaurus/module-type-aliases": {
              "data": {
                "hash": "sha512-g7WdPqDNaqA60CmBrr0cORTrsOit77hbsTj7xE2l71YhBn79sxdm7WMK7wfhcaafkbpIh7jv5ef5TOpf1Xv9Lg==",
                "packageName": "@docusaurus/module-type-aliases",
                "version": "3.7.0",
              },
              "name": "npm:@docusaurus/module-type-aliases",
              "type": "npm",
            },
            "npm:react-helmet-async": {
              "data": {
                "hash": "sha512-e9/OK8VhwUSc67diWI8Rb3I0YgI9/SBQtnhe9aEuK6MhZm7ntZZimXgwXnd8W96YTmSOb9M4d8LwhRZyhWr/1A==",
                "packageName": "react-helmet-async",
                "version": "npm:@slorber/react-helmet-async@*",
              },
              "name": "npm:react-helmet-async",
              "type": "npm",
            },
          }
        `);
      });
    });
  });

  describe('auxiliary tagged version ranges', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/@nrwl/nx-cloud/package.json': '{"version": "16.1.1"}',
        'node_modules/nx-cloud/package.json': '{"version": "16.1.1"}',
        'node_modules/postgres/package.json': '{"version": "3.2.4"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should parse tagged version range in combination with semver', () => {
      const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1

"@nrwl/nx-cloud@16.1.1":
  version "16.1.1"
  resolved "http://localhost:4873/@nrwl%2fnx-cloud/-/nx-cloud-16.1.1.tgz#9e1ed2acff11ab0ae8a4c0c045d412034ac26be7"
  integrity sha512-iJIPP46+saFZK748FKU4u4YZH+Sv3ZvZPbMwGVMhwqhOYcrlO5aSa0lpilyoN8WuhooKNqcCfiqshx6V577fTg==
  dependencies:
    nx-cloud "16.1.1"

nx-cloud@16.1.1, nx-cloud@latest:
  version "16.1.1"
  resolved "http://localhost:4873/nx-cloud/-/nx-cloud-16.1.1.tgz#103ae0f13f5eb05d6ddd6d9bfcafc56cf295a59a"
  integrity sha512-Rq7ynvkYzAJ67N3pDqU6cMqwvWP7WXJGP4EFjLxgUrRHNCccqDPggeAqePodfk3nZEUrZB8F5QBKZuuw1DR3oA==
  dependencies:
    "@nrwl/nx-cloud" "16.1.1"

postgres@charsleysa/postgres#fix-errors-compiled:
  version "3.2.4"
  resolved "https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb"
  `;
      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          'nx-cloud': 'latest',
          postgres: 'charsleysa/postgres#fix-errors-compiled',
        },
      };

      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );

      expect(externalNodes['npm:@nrwl/nx-cloud']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "sha512-iJIPP46+saFZK748FKU4u4YZH+Sv3ZvZPbMwGVMhwqhOYcrlO5aSa0lpilyoN8WuhooKNqcCfiqshx6V577fTg==",
            "packageName": "@nrwl/nx-cloud",
            "version": "16.1.1",
          },
          "name": "npm:@nrwl/nx-cloud",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:nx-cloud']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "sha512-Rq7ynvkYzAJ67N3pDqU6cMqwvWP7WXJGP4EFjLxgUrRHNCccqDPggeAqePodfk3nZEUrZB8F5QBKZuuw1DR3oA==",
            "packageName": "nx-cloud",
            "version": "16.1.1",
          },
          "name": "npm:nx-cloud",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:postgres']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "postgres|https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
            "packageName": "postgres",
            "version": "https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
          },
          "name": "npm:postgres",
          "type": "npm",
        }
      `);
    });

    it('should parse tagged version range in combination with semver in reverse order', () => {
      const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1

"@nrwl/nx-cloud@16.1.1":
  version "16.1.1"
  resolved "http://localhost:4873/@nrwl%2fnx-cloud/-/nx-cloud-16.1.1.tgz#9e1ed2acff11ab0ae8a4c0c045d412034ac26be7"
  integrity sha512-iJIPP46+saFZK748FKU4u4YZH+Sv3ZvZPbMwGVMhwqhOYcrlO5aSa0lpilyoN8WuhooKNqcCfiqshx6V577fTg==
  dependencies:
    nx-cloud "16.1.1"

nx-cloud@latest, nx-cloud@16.1.1:
  version "16.1.1"
  resolved "http://localhost:4873/nx-cloud/-/nx-cloud-16.1.1.tgz#103ae0f13f5eb05d6ddd6d9bfcafc56cf295a59a"
  integrity sha512-Rq7ynvkYzAJ67N3pDqU6cMqwvWP7WXJGP4EFjLxgUrRHNCccqDPggeAqePodfk3nZEUrZB8F5QBKZuuw1DR3oA==
  dependencies:
    "@nrwl/nx-cloud" "16.1.1"

postgres@charsleysa/postgres#fix-errors-compiled:
  version "3.2.4"
  resolved "https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb"
    `;
      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          'nx-cloud': 'latest',
          postgres: 'charsleysa/postgres#fix-errors-compiled',
        },
      };

      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );

      expect(externalNodes['npm:@nrwl/nx-cloud']).toMatchInlineSnapshot(`
          {
            "data": {
              "hash": "sha512-iJIPP46+saFZK748FKU4u4YZH+Sv3ZvZPbMwGVMhwqhOYcrlO5aSa0lpilyoN8WuhooKNqcCfiqshx6V577fTg==",
              "packageName": "@nrwl/nx-cloud",
              "version": "16.1.1",
            },
            "name": "npm:@nrwl/nx-cloud",
            "type": "npm",
          }
        `);
      expect(externalNodes['npm:nx-cloud']).toMatchInlineSnapshot(`
          {
            "data": {
              "hash": "sha512-Rq7ynvkYzAJ67N3pDqU6cMqwvWP7WXJGP4EFjLxgUrRHNCccqDPggeAqePodfk3nZEUrZB8F5QBKZuuw1DR3oA==",
              "packageName": "nx-cloud",
              "version": "16.1.1",
            },
            "name": "npm:nx-cloud",
            "type": "npm",
          }
        `);
      expect(externalNodes['npm:postgres']).toMatchInlineSnapshot(`
          {
            "data": {
              "hash": "postgres|https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
              "packageName": "postgres",
              "version": "https://codeload.github.com/charsleysa/postgres/tar.gz/3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
            },
            "name": "npm:postgres",
            "type": "npm",
          }
        `);
    });

    it('should parse tagged version range', () => {
      const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1

nx-cloud@latest:
  version "16.1.1"
  resolved "http://localhost:4873/nx-cloud/-/nx-cloud-16.1.1.tgz#103ae0f13f5eb05d6ddd6d9bfcafc56cf295a59a"
  integrity sha512-Rq7ynvkYzAJ67N3pDqU6cMqwvWP7WXJGP4EFjLxgUrRHNCccqDPggeAqePodfk3nZEUrZB8F5QBKZuuw1DR3oA==
    `;
      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          'nx-cloud': 'latest',
        },
      };

      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );

      expect(externalNodes['npm:nx-cloud']).toMatchInlineSnapshot(`
          {
            "data": {
              "hash": "sha512-Rq7ynvkYzAJ67N3pDqU6cMqwvWP7WXJGP4EFjLxgUrRHNCccqDPggeAqePodfk3nZEUrZB8F5QBKZuuw1DR3oA==",
              "packageName": "nx-cloud",
              "version": "16.1.1",
            },
            "name": "npm:nx-cloud",
            "type": "npm",
          }
        `);
    });
  });

  describe('auxiliary packages PnP', () => {
    it('should parse yarn berry pnp', () => {
      const berryLockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/yarn-berry.lock'
        )
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/auxiliary-packages/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        berryLockFile,
        hash,
        packageJson
      );

      expect(Object.keys(externalNodes).length).toEqual(129);

      expect(externalNodes['npm:react']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "88e38092da8839b830cda6feef2e8505dec8ace60579e46aa5490fc3dc9bba0bd50336507dc166f43e3afc1c42939c09fe33b25fae889d6f402721dcd78fca1b",
            "packageName": "react",
            "version": "18.2.0",
          },
          "name": "npm:react",
          "type": "npm",
        }
      `);

      expect(externalNodes['npm:typescript']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "ee000bc26848147ad423b581bd250075662a354d84f0e06eb76d3b892328d8d4440b7487b5a83e851b12b255f55d71835b008a66cbf8f255a11e4400159237db|ab417a2f398380c90a6cf5a5f74badd17866adf57f1165617d6a551f059c3ba0a3e4da0d147b3ac5681db9ac76a303c5876394b13b3de75fdd5b1eaa06181c9d|typescript@patch:typescript@npm%3A4.8.4#~builtin<compat/typescript>::version=4.8.4&hash=23ec76",
            "packageName": "typescript",
            "version": "4.8.4",
          },
          "name": "npm:typescript",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:@nrwl/devkit']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "7dcc3600998448c496228e062d7edd8ecf959fa1ddb9721e91bb1f60f1a2284fd0e12e09edc022170988e2fb54acf101c79dc09fe9c54a21c9941e682eb73b92",
            "packageName": "@nrwl/devkit",
            "version": "15.0.13",
          },
          "name": "npm:@nrwl/devkit",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:postgres']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "521660853e0c9f1c604cf43d32c75e2b4675e2d912eaec7bb6749716539dd53f1dfaf575a422087f6a53362f5162f9a4b8a88cc1dadf9d7580423fc05137767a",
            "packageName": "postgres",
            "version": "https://github.com/charsleysa/postgres.git#commit=3b1a01b2da3e2fafb1a79006f838eff11a8de3cb",
          },
          "name": "npm:postgres",
          "type": "npm",
        }
      `);
      expect(externalNodes['npm:eslint-plugin-disable-autofix'])
        .toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "fb7272c37e5701df14a79d0f8a9d6a0cb521972011ba91d70290eefc33fca589307908a6fb63e2985257b1c7cc3839c076d1c8def0caabddf21a91f13d7c8fc1",
            "packageName": "eslint-plugin-disable-autofix",
            "version": "npm:@mattlewis92/eslint-plugin-disable-autofix@3.0.0",
          },
          "name": "npm:eslint-plugin-disable-autofix",
          "type": "npm",
        }
      `);
    });
  });

  describe('duplicate packages', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/@jest/test-result/package.json': '{"version": "28.1.3"}',
        'node_modules/@jridgewell/gen-mapping/package.json':
          '{"version": "0.1.1"}',
        'node_modules/@nrwl/cli/package.json': '{"version": "15.4.0"}',
        'node_modules/@nrwl/tao/package.json': '{"version": "15.4.0"}',
        'node_modules/ansi-styles/package.json': '{"version": "4.3.0"}',
        'node_modules/argparse/package.json': '{"version": "2.0.1"}',
        'node_modules/brace-expansion/package.json': '{"version": "1.1.11"}',
        'node_modules/camelcase/package.json': '{"version": "6.3.0"}',
        'node_modules/chalk/package.json': '{"version": "4.1.2"}',
        'node_modules/cliui/package.json': '{"version": "7.0.4"}',
        'node_modules/color-convert/package.json': '{"version": "2.0.1"}',
        'node_modules/color-name/package.json': '{"version": "1.1.4"}',
        'node_modules/escape-string-regexp/package.json':
          '{"version": "1.0.5"}',
        'node_modules/glob/package.json': '{"version": "7.2.3"}',
        'node_modules/has-flag/package.json': '{"version": "4.0.0"}',
        'node_modules/jest-resolve/package.json': '{"version": "28.1.3"}',
        'node_modules/jest-util/package.json': '{"version": "28.1.3"}',
        'node_modules/js-yaml/package.json': '{"version": "3.14.1"}',
        'node_modules/json5/package.json': '{"version": "1.0.2"}',
        'node_modules/lru-cache/package.json': '{"version": "6.0.0"}',
        'node_modules/minimatch/package.json': '{"version": "3.1.2"}',
        'node_modules/nx/package.json': '{"version": "15.4.0"}',
        'node_modules/p-limit/package.json': '{"version": "3.1.0"}',
        'node_modules/semver/package.json': '{"version": "6.3.0"}',
        'node_modules/strip-bom/package.json': '{"version": "3.0.0"}',
        'node_modules/supports-color/package.json': '{"version": "7.2.0"}',
        'node_modules/tslib/package.json': '{"version": "2.4.1"}',
        'node_modules/yallist/package.json': '{"version": "4.0.0"}',
        'node_modules/yargs-parser/package.json': '{"version": "21.0.1"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should parse root lock file', async () => {
      const classicLockFile = require(
        joinPathFragments(__dirname, '__fixtures__/duplicate-package/yarn.lock')
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/duplicate-package/package.json.fixture'
        )
      );
      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        classicLockFile,
        hash,
        packageJson
      );

      expect(Object.keys(externalNodes).length).toEqual(371);
    });
  });

  describe('optional packages', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/brace-expansion/package.json': '{"version": "1.1.11"}',
        'node_modules/glob/package.json': '{"version": "7.2.3"}',
        'node_modules/lru-cache/package.json': '{"version": "7.14.1"}',
        'node_modules/minimatch/package.json': '{"version": "3.1.2"}',
        'node_modules/minipass/package.json': '{"version": "3.3.6"}',
        'node_modules/ms/package.json': '{"version": "2.1.3"}',
        'node_modules/ssh2/package.json': '{"version": "1.11.0"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should match parsed and pruned graph', async () => {
      const lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/optional/yarn.lock')
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/optional/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      expect(Object.keys(graph.externalNodes).length).toEqual(103);

      const prunedGraph = pruneProjectGraph(graph, packageJson);
      expect(graph).toEqual(prunedGraph);
    });
  });

  describe('pruning', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/@jest/test-result/package.json': '{"version": "28.1.3"}',
        'node_modules/@jridgewell/gen-mapping/package.json':
          '{"version": "0.1.1"}',
        'node_modules/ansi-styles/package.json': '{"version": "4.3.0"}',
        'node_modules/argparse/package.json': '{"version": "2.0.1"}',
        'node_modules/brace-expansion/package.json': '{"version": "1.1.11"}',
        'node_modules/camelcase/package.json': '{"version": "6.3.0"}',
        'node_modules/chalk/package.json': '{"version": "4.1.0"}',
        'node_modules/cliui/package.json': '{"version": "7.0.4"}',
        'node_modules/color-convert/package.json': '{"version": "2.0.1"}',
        'node_modules/color-name/package.json': '{"version": "1.1.4"}',
        'node_modules/escape-string-regexp/package.json':
          '{"version": "1.0.5"}',
        'node_modules/glob/package.json': '{"version": "7.1.4"}',
        'node_modules/has-flag/package.json': '{"version": "4.0.0"}',
        'node_modules/jest-resolve/package.json': '{"version": "28.1.3"}',
        'node_modules/jest-util/package.json': '{"version": "28.1.3"}',
        'node_modules/js-yaml/package.json': '{"version": "4.1.0"}',
        'node_modules/json5/package.json': '{"version": "2.2.3"}',
        'node_modules/lru-cache/package.json': '{"version": "6.0.0"}',
        'node_modules/minimatch/package.json': '{"version": "3.0.5"}',
        'node_modules/p-limit/package.json': '{"version": "3.1.0"}',
        'node_modules/semver/package.json': '{"version": "7.3.4"}',
        'node_modules/strip-bom/package.json': '{"version": "3.0.0"}',
        'node_modules/supports-color/package.json': '{"version": "7.2.0"}',
        'node_modules/tslib/package.json': '{"version": "2.4.1"}',
        'node_modules/yallist/package.json': '{"version": "4.0.0"}',

        'node_modules/@nodelib/fs.scandir/package.json': '{"version": "2.1.5"}',
        'node_modules/@nodelib/fs.stat/package.json': '{"version": "2.0.5"}',
        'node_modules/@nodelib/fs.walk/package.json': '{"version": "1.2.8"}',
        'node_modules/@nrwl/cli/package.json': '{"version": "15.4.5"}',
        'node_modules/@nrwl/devkit/package.json': '{"version": "15.4.5"}',
        'node_modules/@nrwl/linter/package.json': '{"version": "15.4.5"}',
        'node_modules/@nrwl/tao/package.json': '{"version": "15.4.5"}',
        'node_modules/@nrwl/workspace/package.json': '{"version": "15.4.5"}',
        'node_modules/@parcel/watcher/package.json': '{"version": "2.0.4"}',
        'node_modules/@phenomnomnominal/tsquery/package.json':
          '{"version": "4.1.1"}',
        'node_modules/@yarnpkg/lockfile/package.json': '{"version": "1.1.0"}',
        'node_modules/@yarnpkg/parsers/package.json':
          '{"version": "3.0.0-rc.35"}',
        'node_modules/@zkochan/js-yaml/package.json': '{"version": "0.0.6"}',
        'node_modules/ansi-colors/package.json': '{"version": "4.1.3"}',
        'node_modules/ansi-regex/package.json': '{"version": "5.0.1"}',
        'node_modules/anymatch/package.json': '{"version": "3.1.3"}',
        'node_modules/async/package.json': '{"version": "3.2.4"}',
        'node_modules/asynckit/package.json': '{"version": "0.4.0"}',
        'node_modules/axios/package.json': '{"version": "1.2.2"}',
        'node_modules/balanced-match/package.json': '{"version": "1.0.2"}',
        'node_modules/base64-js/package.json': '{"version": "1.5.1"}',
        'node_modules/binary-extensions/package.json': '{"version": "2.2.0"}',
        'node_modules/bl/package.json': '{"version": "4.1.0"}',
        'node_modules/braces/package.json': '{"version": "3.0.2"}',
        'node_modules/buffer/package.json': '{"version": "5.7.1"}',
        'node_modules/chokidar/package.json': '{"version": "3.5.3"}',
        'node_modules/cli-cursor/package.json': '{"version": "3.1.0"}',
        'node_modules/cli-spinners/package.json': '{"version": "2.6.1"}',
        'node_modules/combined-stream/package.json': '{"version": "1.0.8"}',
        'node_modules/concat-map/package.json': '{"version": "0.0.1"}',
        'node_modules/define-lazy-prop/package.json': '{"version": "2.0.0"}',
        'node_modules/delayed-stream/package.json': '{"version": "1.0.0"}',
        'node_modules/dotenv/package.json': '{"version": "10.0.0"}',
        'node_modules/duplexer/package.json': '{"version": "0.1.2"}',
        'node_modules/ejs/package.json': '{"version": "3.1.8"}',
        'node_modules/emoji-regex/package.json': '{"version": "8.0.0"}',
        'node_modules/end-of-stream/package.json': '{"version": "1.4.4"}',
        'node_modules/enquirer/package.json': '{"version": "2.3.6"}',
        'node_modules/escalade/package.json': '{"version": "3.1.1"}',
        'node_modules/esprima/package.json': '{"version": "4.0.1"}',
        'node_modules/esquery/package.json': '{"version": "1.4.0"}',
        'node_modules/estraverse/package.json': '{"version": "5.3.0"}',
        'node_modules/fast-glob/package.json': '{"version": "3.2.7"}',
        'node_modules/fastq/package.json': '{"version": "1.15.0"}',
        'node_modules/figures/package.json': '{"version": "3.2.0"}',
        'node_modules/filelist/package.json': '{"version": "1.0.4"}',
        'node_modules/fill-range/package.json': '{"version": "7.0.1"}',
        'node_modules/flat/package.json': '{"version": "5.0.2"}',
        'node_modules/follow-redirects/package.json': '{"version": "1.15.2"}',
        'node_modules/form-data/package.json': '{"version": "4.0.0"}',
        'node_modules/fs-constants/package.json': '{"version": "1.0.0"}',
        'node_modules/fs-extra/package.json': '{"version": "10.1.0"}',
        'node_modules/fs.realpath/package.json': '{"version": "1.0.0"}',
        'node_modules/fsevents/package.json': '{"version": "2.3.2"}',
        'node_modules/get-caller-file/package.json': '{"version": "2.0.5"}',
        'node_modules/glob-parent/package.json': '{"version": "5.1.2"}',
        'node_modules/graceful-fs/package.json': '{"version": "4.2.10"}',
        'node_modules/ieee754/package.json': '{"version": "1.2.1"}',
        'node_modules/ignore/package.json': '{"version": "5.2.4"}',
        'node_modules/inflight/package.json': '{"version": "1.0.6"}',
        'node_modules/inherits/package.json': '{"version": "2.0.4"}',
        'node_modules/is-binary-path/package.json': '{"version": "2.1.0"}',
        'node_modules/is-docker/package.json': '{"version": "2.2.1"}',
        'node_modules/is-extglob/package.json': '{"version": "2.1.1"}',
        'node_modules/is-fullwidth-code-point/package.json':
          '{"version": "3.0.0"}',
        'node_modules/is-glob/package.json': '{"version": "4.0.3"}',
        'node_modules/is-number/package.json': '{"version": "7.0.0"}',
        'node_modules/is-wsl/package.json': '{"version": "2.2.0"}',
        'node_modules/jake/package.json': '{"version": "10.8.5"}',
        'node_modules/jsonc-parser/package.json': '{"version": "3.2.0"}',
        'node_modules/jsonfile/package.json': '{"version": "6.1.0"}',
        'node_modules/merge2/package.json': '{"version": "1.4.1"}',
        'node_modules/micromatch/package.json': '{"version": "4.0.5"}',
        'node_modules/mime-db/package.json': '{"version": "1.52.0"}',
        'node_modules/mime-types/package.json': '{"version": "2.1.35"}',
        'node_modules/mimic-fn/package.json': '{"version": "2.1.0"}',
        'node_modules/minimist/package.json': '{"version": "1.2.7"}',
        'node_modules/node-addon-api/package.json': '{"version": "3.2.1"}',
        'node_modules/node-gyp-build/package.json': '{"version": "4.6.0"}',
        'node_modules/normalize-path/package.json': '{"version": "3.0.0"}',
        'node_modules/npm-run-path/package.json': '{"version": "4.0.1"}',
        'node_modules/nx/package.json': '{"version": "15.4.5"}',
        'node_modules/once/package.json': '{"version": "1.4.0"}',
        'node_modules/onetime/package.json': '{"version": "5.1.2"}',
        'node_modules/open/package.json': '{"version": "8.4.0"}',
        'node_modules/path-is-absolute/package.json': '{"version": "1.0.1"}',
        'node_modules/path-key/package.json': '{"version": "3.1.1"}',
        'node_modules/picomatch/package.json': '{"version": "2.3.1"}',
        'node_modules/prettier/package.json': '{"version": "2.8.2"}',
        'node_modules/proxy-from-env/package.json': '{"version": "1.1.0"}',
        'node_modules/queue-microtask/package.json': '{"version": "1.2.3"}',
        'node_modules/readable-stream/package.json': '{"version": "3.6.0"}',
        'node_modules/readdirp/package.json': '{"version": "3.6.0"}',
        'node_modules/require-directory/package.json': '{"version": "2.1.1"}',
        'node_modules/restore-cursor/package.json': '{"version": "3.1.0"}',
        'node_modules/reusify/package.json': '{"version": "1.0.4"}',
        'node_modules/rimraf/package.json': '{"version": "3.0.2"}',
        'node_modules/run-parallel/package.json': '{"version": "1.2.0"}',
        'node_modules/rxjs/package.json': '{"version": "6.6.7"}',
        'node_modules/safe-buffer/package.json': '{"version": "5.2.1"}',
        'node_modules/signal-exit/package.json': '{"version": "3.0.7"}',
        'node_modules/sprintf-js/package.json': '{"version": "1.0.3"}',
        'node_modules/string-width/package.json': '{"version": "4.2.3"}',
        'node_modules/string_decoder/package.json': '{"version": "1.3.0"}',
        'node_modules/strip-ansi/package.json': '{"version": "6.0.1"}',
        'node_modules/strong-log-transformer/package.json':
          '{"version": "2.1.0"}',
        'node_modules/tar-stream/package.json': '{"version": "2.2.0"}',
        'node_modules/through/package.json': '{"version": "2.3.8"}',
        'node_modules/tmp/package.json': '{"version": "0.2.1"}',
        'node_modules/to-regex-range/package.json': '{"version": "5.0.1"}',
        'node_modules/tsconfig-paths/package.json': '{"version": "4.1.2"}',
        'node_modules/typescript/package.json': '{"version": "4.8.4"}',
        'node_modules/universalify/package.json': '{"version": "2.0.0"}',
        'node_modules/util-deprecate/package.json': '{"version": "1.0.2"}',
        'node_modules/v8-compile-cache/package.json': '{"version": "2.3.0"}',
        'node_modules/wrap-ansi/package.json': '{"version": "7.0.0"}',
        'node_modules/wrappy/package.json': '{"version": "1.0.2"}',
        'node_modules/y18n/package.json': '{"version": "5.0.8"}',
        'node_modules/yargs/package.json': '{"version": "17.6.2"}',
        'node_modules/yargs-parser/package.json': '{"version": "21.1.1"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should prune single package', () => {
      const lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/pruning/yarn.lock')
      ).default;

      const typescriptPackageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/pruning/typescript/package.json.fixture'
        )
      );
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/pruning/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      const prunedGraph = pruneProjectGraph(graph, typescriptPackageJson);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        typescriptPackageJson
      );
      expect(result).toEqual(
        require(
          joinPathFragments(
            __dirname,
            '__fixtures__/pruning/typescript/yarn.lock'
          )
        ).default
      );
    });

    it('should prune multi packages', () => {
      const lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/pruning/yarn.lock')
      ).default;

      const multiPackageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/pruning/devkit-yargs/package.json.fixture'
        )
      );
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/pruning/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      const prunedGraph = pruneProjectGraph(graph, multiPackageJson);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        multiPackageJson
      );
      expect(result).toEqual(
        require(
          joinPathFragments(
            __dirname,
            '__fixtures__/pruning/devkit-yargs/yarn.lock'
          )
        ).default
      );
    });
  });

  describe('workspaces', () => {
    beforeEach(() => {
      const fileSys = {
        'packages/package-a/package.json':
          '{"name": "package-a", "version": "0.0.1", "dependencies": { "react": "18" } }',
        'node_modules/react/package.json': '{"version": "17.0.2"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should parse classic lock file', async () => {
      const lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/workspaces/yarn.lock')
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/workspaces/package.json.fixture'
        )
      );
      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );

      expect(Object.keys(externalNodes).length).toEqual(5);
    });

    it('should parse berry lock file', async () => {
      const lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/workspaces/yarn.lock.berry')
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/workspaces/package.json.fixture'
        )
      );
      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );

      expect(Object.keys(externalNodes).length).toEqual(5);
    });
  });

  describe('different registry', () => {
    const prunedPackageJson: PackageJson = {
      name: '@my-ns/example',
      version: '0.0.1',
      type: 'commonjs',
      dependencies: {
        '@gitlab-examples/semantic-release-npm': '2.0.1',
      },
      peerDependencies: {
        tslib: '2.5.0',
      },
      main: './src/index.js',
      types: './src/index.d.ts',
    };

    beforeEach(() => {
      const fileSys = {
        'node_modules/@gitlab-examples/semantic-release-npm/package.json':
          '{"version": "2.0.1"}',
        'node_modules/tslib/package.json': '{"version": "2.5.0"}',
        'node_modules/type-fest/package.json': '{"version": "0.20.2"}',
        'node_modules/@gar/promisify/package.json': '{"version": "1.1.3"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should parse and prune classic', () => {
      const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@gitlab-examples/semantic-release-npm@^2.0.1":
  version "2.0.1"
  resolved "https://gitlab.com/api/v4/projects/22738259/packages/npm/@gitlab-examples/semantic-release-npm/-/@gitlab-examples/semantic-release-npm-2.0.1.tgz#923345c3fdc51c6cdf921e7c0e9b43e999caa61a"
  integrity sha1-kjNFw/3FHGzfkh58DptD6ZnKpho=

tslib@^2.3.0, tslib@^2.4.0:
  version "2.5.0"
  resolved "https://registry.yarnpkg.com/tslib/-/tslib-2.5.0.tgz#42bfed86f5787aeb41d031866c8f402429e0fddf"
  integrity sha512-336iVw3rtn2BUK7ORdIAHTyxHGRIHVReokCR3XjbckJMK7ms8FysBfhLR8IXnAgy7T0PTPNBWKiH514FOW/WSg==

type-fest@^0.20.2:
  version "0.20.2"
  resolved "https://registry.yarnpkg.com/type-fest/-/type-fest-0.20.2.tgz#1bf207f4b28f91583666cb5fbd327887301cd5f4"
  integrity sha512-Ne+eE4r0/iWnpAxD852z3A+N0Bt5RN//NjJwRd2VFHEmrywxf5vsZlh4R6lixl6B+wz/8d+maTSAkN1FIkI3LQ==
`;

      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          '@gitlab-examples/semantic-release-npm': '^2.0.1',
          'type-fest': '^0.20.2',
        },
        peerDependencies: {
          tslib: '^2.4.0',
        },
      };
      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();
      expect(graph.externalNodes['npm:tslib']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "sha512-336iVw3rtn2BUK7ORdIAHTyxHGRIHVReokCR3XjbckJMK7ms8FysBfhLR8IXnAgy7T0PTPNBWKiH514FOW/WSg==",
            "packageName": "tslib",
            "version": "2.5.0",
          },
          "name": "npm:tslib",
          "type": "npm",
        }
      `);
      expect(graph.externalNodes['npm:@gitlab-examples/semantic-release-npm'])
        .toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "sha1-kjNFw/3FHGzfkh58DptD6ZnKpho=",
            "packageName": "@gitlab-examples/semantic-release-npm",
            "version": "2.0.1",
          },
          "name": "npm:@gitlab-examples/semantic-release-npm",
          "type": "npm",
        }
      `);
      const prunedGraph = pruneProjectGraph(graph, prunedPackageJson);
      expect(stringifyYarnLockfile(prunedGraph, lockFile, prunedPackageJson))
        .toMatchInlineSnapshot(`
        "# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
        # yarn lockfile v1


        "@gitlab-examples/semantic-release-npm@2.0.1":
          version "2.0.1"
          resolved "https://gitlab.com/api/v4/projects/22738259/packages/npm/@gitlab-examples/semantic-release-npm/-/@gitlab-examples/semantic-release-npm-2.0.1.tgz#923345c3fdc51c6cdf921e7c0e9b43e999caa61a"
          integrity sha1-kjNFw/3FHGzfkh58DptD6ZnKpho=

        tslib@2.5.0:
          version "2.5.0"
          resolved "https://registry.yarnpkg.com/tslib/-/tslib-2.5.0.tgz#42bfed86f5787aeb41d031866c8f402429e0fddf"
          integrity sha512-336iVw3rtn2BUK7ORdIAHTyxHGRIHVReokCR3XjbckJMK7ms8FysBfhLR8IXnAgy7T0PTPNBWKiH514FOW/WSg==
        "
      `);
    });

    it('should parse and prune berry', () => {
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 6
  cacheKey: 8

"@gar/promisify@npm:^1.1.3":
  version: 1.1.3
  resolution: "@gar/promisify@npm:1.1.3"
  checksum: 4059f790e2d07bf3c3ff3e0fec0daa8144fe35c1f6e0111c9921bd32106adaa97a4ab096ad7dab1e28ee6a9060083c4d1a4ada42a7f5f3f7a96b8812e2b757c1
  languageName: node
  linkType: hard

"@gitlab-examples/semantic-release-npm@npm:^2.0.1":
  version: 2.0.1
  resolution: "@gitlab-examples/semantic-release-npm@npm:2.0.1::__archiveUrl=https%3A%2F%2Fgitlab.com%2Fapi%2Fv4%2Fprojects%2F22738259%2Fpackages%2Fnpm%2F%40gitlab-examples%2Fsemantic-release-npm%2F-%2F%40gitlab-examples%2Fsemantic-release-npm-2.0.1.tgz"
  checksum: 1944ac24ebb3e7c30db4fe743b75f0bb3b82a0c142c9ba435aa8224005fcc2bc709e21cec109c6f67d6290e0abb6032a55eaca38ca950711bf03317d128db30a
  languageName: node
  linkType: hard

"tslib@npm:^2.3.0, tslib@npm:^2.4.0":
  version: 2.5.0
  resolution: "tslib@npm:2.5.0"
  checksum: ae3ed5f9ce29932d049908ebfdf21b3a003a85653a9a140d614da6b767a93ef94f460e52c3d787f0e4f383546981713f165037dc2274df212ea9f8a4541004e1
  languageName: node
  linkType: hard
`;

      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          '@gitlab-examples/semantic-release-npm': '^2.0.1',
          '@gar/promisify': '^1.1.3',
        },
        peerDependencies: {
          tslib: '^2.4.0',
        },
      };

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      expect(graph.externalNodes['npm:tslib']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "ae3ed5f9ce29932d049908ebfdf21b3a003a85653a9a140d614da6b767a93ef94f460e52c3d787f0e4f383546981713f165037dc2274df212ea9f8a4541004e1",
            "packageName": "tslib",
            "version": "2.5.0",
          },
          "name": "npm:tslib",
          "type": "npm",
        }
      `);
      expect(graph.externalNodes['npm:@gitlab-examples/semantic-release-npm'])
        .toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "1944ac24ebb3e7c30db4fe743b75f0bb3b82a0c142c9ba435aa8224005fcc2bc709e21cec109c6f67d6290e0abb6032a55eaca38ca950711bf03317d128db30a",
            "packageName": "@gitlab-examples/semantic-release-npm",
            "version": "2.0.1",
          },
          "name": "npm:@gitlab-examples/semantic-release-npm",
          "type": "npm",
        }
      `);

      const prunedGraph = pruneProjectGraph(graph, prunedPackageJson);
      expect(stringifyYarnLockfile(prunedGraph, lockFile, prunedPackageJson))
        .toMatchInlineSnapshot(`
        "# This file is generated by running "yarn install" inside your project.
        # Manual changes might be lost - proceed with caution!

        __metadata:
          version: 6
          cacheKey: 8

        "@gitlab-examples/semantic-release-npm@npm:2.0.1":
          version: 2.0.1
          resolution: "@gitlab-examples/semantic-release-npm@npm:2.0.1::__archiveUrl=https%3A%2F%2Fgitlab.com%2Fapi%2Fv4%2Fprojects%2F22738259%2Fpackages%2Fnpm%2F%40gitlab-examples%2Fsemantic-release-npm%2F-%2F%40gitlab-examples%2Fsemantic-release-npm-2.0.1.tgz"
          checksum: 1944ac24ebb3e7c30db4fe743b75f0bb3b82a0c142c9ba435aa8224005fcc2bc709e21cec109c6f67d6290e0abb6032a55eaca38ca950711bf03317d128db30a
          languageName: node
          linkType: hard

        "@my-ns/example@workspace:.":
          version: 0.0.0-use.local
          resolution: "@my-ns/example@workspace:."
          dependencies:
            "@gitlab-examples/semantic-release-npm": 2.0.1
          peerDependencies:
            tslib: 2.5.0
          languageName: unknown
          linkType: soft

        "tslib@npm:2.5.0":
          version: 2.5.0
          resolution: "tslib@npm:2.5.0"
          checksum: ae3ed5f9ce29932d049908ebfdf21b3a003a85653a9a140d614da6b767a93ef94f460e52c3d787f0e4f383546981713f165037dc2274df212ea9f8a4541004e1
          languageName: node
          linkType: hard
        "
      `);
    });
  });

  describe('mixed keys', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/@isaacs/cliui/package.json': '{"version": "8.0.2"}',
        'node_modules/ansi-regex/package.json': '{"version": "5.0.1"}',
        'node_modules/ansi-styles/package.json': '{"version": "4.3.0"}',
        'node_modules/cliui/package.json': '{"version": "8.0.1"}',
        'node_modules/color-convert/package.json': '{"version": "2.0.1"}',
        'node_modules/color-name/package.json': '{"version": "1.1.4"}',
        'node_modules/eastasianwidth/package.json': '{"version": "0.2.0"}',
        'node_modules/emoji-regex/package.json': '{"version": "8.0.0"}',
        'node_modules/is-fullwidth-code-point/package.json':
          '{"version": "3.0.0"}',
        'node_modules/string-width/package.json': '{"version": "5.1.2"}',
        'node_modules/string-width-cjs/package.json': '{"version": "4.2.3"}',
        'node_modules/strip-ansi/package.json': '{"version": "7.0.1"}',
        'node_modules/strip-ansi-cjs/package.json': '{"version": "6.0.1"}',
        'node_modules/wrap-ansi/package.json': '{"version": "8.1.0"}',
        'node_modules/wrap-ansi-cjs/package.json': '{"version": "7.0.0"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should parse classic and prune packages with mixed keys', () => {
      const lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/mixed-keys/yarn.lock')
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/mixed-keys/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      expect(graph.externalNodes).toMatchInlineSnapshot(`
        {
          "npm:@isaacs/cliui": {
            "data": {
              "hash": "sha512-O8jcjabXaleOG9DQ0+ARXWZBTfnP4WNAqzuiJK7ll44AmxGKv/J2M4TPjxjY3znBCfvBXFzucm1twdyFybFqEA==",
              "packageName": "@isaacs/cliui",
              "version": "8.0.2",
            },
            "name": "npm:@isaacs/cliui",
            "type": "npm",
          },
          "npm:ansi-regex@5.0.1": {
            "data": {
              "hash": "sha512-quJQXlTSUGL2LH9SUXo8VwsY4soanhgo6LNSm84E1LBcE8s3O0wpdiRzyR9z/ZZJMlMWv37qOOb9pdJlMUEKFQ==",
              "packageName": "ansi-regex",
              "version": "5.0.1",
            },
            "name": "npm:ansi-regex@5.0.1",
            "type": "npm",
          },
          "npm:ansi-regex@6.0.1": {
            "data": {
              "hash": "sha512-n5M855fKb2SsfMIiFFoVrABHJC8QtHwVx+mHWP3QcEqBHYienj5dHSgjbxtC0WEZXYt4wcD6zrQElDPhFuZgfA==",
              "packageName": "ansi-regex",
              "version": "6.0.1",
            },
            "name": "npm:ansi-regex@6.0.1",
            "type": "npm",
          },
          "npm:ansi-styles@4.3.0": {
            "data": {
              "hash": "sha512-zbB9rCJAT1rbjiVDb2hqKFHNYLxgtk8NURxZ3IZwD3F6NtxbXZQCnnSi1Lkx+IDohdPlFp222wVALIheZJQSEg==",
              "packageName": "ansi-styles",
              "version": "4.3.0",
            },
            "name": "npm:ansi-styles@4.3.0",
            "type": "npm",
          },
          "npm:ansi-styles@6.2.1": {
            "data": {
              "hash": "sha512-bN798gFfQX+viw3R7yrGWRqnrN2oRkEkUjjl4JNn4E8GxxbjtG3FbrEIIY3l8/hrwUwIeCZvi4QuOTP4MErVug==",
              "packageName": "ansi-styles",
              "version": "6.2.1",
            },
            "name": "npm:ansi-styles@6.2.1",
            "type": "npm",
          },
          "npm:cliui": {
            "data": {
              "hash": "sha512-BSeNnyus75C4//NQ9gQt1/csTXyo/8Sb+afLAkzAptFuMsod9HFokGNudZpi/oQV73hnVK+sR+5PVRMd+Dr7YQ==",
              "packageName": "cliui",
              "version": "8.0.1",
            },
            "name": "npm:cliui",
            "type": "npm",
          },
          "npm:color-convert": {
            "data": {
              "hash": "sha512-RRECPsj7iu/xb5oKYcsFHSppFNnsj/52OVTRKb4zP5onXwVF3zVmmToNcOfGC+CRDpfK/U584fMg38ZHCaElKQ==",
              "packageName": "color-convert",
              "version": "2.0.1",
            },
            "name": "npm:color-convert",
            "type": "npm",
          },
          "npm:color-name": {
            "data": {
              "hash": "sha512-dOy+3AuW3a2wNbZHIuMZpTcgjGuLU/uBL/ubcZF9OXbDo8ff4O8yVp5Bf0efS8uEoYo5q4Fx7dY9OgQGXgAsQA==",
              "packageName": "color-name",
              "version": "1.1.4",
            },
            "name": "npm:color-name",
            "type": "npm",
          },
          "npm:eastasianwidth": {
            "data": {
              "hash": "sha512-I88TYZWc9XiYHRQ4/3c5rjjfgkjhLyW2luGIheGERbNQ6OY7yTybanSpDXZa8y7VUP9YmDcYa+eyq4ca7iLqWA==",
              "packageName": "eastasianwidth",
              "version": "0.2.0",
            },
            "name": "npm:eastasianwidth",
            "type": "npm",
          },
          "npm:emoji-regex@8.0.0": {
            "data": {
              "hash": "sha512-MSjYzcWNOA0ewAHpz0MxpYFvwg6yjy1NG3xteoqz644VCo/RPgnr1/GGt+ic3iJTzQ8Eu3TdM14SawnVUmGE6A==",
              "packageName": "emoji-regex",
              "version": "8.0.0",
            },
            "name": "npm:emoji-regex@8.0.0",
            "type": "npm",
          },
          "npm:emoji-regex@9.2.2": {
            "data": {
              "hash": "sha512-L18DaJsXSUk2+42pv8mLs5jJT2hqFkFE4j21wOmgbUqsZ2hL72NsUU785g9RXgo3s0ZNgVl42TiHp3ZtOv/Vyg==",
              "packageName": "emoji-regex",
              "version": "9.2.2",
            },
            "name": "npm:emoji-regex@9.2.2",
            "type": "npm",
          },
          "npm:is-fullwidth-code-point": {
            "data": {
              "hash": "sha512-zymm5+u+sCsSWyD9qNaejV3DFvhCKclKdizYaJUuHA83RLjb7nSuGnddCHGv0hk+KY7BMAlsWeK4Ueg6EV6XQg==",
              "packageName": "is-fullwidth-code-point",
              "version": "3.0.0",
            },
            "name": "npm:is-fullwidth-code-point",
            "type": "npm",
          },
          "npm:string-width-cjs": {
            "data": {
              "hash": "sha512-wKyQRQpjJ0sIp62ErSZdGsjMJWsap5oRNihHhu6G7JVO/9jIB6UyevL+tXuOqrng8j/cxKTWyWUwvSTriiZz/g==",
              "packageName": "string-width-cjs",
              "version": "npm:string-width@^4.2.0",
            },
            "name": "npm:string-width-cjs",
            "type": "npm",
          },
          "npm:string-width@4.2.3": {
            "data": {
              "hash": "sha512-wKyQRQpjJ0sIp62ErSZdGsjMJWsap5oRNihHhu6G7JVO/9jIB6UyevL+tXuOqrng8j/cxKTWyWUwvSTriiZz/g==",
              "packageName": "string-width",
              "version": "4.2.3",
            },
            "name": "npm:string-width@4.2.3",
            "type": "npm",
          },
          "npm:string-width@5.1.2": {
            "data": {
              "hash": "sha512-HnLOCR3vjcY8beoNLtcjZ5/nxn2afmME6lhrDrebokqMap+XbeW8n9TXpPDOqdGK5qcI3oT0GKTW6wC7EMiVqA==",
              "packageName": "string-width",
              "version": "5.1.2",
            },
            "name": "npm:string-width@5.1.2",
            "type": "npm",
          },
          "npm:strip-ansi-cjs": {
            "data": {
              "hash": "sha512-Y38VPSHcqkFrCpFnQ9vuSXmquuv5oXOKpGeT6aGrr3o3Gc9AlVa6JBfUSOCnbxGGZF+/0ooI7KrPuUSztUdU5A==",
              "packageName": "strip-ansi-cjs",
              "version": "npm:strip-ansi@^6.0.1",
            },
            "name": "npm:strip-ansi-cjs",
            "type": "npm",
          },
          "npm:strip-ansi@6.0.1": {
            "data": {
              "hash": "sha512-Y38VPSHcqkFrCpFnQ9vuSXmquuv5oXOKpGeT6aGrr3o3Gc9AlVa6JBfUSOCnbxGGZF+/0ooI7KrPuUSztUdU5A==",
              "packageName": "strip-ansi",
              "version": "6.0.1",
            },
            "name": "npm:strip-ansi@6.0.1",
            "type": "npm",
          },
          "npm:strip-ansi@7.0.1": {
            "data": {
              "hash": "sha512-cXNxvT8dFNRVfhVME3JAe98mkXDYN2O1l7jmcwMnOslDeESg1rF/OZMtK0nRAhiari1unG5cD4jG3rapUAkLbw==",
              "packageName": "strip-ansi",
              "version": "7.0.1",
            },
            "name": "npm:strip-ansi@7.0.1",
            "type": "npm",
          },
          "npm:wrap-ansi-cjs": {
            "data": {
              "hash": "sha512-YVGIj2kamLSTxw6NsZjoBxfSwsn0ycdesmc4p+Q21c5zPuZ1pl+NfxVdxPtdHvmNVOQ6XSYG4AUtyt/Fi7D16Q==",
              "packageName": "wrap-ansi-cjs",
              "version": "npm:wrap-ansi@^7.0.0",
            },
            "name": "npm:wrap-ansi-cjs",
            "type": "npm",
          },
          "npm:wrap-ansi@7.0.0": {
            "data": {
              "hash": "sha512-YVGIj2kamLSTxw6NsZjoBxfSwsn0ycdesmc4p+Q21c5zPuZ1pl+NfxVdxPtdHvmNVOQ6XSYG4AUtyt/Fi7D16Q==",
              "packageName": "wrap-ansi",
              "version": "7.0.0",
            },
            "name": "npm:wrap-ansi@7.0.0",
            "type": "npm",
          },
          "npm:wrap-ansi@8.1.0": {
            "data": {
              "hash": "sha512-si7QWI6zUMq56bESFvagtmzMdGOtoxfR+Sez11Mobfc7tm+VkUckk9bW2UeffTGVUbOksxmSw0AA2gs8g71NCQ==",
              "packageName": "wrap-ansi",
              "version": "8.1.0",
            },
            "name": "npm:wrap-ansi@8.1.0",
            "type": "npm",
          },
        }
      `);

      const prunedGraph = pruneProjectGraph(graph, packageJson);
      const result = stringifyYarnLockfile(prunedGraph, lockFile, packageJson);
      expect(result).toEqual(lockFile);
    });

    it('should parse berry and prune packages with mixed keys', () => {
      const lockFile = require(
        joinPathFragments(__dirname, '__fixtures__/mixed-keys/yarn-berry.lock')
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/mixed-keys/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      expect(graph.externalNodes).toMatchInlineSnapshot(`
        {
          "npm:@isaacs/cliui": {
            "data": {
              "hash": "4a473b9b32a7d4d3cfb7a614226e555091ff0c5a29a1734c28c72a182c2f6699b26fc6b5c2131dfd841e86b185aea714c72201d7c98c2fba5f17709333a67aeb",
              "packageName": "@isaacs/cliui",
              "version": "8.0.2",
            },
            "name": "npm:@isaacs/cliui",
            "type": "npm",
          },
          "npm:ansi-regex@5.0.1": {
            "data": {
              "hash": "2aa4bb54caf2d622f1afdad09441695af2a83aa3fe8b8afa581d205e57ed4261c183c4d3877cee25794443fde5876417d859c108078ab788d6af7e4fe52eb66b",
              "packageName": "ansi-regex",
              "version": "5.0.1",
            },
            "name": "npm:ansi-regex@5.0.1",
            "type": "npm",
          },
          "npm:ansi-regex@6.0.1": {
            "data": {
              "hash": "1ff8b7667cded1de4fa2c9ae283e979fc87036864317da86a2e546725f96406746411d0d85e87a2d12fa5abd715d90006de7fa4fa0477c92321ad3b4c7d4e169",
              "packageName": "ansi-regex",
              "version": "6.0.1",
            },
            "name": "npm:ansi-regex@6.0.1",
            "type": "npm",
          },
          "npm:ansi-styles@4.3.0": {
            "data": {
              "hash": "513b44c3b2105dd14cc42a19271e80f386466c4be574bccf60b627432f9198571ebf4ab1e4c3ba17347658f4ee1711c163d574248c0c1cdc2d5917a0ad582ec4",
              "packageName": "ansi-styles",
              "version": "4.3.0",
            },
            "name": "npm:ansi-styles@4.3.0",
            "type": "npm",
          },
          "npm:ansi-styles@6.2.1": {
            "data": {
              "hash": "ef940f2f0ced1a6347398da88a91da7930c33ecac3c77b72c5905f8b8fe402c52e6fde304ff5347f616e27a742da3f1dc76de98f6866c69251ad0b07a66776d9",
              "packageName": "ansi-styles",
              "version": "6.2.1",
            },
            "name": "npm:ansi-styles@6.2.1",
            "type": "npm",
          },
          "npm:cliui": {
            "data": {
              "hash": "79648b3b0045f2e285b76fb2e24e207c6db44323581e421c3acbd0e86454cba1b37aea976ab50195a49e7384b871e6dfb2247ad7dec53c02454ac6497394cb56",
              "packageName": "cliui",
              "version": "8.0.1",
            },
            "name": "npm:cliui",
            "type": "npm",
          },
          "npm:color-convert": {
            "data": {
              "hash": "79e6bdb9fd479a205c71d89574fccfb22bd9053bd98c6c4d870d65c132e5e904e6034978e55b43d69fcaa7433af2016ee203ce76eeba9cfa554b373e7f7db336",
              "packageName": "color-convert",
              "version": "2.0.1",
            },
            "name": "npm:color-convert",
            "type": "npm",
          },
          "npm:color-name": {
            "data": {
              "hash": "b0445859521eb4021cd0fb0cc1a75cecf67fceecae89b63f62b201cca8d345baf8b952c966862a9d9a2632987d4f6581f0ec8d957dfacece86f0a7919316f610",
              "packageName": "color-name",
              "version": "1.1.4",
            },
            "name": "npm:color-name",
            "type": "npm",
          },
          "npm:eastasianwidth": {
            "data": {
              "hash": "7d00d7cd8e49b9afa762a813faac332dee781932d6f2c848dc348939c4253f1d4564341b7af1d041853bc3f32c2ef141b58e0a4d9862c17a7f08f68df1e0f1ed",
              "packageName": "eastasianwidth",
              "version": "0.2.0",
            },
            "name": "npm:eastasianwidth",
            "type": "npm",
          },
          "npm:emoji-regex@8.0.0": {
            "data": {
              "hash": "d4c5c39d5a9868b5fa152f00cada8a936868fd3367f33f71be515ecee4c803132d11b31a6222b2571b1e5f7e13890156a94880345594d0ce7e3c9895f560f192",
              "packageName": "emoji-regex",
              "version": "8.0.0",
            },
            "name": "npm:emoji-regex@8.0.0",
            "type": "npm",
          },
          "npm:emoji-regex@9.2.2": {
            "data": {
              "hash": "8487182da74aabd810ac6d6f1994111dfc0e331b01271ae01ec1eb0ad7b5ecc2bbbbd2f053c05cb55a1ac30449527d819bbfbf0e3de1023db308cbcb47f86601",
              "packageName": "emoji-regex",
              "version": "9.2.2",
            },
            "name": "npm:emoji-regex@9.2.2",
            "type": "npm",
          },
          "npm:is-fullwidth-code-point": {
            "data": {
              "hash": "44a30c29457c7fb8f00297bce733f0a64cd22eca270f83e58c105e0d015e45c019491a4ab2faef91ab51d4738c670daff901c799f6a700e27f7314029e99e348",
              "packageName": "is-fullwidth-code-point",
              "version": "3.0.0",
            },
            "name": "npm:is-fullwidth-code-point",
            "type": "npm",
          },
          "npm:string-width-cjs": {
            "data": {
              "hash": "e52c10dc3fbfcd6c3a15f159f54a90024241d0f149cf8aed2982a2d801d2e64df0bf1dc351cf8e95c3319323f9f220c16e740b06faecd53e2462df1d2b5443fb",
              "packageName": "string-width-cjs",
              "version": "npm:string-width@^4.2.0",
            },
            "name": "npm:string-width-cjs",
            "type": "npm",
          },
          "npm:string-width@4.2.3": {
            "data": {
              "hash": "e52c10dc3fbfcd6c3a15f159f54a90024241d0f149cf8aed2982a2d801d2e64df0bf1dc351cf8e95c3319323f9f220c16e740b06faecd53e2462df1d2b5443fb",
              "packageName": "string-width",
              "version": "4.2.3",
            },
            "name": "npm:string-width@4.2.3",
            "type": "npm",
          },
          "npm:string-width@5.1.2": {
            "data": {
              "hash": "7369deaa29f21dda9a438686154b62c2c5f661f8dda60449088f9f980196f7908fc39fdd1803e3e01541970287cf5deae336798337e9319a7055af89dafa7193",
              "packageName": "string-width",
              "version": "5.1.2",
            },
            "name": "npm:string-width@5.1.2",
            "type": "npm",
          },
          "npm:strip-ansi-cjs": {
            "data": {
              "hash": "f3cd25890aef3ba6e1a74e20896c21a46f482e93df4a06567cebf2b57edabb15133f1f94e57434e0a958d61186087b1008e89c94875d019910a213181a14fc8c",
              "packageName": "strip-ansi-cjs",
              "version": "npm:strip-ansi@^6.0.1",
            },
            "name": "npm:strip-ansi-cjs",
            "type": "npm",
          },
          "npm:strip-ansi@6.0.1": {
            "data": {
              "hash": "f3cd25890aef3ba6e1a74e20896c21a46f482e93df4a06567cebf2b57edabb15133f1f94e57434e0a958d61186087b1008e89c94875d019910a213181a14fc8c",
              "packageName": "strip-ansi",
              "version": "6.0.1",
            },
            "name": "npm:strip-ansi@6.0.1",
            "type": "npm",
          },
          "npm:strip-ansi@7.1.0": {
            "data": {
              "hash": "859c73fcf27869c22a4e4d8c6acfe690064659e84bef9458aa6d13719d09ca88dcfd40cbf31fd0be63518ea1a643fe070b4827d353e09533a5b0b9fd4553d64d",
              "packageName": "strip-ansi",
              "version": "7.1.0",
            },
            "name": "npm:strip-ansi@7.1.0",
            "type": "npm",
          },
          "npm:wrap-ansi-cjs": {
            "data": {
              "hash": "a790b846fd4505de962ba728a21aaeda189b8ee1c7568ca5e817d85930e06ef8d1689d49dbf0e881e8ef84436af3a88bc49115c2e2788d841ff1b8b5b51a608b",
              "packageName": "wrap-ansi-cjs",
              "version": "npm:wrap-ansi@^7.0.0",
            },
            "name": "npm:wrap-ansi-cjs",
            "type": "npm",
          },
          "npm:wrap-ansi@7.0.0": {
            "data": {
              "hash": "a790b846fd4505de962ba728a21aaeda189b8ee1c7568ca5e817d85930e06ef8d1689d49dbf0e881e8ef84436af3a88bc49115c2e2788d841ff1b8b5b51a608b",
              "packageName": "wrap-ansi",
              "version": "7.0.0",
            },
            "name": "npm:wrap-ansi@7.0.0",
            "type": "npm",
          },
          "npm:wrap-ansi@8.1.0": {
            "data": {
              "hash": "371733296dc2d616900ce15a0049dca0ef67597d6394c57347ba334393599e800bab03c41d4d45221b6bc967b8c453ec3ae4749eff3894202d16800fdfe0e238",
              "packageName": "wrap-ansi",
              "version": "8.1.0",
            },
            "name": "npm:wrap-ansi@8.1.0",
            "type": "npm",
          },
        }
      `);

      const prunedGraph = pruneProjectGraph(graph, packageJson);
      const result = stringifyYarnLockfile(prunedGraph, lockFile, packageJson);
      expect(result).toEqual(lockFile);
    });
  });

  describe('invalid resolved', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/@octokit/request-error/package.json':
          '{"version": "3.0.3"}',
        'node_modules/@octokit/types/package.json': '{"version": "9.2.0"}',
        'node_modules/@octokit/webhooks-types/package.json':
          '{"version": "5.8.0"}',
        'node_modules/@octokit/webhooks/package.json': '{"version": "9.26.0"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should parse yarn.lock with invalid resolved field', () => {
      const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1

"@octokit/request-error@^2.0.2", "@octokit/request-error@^2.0.5", "@octokit/request-error@^2.1.0", "@octokit/request-error@^3", "@octokit/request-error@^3.0.0", "@octokit/request-error@^3.0.3":
  version "3.0.3"
  resolved "https://registry.yarnpkg.com/@octokit/request-error/-/request-error-3.0.3.tgz#ef3dd08b8e964e53e55d471acfe00baa892b9c69"
  integrity sha512-crqw3V5Iy2uOU5Np+8M/YexTlT8zxCfI+qu+LxUB7SZpje4Qmx3mub5DfEKSO8Ylyk0aogi6TYdf6kxzh2BguQ==
  dependencies:
    "@octokit/types" "^9.0.0"
    deprecation "^2.0.0"
    once "^1.4.0"

"@octokit/types@^6.0.1", "@octokit/types@^6.0.3", "@octokit/types@^6.39.0", "@octokit/types@^6.40.0", "@octokit/types@^8.0.0", "@octokit/types@^9", "@octokit/types@^9.0.0":
  version "9.2.0"
  resolved "https://registry.yarnpkg.com/@octokit/types/-/types-9.2.0.tgz#0358e3de070b1d43c5a8af63b9951c88a09fc9ed"
  integrity sha512-xySzJG4noWrIBFyMu4lg4tu9vAgNg9S0aoLRONhAEz6ueyi1evBzb40HitIosaYS4XOexphG305IVcLrIX/30g==
  dependencies:
    "@octokit/openapi-types" "^17.1.0"

"@octokit/webhooks-types@5.8.0":
  version "5.8.0"
  resolved "https://registry.yarnpkg.com/@octokit/webhooks-types/-/webhooks-types-5.8.0.tgz#b76d1a3e3ad82cec5680d3c6c3443a620047a6ef"
  integrity sha512-8adktjIb76A7viIdayQSFuBEwOzwhDC+9yxZpKNHjfzrlostHCw0/N7JWpWMObfElwvJMk2fY2l1noENCk9wmw==

"@octokit/webhooks@^9.8.4":
  version "9.26.0"
  resolved "https://registry.yarnpkg.com/@octokit/webhooks/-/webhooks-9.26.0.tgz#cf453bb313da3b66f1a90c84464d978e1c625cce"
  integrity sha512-foZlsgrTDwAmD5j2Czn6ji10lbWjGDVsUxTIydjG9KTkAWKJrFapXJgO5SbGxRwfPd3OJdhK3nA2YPqVhxLXqA==
  dependencies:
    "@octokit/request-error" "^2.0.2"
    "@octokit/webhooks-methods" "^2.0.0"
    "@octokit/webhooks-types" "5.8.0"
    aggregate-error "^3.1.0"
      `;

      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          '@octokit/request-error': '^3',
          '@octokit/types': '^9',
          '@octokit/webhooks-types': '5.8.0',
          '@octokit/webhooks': '^9.8.4',
        },
      };

      const hash = uniq('mock-hash');
      const { nodes: externalNodes } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );

      expect(externalNodes).toMatchInlineSnapshot(`
        {
          "npm:@octokit/request-error": {
            "data": {
              "hash": "sha512-crqw3V5Iy2uOU5Np+8M/YexTlT8zxCfI+qu+LxUB7SZpje4Qmx3mub5DfEKSO8Ylyk0aogi6TYdf6kxzh2BguQ==",
              "packageName": "@octokit/request-error",
              "version": "3.0.3",
            },
            "name": "npm:@octokit/request-error",
            "type": "npm",
          },
          "npm:@octokit/types": {
            "data": {
              "hash": "sha512-xySzJG4noWrIBFyMu4lg4tu9vAgNg9S0aoLRONhAEz6ueyi1evBzb40HitIosaYS4XOexphG305IVcLrIX/30g==",
              "packageName": "@octokit/types",
              "version": "9.2.0",
            },
            "name": "npm:@octokit/types",
            "type": "npm",
          },
          "npm:@octokit/webhooks": {
            "data": {
              "hash": "sha512-foZlsgrTDwAmD5j2Czn6ji10lbWjGDVsUxTIydjG9KTkAWKJrFapXJgO5SbGxRwfPd3OJdhK3nA2YPqVhxLXqA==",
              "packageName": "@octokit/webhooks",
              "version": "9.26.0",
            },
            "name": "npm:@octokit/webhooks",
            "type": "npm",
          },
          "npm:@octokit/webhooks-types": {
            "data": {
              "hash": "sha512-8adktjIb76A7viIdayQSFuBEwOzwhDC+9yxZpKNHjfzrlostHCw0/N7JWpWMObfElwvJMk2fY2l1noENCk9wmw==",
              "packageName": "@octokit/webhooks-types",
              "version": "5.8.0",
            },
            "name": "npm:@octokit/webhooks-types",
            "type": "npm",
          },
        }
      `);
    });
  });

  describe('patches', () => {
    beforeEach(() => {
      const fileSys = {
        'node_modules/resolve/package.json': '{"version": "1.22.3"}',
      };
      vol.fromJSON(fileSys, '/root');
    });

    it('should keep the builtin patch', () => {
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 6
  cacheKey: 8

"resolve@npm:^1.12.0, resolve@npm:^1.14.2, resolve@npm:^1.20.0, resolve@npm:^1.22.1":
  version: 1.22.3
  resolution: "resolve@npm:1.22.3"
  dependencies:
    is-core-module: ^2.12.0
    path-parse: ^1.0.7
    supports-preserve-symlinks-flag: ^1.0.0
  bin:
    resolve: bin/resolve
  checksum: fb834b81348428cb545ff1b828a72ea28feb5a97c026a1cf40aa1008352c72811ff4d4e71f2035273dc536dcfcae20c13604ba6283c612d70fa0b6e44519c374
  languageName: node
  linkType: hard

"resolve@patch:resolve@^1.12.0#~builtin<compat/resolve>, resolve@patch:resolve@^1.14.2#~builtin<compat/resolve>, resolve@patch:resolve@^1.20.0#~builtin<compat/resolve>, resolve@patch:resolve@^1.22.1#~builtin<compat/resolve>":
  version: 1.22.3
  resolution: "resolve@patch:resolve@npm%3A1.22.3#~builtin<compat/resolve>::version=1.22.3&hash=c3c19d"
  dependencies:
    is-core-module: ^2.12.0
    path-parse: ^1.0.7
    supports-preserve-symlinks-flag: ^1.0.0
  bin:
    resolve: bin/resolve
  checksum: ad59734723b596d0891321c951592ed9015a77ce84907f89c9d9307dd0c06e11a67906a3e628c4cae143d3e44898603478af0ddeb2bba3f229a9373efe342665
  languageName: node
  linkType: hard
        `;

      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          resolve: '^1.12.0',
        },
        packageManager: 'yarn@3.0.0',
      };

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      const prunedGraph = pruneProjectGraph(graph, packageJson);
      const result = stringifyYarnLockfile(prunedGraph, lockFile, packageJson);
      expect(result).toMatchInlineSnapshot(`
        "# This file is generated by running "yarn install" inside your project.
        # Manual changes might be lost - proceed with caution!

        __metadata:
          version: 6
          cacheKey: 8

        "@my-ns/example@workspace:.":
          version: 0.0.0-use.local
          resolution: "@my-ns/example@workspace:."
          dependencies:
            resolve: ^1.12.0
          languageName: unknown
          linkType: soft

        "resolve@npm:^1.12.0":
          version: 1.22.3
          resolution: "resolve@npm:1.22.3"
          dependencies:
            is-core-module: ^2.12.0
            path-parse: ^1.0.7
            supports-preserve-symlinks-flag: ^1.0.0
          bin:
            resolve: bin/resolve
          checksum: fb834b81348428cb545ff1b828a72ea28feb5a97c026a1cf40aa1008352c72811ff4d4e71f2035273dc536dcfcae20c13604ba6283c612d70fa0b6e44519c374
          languageName: node
          linkType: hard

        "resolve@patch:resolve@^1.12.0#~builtin<compat/resolve>":
          version: 1.22.3
          resolution: "resolve@patch:resolve@npm%3A1.22.3#~builtin<compat/resolve>::version=1.22.3&hash=c3c19d"
          dependencies:
            is-core-module: ^2.12.0
            path-parse: ^1.0.7
            supports-preserve-symlinks-flag: ^1.0.0
          bin:
            resolve: bin/resolve
          checksum: ad59734723b596d0891321c951592ed9015a77ce84907f89c9d9307dd0c06e11a67906a3e628c4cae143d3e44898603478af0ddeb2bba3f229a9373efe342665
          languageName: node
          linkType: hard
        "
      `);
    });

    it('should keep the builtin patch for yarn 4 patch syntax', () => {
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 6
  cacheKey: 8

"resolve@npm:1.22.8, resolve@npm:^1.1.7, resolve@npm:^1.10.0, resolve@npm:^1.12.0, resolve@npm:^1.14.2, resolve@npm:^1.19.0, resolve@npm:^1.20.0, resolve@npm:^1.22.1, resolve@npm:^1.22.4, resolve@npm:^1.22.8, resolve@npm:^1.9.0":
  version: 1.22.8
  resolution: "resolve@npm:1.22.8"
  dependencies:
    is-core-module: "npm:^2.13.0"
    path-parse: "npm:^1.0.7"
    supports-preserve-symlinks-flag: "npm:^1.0.0"
  bin:
    resolve: bin/resolve
  checksum: 10/c473506ee01eb45cbcfefb68652ae5759e092e6b0fb64547feadf9736a6394f258fbc6f88e00c5ca36d5477fbb65388b272432a3600fa223062e54333c156753
  languageName: node
  linkType: hard

"resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.1.7#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.10.0#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.12.0#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.14.2#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.19.0#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.20.0#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.22.1#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.22.4#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.22.8#optional!builtin<compat/resolve>, resolve@patch:resolve@npm%3A^1.9.0#optional!builtin<compat/resolve>":
  version: 1.22.8
  resolution: "resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>::version=1.22.8&hash=c3c19d"
  dependencies:
    is-core-module: "npm:^2.13.0"
    path-parse: "npm:^1.0.7"
    supports-preserve-symlinks-flag: "npm:^1.0.0"
  bin:
    resolve: bin/resolve
  checksum: 10/f345cd37f56a2c0275e3fe062517c650bb673815d885e7507566df589375d165bbbf4bdb6aa95600a9bc55f4744b81f452b5a63f95b9f10a72787dba3c90890a
  languageName: node
  linkType: hard
        `;

      const packageJson: PackageJson = {
        name: '@my-ns/example',
        version: '0.0.1',
        type: 'commonjs',
        dependencies: {
          resolve: '^1.12.0',
        },
        packageManager: 'yarn@4.0.0',
      };

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );

      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();

      const prunedGraph = pruneProjectGraph(graph, packageJson);
      const result = stringifyYarnLockfile(prunedGraph, lockFile, packageJson);
      expect(result).toMatchInlineSnapshot(`
        "# This file is generated by running "yarn install" inside your project.
        # Manual changes might be lost - proceed with caution!

        __metadata:
          version: 6
          cacheKey: 8

        "@my-ns/example@workspace:.":
          version: 0.0.0-use.local
          resolution: "@my-ns/example@workspace:."
          dependencies:
            resolve: "npm:^1.12.0"
          languageName: unknown
          linkType: soft

        "resolve@npm:^1.12.0":
          version: 1.22.8
          resolution: "resolve@npm:1.22.8"
          dependencies:
            is-core-module: "npm:^2.13.0"
            path-parse: "npm:^1.0.7"
            supports-preserve-symlinks-flag: "npm:^1.0.0"
          bin:
            resolve: bin/resolve
          checksum: 10/c473506ee01eb45cbcfefb68652ae5759e092e6b0fb64547feadf9736a6394f258fbc6f88e00c5ca36d5477fbb65388b272432a3600fa223062e54333c156753
          languageName: node
          linkType: hard

        "resolve@patch:resolve@npm%3A^1.12.0#optional!builtin<compat/resolve>":
          version: 1.22.8
          resolution: "resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>::version=1.22.8&hash=c3c19d"
          dependencies:
            is-core-module: "npm:^2.13.0"
            path-parse: "npm:^1.0.7"
            supports-preserve-symlinks-flag: "npm:^1.0.0"
          bin:
            resolve: bin/resolve
          checksum: 10/f345cd37f56a2c0275e3fe062517c650bb673815d885e7507566df589375d165bbbf4bdb6aa95600a9bc55f4744b81f452b5a63f95b9f10a72787dba3c90890a
          languageName: node
          linkType: hard
        "
      `);
    });

    it('should change the external node hash when only the patch hash changes', () => {
      const packageJson: PackageJson = {
        name: 'workspace',
        version: '0.0.0',
        dependencies: {
          'dep-a':
            'patch:dep-a@npm%3A1.1.0#~/.yarn/patches/dep-a-npm-1.1.0.patch',
          'left-alone': '1.0.0',
        },
        packageManager: 'yarn@4.1.0',
      };
      const lockFile = (
        patchHash: string
      ) => `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 8
  cacheKey: 10

"dep-a@npm:1.1.0":
  version: 1.1.0
  resolution: "dep-a@npm:1.1.0"
  checksum: base-checksum
  languageName: node
  linkType: hard

"dep-a@patch:dep-a@npm%3A1.1.0#~/.yarn/patches/dep-a-npm-1.1.0.patch::locator=workspace%40workspace%3A.":
  version: 1.1.0
  resolution: "dep-a@patch:dep-a@npm%3A1.1.0#~/.yarn/patches/dep-a-npm-1.1.0.patch::version=1.1.0&hash=${patchHash}&locator=workspace%40workspace%3A."
  checksum: patch-checksum
  languageName: node
  linkType: hard

"left-alone@npm:1.0.0":
  version: 1.0.0
  resolution: "left-alone@npm:1.0.0"
  checksum: untouched-checksum
  languageName: node
  linkType: hard
`;
      const resolution = (patchHash: string) =>
        `dep-a@patch:dep-a@npm%3A1.1.0#~/.yarn/patches/dep-a-npm-1.1.0.patch::version=1.1.0&hash=${patchHash}&locator=workspace%40workspace%3A.`;

      const { nodes: first } = getYarnLockfileNodes(
        lockFile('5f8f4a'),
        'patch-hash-5f8f4a',
        packageJson
      );
      const { nodes: second } = getYarnLockfileNodes(
        lockFile('9efbe2'),
        'patch-hash-9efbe2',
        packageJson
      );

      expect(first['npm:dep-a'].data.hash).not.toBe(
        second['npm:dep-a'].data.hash
      );
      expect(first['npm:dep-a'].data.hash).toBe(
        `base-checksum|patch-checksum|${resolution('5f8f4a')}`
      );
      expect(second['npm:dep-a'].data.hash).toBe(
        `base-checksum|patch-checksum|${resolution('9efbe2')}`
      );
      expect(first['npm:left-alone'].data.hash).toBe(
        second['npm:left-alone'].data.hash
      );
    });
  });

  describe('resolutions and patches', () => {
    it('should parse yarn.lock with resolutions and patches', () => {
      const lockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/resolutions-and-patches/yarn.lock'
        )
      ).default;
      const packageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/resolutions-and-patches/package.json.fixture'
        )
      );
      const appLockFile = require(
        joinPathFragments(
          __dirname,
          '__fixtures__/resolutions-and-patches/app/yarn.lock'
        )
      ).default;
      const appPackageJson = loadJsonFixture(
        joinPathFragments(
          __dirname,
          '__fixtures__/resolutions-and-patches/app/package.json.fixture'
        )
      );

      const hash = uniq('mock-hash');
      const { nodes: externalNodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        packageJson
      );
      const pg = {
        nodes: {},
        dependencies: {},
        externalNodes,
      };
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes,
        fileMap: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        filesToProcess: {
          nonProjectFiles: [],
          projectFileMap: {},
        },
        nxJsonConfiguration: null,
        workspaceRoot: '/virtual',
      };
      const dependencies = getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      );
      const builder = new ProjectGraphBuilder(pg);
      for (const dep of dependencies) {
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : null
        );
      }
      const graph = builder.getUpdatedProjectGraph();
      const prunedGraph = pruneProjectGraph(graph, appPackageJson);
      // @types/react is only used as peer dependency with `*` or `16 | 17 | 18` as a range
      // so we should check if parsing version ranges works correctly
      expect(prunedGraph.externalNodes['npm:@types/react'])
        .toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "10/5f2f6091623f13375a5bbc7e5c222cd212b5d6366ead737b76c853f6f52b314db24af5ae3f688d2d49814c668c216858a75433f145311839d8989d46bb3cbecf",
            "packageName": "@types/react",
            "version": "18.2.60",
          },
          "name": "npm:@types/react",
          "type": "npm",
        }
      `);
      // react-dom has a patch, so this check helps us to see if patch has been properly parsed
      expect(prunedGraph.externalNodes['npm:react-dom']).toMatchInlineSnapshot(`
        {
          "data": {
            "hash": "10/ca5e7762ec8c17a472a3605b6f111895c9f87ac7d43a610ab7024f68cd833d08eda0625ce02ec7178cc1f3c957cf0b9273cdc17aa2cd02da87544331c43b1d21|10/80f9b089a8acbc68974e8fb3895b523c5e99515fb09dfd147f8ad8b521e5529c905d0d5ed0fb29628be3ce359c1062893b6ddea44b4d99e1291c8f594a4a7265|react-dom@patch:react-dom@npm%3A18.2.0#.yarn/patches/react-dom.patch::version=18.2.0&hash=b35f36&locator=pokerstars-web-client%40workspace%3A.",
            "packageName": "react-dom",
            "version": "18.2.0",
          },
          "name": "npm:react-dom",
          "type": "npm",
        }
      `);
      const result = stringifyYarnLockfile(
        prunedGraph,
        lockFile,
        appPackageJson
      );
      // resulting lockfile should contain flexible ranges and patches with modified paths applied
      expect(result).toEqual(appLockFile);
      expect(result).toContain('"@types/react@npm:18.2.60"');
      expect(result).toContain(
        '"react-dom@patch:react-dom@18.2.0#.yarn/patches/react-dom.patch::locator=demo-app%40workspace%3A."'
      );
    });
  });
  describe('names of packages with several versions', () => {
    // One workspace locks is-number@>=6.0.0 at 6.0.0, another locks 7.0.0.
    const classicLockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


is-number@7.0.0:
  version "7.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz#7535345b896734d5f80c4d06c50955527a14f12b"
  integrity sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==

is-number@>=6.0.0:
  version "6.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-6.0.0.tgz#e6d15ad31fc262887cccf217ae5f9316f81b1995"
  integrity sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==
`;
    const berryLockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft

"is-number@npm:7.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"is-number@npm:>=6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"other@workspace:packages/other":
  version: 0.0.0-use.local
  resolution: "other@workspace:packages/other"
  dependencies:
    is-number: "npm:7.0.0"
  languageName: unknown
  linkType: soft

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  languageName: unknown
  linkType: soft
`;
    // The same workspace after the root also declares is-number@>=6.0.0.
    const berryRootDeclaredLockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft

"is-number@npm:7.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"is-number@npm:>=6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"other@workspace:packages/other":
  version: 0.0.0-use.local
  resolution: "other@workspace:packages/other"
  dependencies:
    is-number: "npm:7.0.0"
  languageName: unknown
  linkType: soft

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft
`;

    function getIsNumberNodes(
      lockFile: string,
      packageJson: PackageJson,
      rootCopy?: string
    ) {
      vol.reset();
      if (rootCopy) {
        vol.fromJSON(
          {
            'node_modules/is-number/package.json': JSON.stringify({
              version: rootCopy,
            }),
          },
          '/root'
        );
      }
      const { nodes } = getYarnLockfileNodes(
        lockFile,
        uniq('mock-hash'),
        packageJson
      );
      return Object.fromEntries(
        Object.values(nodes)
          .filter((node) => node.data.packageName === 'is-number')
          .map((node) => [node.name, node.data.version])
      );
    }

    it.each([
      ['classic', classicLockFile],
      ['berry', berryLockFile],
    ])(
      'should give %s versions the root does not declare the same names whatever node_modules holds',
      (_, lockFile) => {
        const packageJson = { name: 'ws', version: '0.0.0' };
        const versioned = {
          'npm:is-number@6.0.0': '6.0.0',
          'npm:is-number@7.0.0': '7.0.0',
        };

        expect(getIsNumberNodes(lockFile, packageJson, '6.0.0')).toEqual(
          versioned
        );
        expect(getIsNumberNodes(lockFile, packageJson, '7.0.0')).toEqual(
          versioned
        );
      }
    );

    it.each([
      ['classic', classicLockFile],
      ['berry', berryRootDeclaredLockFile],
    ])(
      'should name the version the %s root locks whatever node_modules holds',
      (_, lockFile) => {
        const packageJson = {
          name: 'ws',
          version: '0.0.0',
          dependencies: { 'is-number': '>=6.0.0' },
        };
        const named = {
          'npm:is-number': '6.0.0',
          'npm:is-number@7.0.0': '7.0.0',
        };

        expect(getIsNumberNodes(lockFile, packageJson)).toEqual(named);
        expect(getIsNumberNodes(lockFile, packageJson, '7.0.0')).toEqual(named);
      }
    );

    describe('when a resolution targets the package', () => {
      // root, app and other request is-number@>=6.0.0. Resolutions give root
      // and app 6.0.0, while the lockfile entry of the range is 7.0.0.
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft

"is-number@npm:6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"is-number@npm:>=6.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"other@workspace:packages/other":
  version: 0.0.0-use.local
  resolution: "other@workspace:packages/other"
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft
`;
      const rootPackageJson = {
        name: 'ws',
        version: '0.0.0',
        dependencies: { 'is-number': '>=6.0.0' },
        resolutions: { 'ws/is-number': '6.0.0', 'app/is-number': '6.0.0' },
      };

      beforeEach(() => {
        vol.fromJSON(
          {
            'node_modules/is-number/package.json': JSON.stringify({
              version: '6.0.0',
            }),
            'package.json': JSON.stringify(rootPackageJson),
            'yarn.lock': lockFile,
          },
          '/root'
        );
      });

      it('should name the version the root installs', () => {
        const { nodes } = getYarnLockfileNodes(
          lockFile,
          uniq('mock-hash'),
          rootPackageJson
        );

        expect(nodes['npm:is-number'].data.version).toEqual('6.0.0');
      });

      it('should prune a project to the version it installs', () => {
        const { nodes } = getYarnLockfileNodes(
          lockFile,
          uniq('mock-hash'),
          rootPackageJson
        );

        const result = createLockFile(
          {
            name: 'app',
            version: '1.0.0',
            dependencies: { 'is-number': '>=6.0.0' },
          },
          { nodes: {}, externalNodes: nodes, dependencies: {} },
          'yarn'
        );

        expect(result).toContain('version: 6.0.0');
        expect(result).not.toContain('version: 7.0.0');
      });
    });

    describe('when a resolution targets a package the root does not declare', () => {
      // app and other request is-number@>=6.0.0. A resolution gives app 6.0.0,
      // while the lockfile entry of the range is 7.0.0.
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft

"is-number@npm:6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"is-number@npm:>=6.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"other@workspace:packages/other":
  version: 0.0.0-use.local
  resolution: "other@workspace:packages/other"
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  languageName: unknown
  linkType: soft
`;
      const rootPackageJson = {
        name: 'ws',
        version: '0.0.0',
        resolutions: { 'app/is-number': '6.0.0' },
      };

      it('should prune a project to the version it installs', () => {
        vol.fromJSON(
          {
            'node_modules/is-number/package.json': JSON.stringify({
              version: '6.0.0',
            }),
            'package.json': JSON.stringify(rootPackageJson),
            'yarn.lock': lockFile,
          },
          '/root'
        );
        const { nodes } = getYarnLockfileNodes(
          lockFile,
          uniq('mock-hash'),
          rootPackageJson
        );

        const result = createLockFile(
          {
            name: 'app',
            version: '1.0.0',
            dependencies: { 'is-number': '>=6.0.0' },
          },
          { nodes: {}, externalNodes: nodes, dependencies: {} },
          'yarn'
        );

        expect(result).toContain('version: 6.0.0');
        expect(result).not.toContain('version: 7.0.0');
      });
    });

    it('should not name a bun.lockb version from a range bun locked twice', () => {
      // Bun locked the root's >=6.0.0 at 6.0.0 and another workspace's at 7.0.0.
      const bunLockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1
# bun ./bun.lockb --hash: F450D5C681261C8C-a4de08d5124b6ae3-D9CFD057B9D3F286-f967dba62e34ca1a


"app@packages/app":
  version "workspace:packages/app"
  resolved "workspace:packages/app"
  dependencies:
    is-number ">=6.0.0"

is-number@6.0.0, is-number@>=6.0.0:
  version "6.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-6.0.0.tgz"
  integrity sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==

is-number@>=6.0.0:
  version "7.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz"
  integrity sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==

"third@packages/third":
  version "workspace:packages/third"
  resolved "workspace:packages/third"
  dependencies:
    is-number "6.0.0"
`;
      const packageJson = {
        name: 'ws',
        version: '0.0.0',
        dependencies: { 'is-number': '>=6.0.0' },
      };
      vol.fromJSON(
        {
          'node_modules/is-number/package.json': JSON.stringify({
            version: '6.0.0',
          }),
        },
        '/root'
      );

      const { nodes } = getLockFileNodesForName(
        'bun.lockb',
        bunLockFile,
        uniq('mock-hash'),
        packageJson
      );

      expect(nodes['npm:is-number'].data.version).toEqual('6.0.0');
    });

    it.each([
      ['classic', classicLockFile, 'version "6.0.0"', 'version "7.0.0"', {}],
      ['berry', berryLockFile, 'version: 6.0.0', 'version: 7.0.0', {}],
      [
        'berry (resolution for @scope/is-number)',
        berryLockFile,
        'version: 6.0.0',
        'version: 7.0.0',
        { '@scope/is-number': '1.0.0' },
      ],
    ])(
      'should prune a %s project to the version its own range locks',
      (_, lockFile, lockedVersion, otherVersion, resolutions) => {
        vol.fromJSON(
          {
            'package.json': JSON.stringify({ name: 'ws', resolutions }),
            'yarn.lock': lockFile,
          },
          '/root'
        );
        const { nodes } = getYarnLockfileNodes(lockFile, uniq('mock-hash'), {
          name: 'ws',
          version: '0.0.0',
        });
        const graph: ProjectGraph = {
          nodes: {},
          externalNodes: nodes,
          dependencies: {},
        };

        const result = createLockFile(
          {
            name: 'app',
            version: '1.0.0',
            dependencies: { 'is-number': '>=6.0.0' },
          },
          graph,
          'yarn'
        );

        expect(result).toContain(lockedVersion);
        expect(result).not.toContain(otherVersion);
      }
    );

    it('should return the root lockfile for a project that requests an npm: protocol range', () => {
      vol.fromJSON({ 'yarn.lock': berryLockFile }, '/root');
      vi.spyOn(output, 'error').mockImplementation(() => {});
      const { nodes } = getYarnLockfileNodes(berryLockFile, uniq('mock-hash'), {
        name: 'ws',
        version: '0.0.0',
      });

      expect(
        createLockFile(
          {
            name: 'app',
            version: '1.0.0',
            dependencies: { 'is-number': 'npm:>=6.0.0' },
          },
          { nodes: {}, externalNodes: nodes, dependencies: {} },
          'yarn'
        )
      ).toBe(berryLockFile);
    });
  });

  describe('pruning a range that several kept versions satisfy', () => {
    // Yarn 1.22.22 install of app with is-number@>=6.0.0, is-odd@3.0.1 (needs
    // ^6.0.0) and to-regex-range@5.0.1 (needs ^7.0.0), next to a workspace
    // that depends on ms@2.1.3. The range locks 7.0.0.
    const classicLockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


is-number@>=6.0.0, is-number@^7.0.0:
  version "7.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz#7535345b896734d5f80c4d06c50955527a14f12b"
  integrity sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==

is-number@^6.0.0:
  version "6.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-6.0.0.tgz#e6d15ad31fc262887cccf217ae5f9316f81b1995"
  integrity sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==

is-odd@3.0.1:
  version "3.0.1"
  resolved "https://registry.npmjs.org/is-odd/-/is-odd-3.0.1.tgz#65101baf3727d728b66fa62f50cda7f2d3989601"
  integrity sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==
  dependencies:
    is-number "^6.0.0"

ms@2.1.3:
  version "2.1.3"
  resolved "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz#574c8138ce1d2b5861f0b44579dbadd60c6615b2"
  integrity sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==

to-regex-range@5.0.1:
  version "5.0.1"
  resolved "https://registry.npmjs.org/to-regex-range/-/to-regex-range-5.0.1.tgz#1648c44aae7c8d988a326018ed72f5b4dd0392e4"
  integrity sha512-65P7iz6X5yEr1cwcgvQxbbIw7Uk3gOy5dIdtZ4rDveLqhrdJP+Li/Hx6tyK0NEb+2GCyneCMJiGqrADCSNk8sQ==
  dependencies:
    is-number "^7.0.0"
`;
    // Yarn 4.18.1 install of the same app, then
    // `yarn set resolution 'is-number@npm:>=6.0.0' npm:6.0.0`. The range locks 6.0.0.
    const berryLockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    is-number: "npm:>=6.0.0"
    is-odd: "npm:3.0.1"
    to-regex-range: "npm:5.0.1"
  languageName: unknown
  linkType: soft

"is-number@npm:>=6.0.0, is-number@npm:^6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"is-number@npm:^7.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"is-odd@npm:3.0.1":
  version: 3.0.1
  resolution: "is-odd@npm:3.0.1"
  dependencies:
    is-number: "npm:^6.0.0"
  checksum: 10c0/89ee2e353c5a3f3bd400c79db1c307a5b3506198ee8169d521e533a9b1d8a08fc95f21a919c084e98845b4286d7ffe309778da03744dfe66c3c1763ab1a030c6
  languageName: node
  linkType: hard

"to-regex-range@npm:5.0.1":
  version: 5.0.1
  resolution: "to-regex-range@npm:5.0.1"
  dependencies:
    is-number: "npm:^7.0.0"
  checksum: 10c0/487988b0a19c654ff3e1961b87f471702e708fa8a8dd02a298ef16da7206692e8552a0250e8b3e8759270f62e9d8314616f6da274734d3b558b1fc7b7724e892
  languageName: node
  linkType: hard

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  languageName: unknown
  linkType: soft
`;

    function getGraph(lockFile: string, rootPackageJson: PackageJson) {
      const hash = uniq('mock-hash');
      const { nodes, keyMap } = getYarnLockfileNodes(
        lockFile,
        hash,
        rootPackageJson
      );
      const builder = new ProjectGraphBuilder({
        nodes: {},
        dependencies: {},
        externalNodes: nodes,
      });
      const ctx: CreateDependenciesContext = {
        projects: {},
        externalNodes: nodes,
        fileMap: { nonProjectFiles: [], projectFileMap: {} },
        filesToProcess: { nonProjectFiles: [], projectFileMap: {} },
        nxJsonConfiguration: {},
        workspaceRoot: '/virtual',
      };
      for (const dep of getYarnLockfileDependencies(
        lockFile,
        hash,
        ctx,
        keyMap
      )) {
        builder.addDependency(dep.source, dep.target, dep.type);
      }
      return builder.getUpdatedProjectGraph();
    }

    // Maps each key of a pruned lockfile to the versions of its entries. Keeps
    // file order, because Yarn 4 uses the last entry when a key is on two.
    function getDescriptorVersions(lockFile: string) {
      const versions: Record<string, string[]> = {};
      for (const [keys, entry] of Object.entries(parseSyml(lockFile))) {
        if (keys === '__metadata') continue;
        for (const key of keys.split(', ')) {
          (versions[key] ??= []).push(entry.version);
        }
      }
      return versions;
    }

    // Yarn 1.22.22 installs the Classic output with --frozen-lockfile and Yarn
    // 4.18.1 installs the Berry output with --immutable. Both give the app the
    // is-number version its range locks.
    it.each([
      [
        'classic',
        'yarn@1.22.22',
        classicLockFile,
        {
          'is-number@>=6.0.0': ['7.0.0'],
          'is-number@^7.0.0': ['7.0.0'],
          'is-number@^6.0.0': ['6.0.0'],
          'is-odd@3.0.1': ['3.0.1'],
          'to-regex-range@5.0.1': ['5.0.1'],
        },
      ],
      [
        'berry',
        'yarn@4.18.1',
        berryLockFile,
        {
          'app@workspace:.': ['0.0.0-use.local'],
          'is-number@npm:>=6.0.0': ['6.0.0'],
          'is-number@npm:^6.0.0': ['6.0.0'],
          'is-number@npm:^7.0.0': ['7.0.0'],
          'is-odd@npm:3.0.1': ['3.0.1'],
          'to-regex-range@npm:5.0.1': ['5.0.1'],
        },
      ],
    ])(
      'should keep a %s range on the entry the root lockfile locks it to',
      (_, packageManager, lockFile, prunedVersions) => {
        vol.fromJSON(
          {
            'package.json': JSON.stringify({ name: 'ws' }),
            'yarn.lock': lockFile,
          },
          '/root'
        );

        const result = createLockFile(
          {
            name: 'app',
            version: '1.0.0',
            dependencies: {
              'is-number': '>=6.0.0',
              'is-odd': '3.0.1',
              'to-regex-range': '5.0.1',
            },
            packageManager,
          },
          getGraph(lockFile, { name: 'ws', version: '0.0.0' }),
          'yarn'
        );

        expect(getDescriptorVersions(result)).toEqual(prunedVersions);
      }
    );

    it('should not write an entry without keys', () => {
      // Yarn 4.18.1 install of app with @types/yargs@17.0.35 and
      // @types/yargs-parser@>=15.0.0 under the root resolution
      // "@types/yargs/@types/yargs-parser": "15.0.0", which was then removed
      // from the root package.json. The range locks 21.0.3, and the npm:*
      // dependency of @types/yargs links it to the 15.0.0 entry.
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"@types/yargs-parser@npm:15.0.0":
  version: 15.0.0
  resolution: "@types/yargs-parser@npm:15.0.0"
  checksum: 10c0/0dee6418ca20edd16686198485442780a2004aa53767fbf70f5b66a568a3c5e5f2fcdedcf5e0505c5065a2ab4dcf3353180a2db0ddc82470d0871f225e8da792
  languageName: node
  linkType: hard

"@types/yargs-parser@npm:>=15.0.0":
  version: 21.0.3
  resolution: "@types/yargs-parser@npm:21.0.3"
  checksum: 10c0/e71c3bd9d0b73ca82e10bee2064c384ab70f61034bbfb78e74f5206283fc16a6d85267b606b5c22cb2a3338373586786fed595b2009825d6a9115afba36560a0
  languageName: node
  linkType: hard

"@types/yargs@npm:17.0.35":
  version: 17.0.35
  resolution: "@types/yargs@npm:17.0.35"
  dependencies:
    "@types/yargs-parser": "npm:*"
  checksum: 10c0/609557826a6b85e73ccf587923f6429850d6dc70e420b455bab4601b670bfadf684b09ae288bccedab042c48ba65f1666133cf375814204b544009f57d6eef63
  languageName: node
  linkType: hard

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    "@types/yargs": "npm:17.0.35"
    "@types/yargs-parser": "npm:>=15.0.0"
  languageName: unknown
  linkType: soft

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  languageName: unknown
  linkType: soft
`;
      const rootPackageJson = { name: 'ws', version: '0.0.0' };
      vol.fromJSON(
        {
          'package.json': JSON.stringify(rootPackageJson),
          'yarn.lock': lockFile,
          'node_modules/@types/yargs-parser/package.json': JSON.stringify({
            version: '21.0.3',
          }),
        },
        '/root'
      );

      const result = createLockFile(
        {
          name: 'app',
          version: '1.0.0',
          dependencies: {
            '@types/yargs': '17.0.35',
            '@types/yargs-parser': '>=15.0.0',
          },
          packageManager: 'yarn@4.18.1',
        },
        getGraph(lockFile, rootPackageJson),
        'yarn'
      );

      // A plain Yarn 4.18.1 install gives the app 21.0.3.
      expect(getDescriptorVersions(result)).toEqual({
        '@types/yargs-parser@npm:>=15.0.0': ['21.0.3'],
        '@types/yargs@npm:17.0.35': ['17.0.35'],
        'app@workspace:.': ['0.0.0-use.local'],
      });
    });

    it('should keep an exact pin on the entry pruning kept for it', () => {
      // Yarn 4.18.1 install of a root with is-number@^7.0.0, next to a workspace
      // with is-number@7.0.0, then
      // `yarn set resolution is-number@npm:7.0.0 npm:6.0.0`. The app imports
      // is-number without declaring it and gets the hoisted 7.0.0, so
      // createPackageJson pins 7.0.0. It also depends on is-odd@3.0.1 (needs
      // ^6.0.0) and to-regex-range@5.0.1 (needs ^7.0.0).
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    is-odd: "npm:3.0.1"
    to-regex-range: "npm:5.0.1"
  languageName: unknown
  linkType: soft

"is-number@npm:7.0.0, is-number@npm:^6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"is-number@npm:^7.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"is-odd@npm:3.0.1":
  version: 3.0.1
  resolution: "is-odd@npm:3.0.1"
  dependencies:
    is-number: "npm:^6.0.0"
  checksum: 10c0/89ee2e353c5a3f3bd400c79db1c307a5b3506198ee8169d521e533a9b1d8a08fc95f21a919c084e98845b4286d7ffe309778da03744dfe66c3c1763ab1a030c6
  languageName: node
  linkType: hard

"other@workspace:packages/other":
  version: 0.0.0-use.local
  resolution: "other@workspace:packages/other"
  dependencies:
    is-number: "npm:7.0.0"
  languageName: unknown
  linkType: soft

"to-regex-range@npm:5.0.1":
  version: 5.0.1
  resolution: "to-regex-range@npm:5.0.1"
  dependencies:
    is-number: "npm:^7.0.0"
  checksum: 10c0/487988b0a19c654ff3e1961b87f471702e708fa8a8dd02a298ef16da7206692e8552a0250e8b3e8759270f62e9d8314616f6da274734d3b558b1fc7b7724e892
  languageName: node
  linkType: hard

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  dependencies:
    is-number: "npm:^7.0.0"
  languageName: unknown
  linkType: soft
`;
      const rootPackageJson = {
        name: 'ws',
        version: '0.0.0',
        dependencies: { 'is-number': '^7.0.0' },
      };
      vol.fromJSON(
        {
          'package.json': JSON.stringify(rootPackageJson),
          'yarn.lock': lockFile,
          'node_modules/is-number/package.json': JSON.stringify({
            version: '7.0.0',
          }),
        },
        '/root'
      );

      const result = createLockFile(
        {
          name: 'app',
          version: '1.0.0',
          dependencies: {
            'is-number': '7.0.0',
            'is-odd': '3.0.1',
            'to-regex-range': '5.0.1',
          },
          packageManager: 'yarn@4.18.1',
        },
        getGraph(lockFile, rootPackageJson),
        'yarn'
      );

      // A plain Yarn 4.18.1 install gives the app 7.0.0. --immutable rejects
      // the duplicate descriptor.
      expect(getDescriptorVersions(result)).toEqual({
        'app@workspace:.': ['0.0.0-use.local'],
        'is-number@npm:7.0.0': ['6.0.0', '7.0.0'],
        'is-number@npm:^6.0.0': ['6.0.0'],
        'is-number@npm:^7.0.0': ['7.0.0'],
        'is-odd@npm:3.0.1': ['3.0.1'],
        'to-regex-range@npm:5.0.1': ['5.0.1'],
      });
    });

    it('should not pin a classic range to a locked entry outside it', () => {
      // Yarn 1.22.22 install of app with is-number@>=6.0.0 <7.0.0 and
      // is-odd@3.0.1 (needs ^6.0.0) under the root resolution
      // "**/app/is-number": "7.0.0", which was then removed from the root
      // package.json. Yarn 1 ignores the stale 7.0.0 entry for the range.
      const lockFile = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


is-number@7.0.0, "is-number@>=6.0.0 <7.0.0":
  version "7.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz#7535345b896734d5f80c4d06c50955527a14f12b"
  integrity sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==

is-number@^6.0.0:
  version "6.0.0"
  resolved "https://registry.npmjs.org/is-number/-/is-number-6.0.0.tgz#e6d15ad31fc262887cccf217ae5f9316f81b1995"
  integrity sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==

is-odd@3.0.1:
  version "3.0.1"
  resolved "https://registry.npmjs.org/is-odd/-/is-odd-3.0.1.tgz#65101baf3727d728b66fa62f50cda7f2d3989601"
  integrity sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==
  dependencies:
    is-number "^6.0.0"
`;
      const rootPackageJson = { name: 'ws', version: '0.0.0' };
      vol.fromJSON(
        {
          'package.json': JSON.stringify(rootPackageJson),
          'yarn.lock': lockFile,
          'node_modules/is-number/package.json': JSON.stringify({
            version: '7.0.0',
          }),
        },
        '/root'
      );

      const result = createLockFile(
        {
          name: 'app',
          version: '1.0.0',
          dependencies: { 'is-number': '>=6.0.0 <7.0.0', 'is-odd': '3.0.1' },
        },
        getGraph(lockFile, rootPackageJson),
        'yarn'
      );

      // Yarn 1.22.22 installs it with --frozen-lockfile and gives the app 6.0.0.
      expect(getDescriptorVersions(result)).toEqual({
        'is-number@>=6.0.0 <7.0.0': ['6.0.0'],
        'is-number@^6.0.0': ['6.0.0'],
        'is-odd@3.0.1': ['3.0.1'],
      });
    });

    it('should keep a berry range on a locked entry outside it', () => {
      // Yarn 4.18.1 install of app with is-number@~6.0.0 and is-odd@3.0.1
      // (needs ^6.0.0), then
      // `yarn set resolution 'is-number@npm:~6.0.0' npm:7.0.0`. Yarn 4 keeps
      // that entry, so the app gets 7.0.0.
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:packages/app":
  version: 0.0.0-use.local
  resolution: "app@workspace:packages/app"
  dependencies:
    is-number: "npm:~6.0.0"
    is-odd: "npm:3.0.1"
  languageName: unknown
  linkType: soft

"is-number@npm:^6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"is-number@npm:~6.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"is-odd@npm:3.0.1":
  version: 3.0.1
  resolution: "is-odd@npm:3.0.1"
  dependencies:
    is-number: "npm:^6.0.0"
  checksum: 10c0/89ee2e353c5a3f3bd400c79db1c307a5b3506198ee8169d521e533a9b1d8a08fc95f21a919c084e98845b4286d7ffe309778da03744dfe66c3c1763ab1a030c6
  languageName: node
  linkType: hard

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  languageName: unknown
  linkType: soft
`;
      const rootPackageJson = { name: 'ws', version: '0.0.0' };
      vol.fromJSON(
        {
          'package.json': JSON.stringify(rootPackageJson),
          'yarn.lock': lockFile,
          'node_modules/is-number/package.json': JSON.stringify({
            version: '7.0.0',
          }),
        },
        '/root'
      );

      const result = createLockFile(
        {
          name: 'app',
          version: '1.0.0',
          dependencies: { 'is-number': '~6.0.0', 'is-odd': '3.0.1' },
          packageManager: 'yarn@4.18.1',
        },
        getGraph(lockFile, rootPackageJson),
        'yarn'
      );

      // Yarn 4.18.1 installs it with --immutable and gives the app 7.0.0.
      expect(getDescriptorVersions(result)).toEqual({
        'app@workspace:.': ['0.0.0-use.local'],
        'is-number@npm:^6.0.0': ['6.0.0'],
        'is-number@npm:~6.0.0': ['7.0.0'],
        'is-odd@npm:3.0.1': ['3.0.1'],
      });
    });

    it('should keep the version the workspace installs for a range a root resolution targets', () => {
      // Yarn 4.18.1 install of app (at app/) with is-number@>=6.0.0, is-odd@3.0.1
      // (needs ^6.0.0) and to-regex-range@5.0.1 (needs ^7.0.0), next to a root
      // that depends on is-number@>=6.0.0, then
      // `yarn set resolution 'is-number@npm:>=6.0.0' npm:6.0.0`. The root
      // resolution "app@workspace:app/is-number": "^7.0.0" gives the app 7.0.0,
      // and the range locks 6.0.0.
      const lockFile = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"app@workspace:app":
  version: 0.0.0-use.local
  resolution: "app@workspace:app"
  dependencies:
    is-number: "npm:>=6.0.0"
    is-odd: "npm:3.0.1"
    to-regex-range: "npm:5.0.1"
  languageName: unknown
  linkType: soft

"is-number@npm:>=6.0.0, is-number@npm:^6.0.0":
  version: 6.0.0
  resolution: "is-number@npm:6.0.0"
  checksum: 10c0/5da4c68401529675c575878d2760d66f18eaef4b014858577f6003daf66488d7fe4eae684b1e8574e3fa1bb447c6c6c56b8491d2b4b3239da2d32e5f6f218008
  languageName: node
  linkType: hard

"is-number@npm:^7.0.0":
  version: 7.0.0
  resolution: "is-number@npm:7.0.0"
  checksum: 10c0/b4686d0d3053146095ccd45346461bc8e53b80aeb7671cc52a4de02dbbf7dc0d1d2a986e2fe4ae206984b4d34ef37e8b795ebc4f4295c978373e6575e295d811
  languageName: node
  linkType: hard

"is-odd@npm:3.0.1":
  version: 3.0.1
  resolution: "is-odd@npm:3.0.1"
  dependencies:
    is-number: "npm:^6.0.0"
  checksum: 10c0/89ee2e353c5a3f3bd400c79db1c307a5b3506198ee8169d521e533a9b1d8a08fc95f21a919c084e98845b4286d7ffe309778da03744dfe66c3c1763ab1a030c6
  languageName: node
  linkType: hard

"to-regex-range@npm:5.0.1":
  version: 5.0.1
  resolution: "to-regex-range@npm:5.0.1"
  dependencies:
    is-number: "npm:^7.0.0"
  checksum: 10c0/487988b0a19c654ff3e1961b87f471702e708fa8a8dd02a298ef16da7206692e8552a0250e8b3e8759270f62e9d8314616f6da274734d3b558b1fc7b7724e892
  languageName: node
  linkType: hard

"ws@workspace:.":
  version: 0.0.0-use.local
  resolution: "ws@workspace:."
  dependencies:
    is-number: "npm:>=6.0.0"
  languageName: unknown
  linkType: soft
`;
      const rootPackageJson = {
        name: 'ws',
        version: '0.0.0',
        packageManager: 'yarn@4.18.1',
        dependencies: { 'is-number': '>=6.0.0' },
        resolutions: { 'app@workspace:app/is-number': '^7.0.0' },
      };
      vol.fromJSON(
        {
          'package.json': JSON.stringify(rootPackageJson),
          'yarn.lock': lockFile,
          'node_modules/is-number/package.json': JSON.stringify({
            version: '6.0.0',
          }),
        },
        '/root'
      );

      // The manifest leaves out the root resolutions, as skipOverrides does.
      const result = createLockFile(
        {
          name: 'app',
          version: '1.0.0',
          dependencies: {
            'is-number': '>=6.0.0',
            'is-odd': '3.0.1',
            'to-regex-range': '5.0.1',
          },
          packageManager: 'yarn@4.18.1',
        },
        getGraph(lockFile, rootPackageJson),
        'yarn'
      );

      // A plain Yarn 4.18.1 install gives the app 7.0.0. --immutable rejects
      // the duplicate descriptor.
      expect(getDescriptorVersions(result)).toEqual({
        'app@workspace:.': ['0.0.0-use.local'],
        'is-number@npm:>=6.0.0': ['6.0.0', '7.0.0'],
        'is-number@npm:^6.0.0': ['6.0.0'],
        'is-number@npm:^7.0.0': ['7.0.0'],
        'is-odd@npm:3.0.1': ['3.0.1'],
        'to-regex-range@npm:5.0.1': ['5.0.1'],
      });
    });
  });
});

// The parser reuses its last parse when the hash matches, so a hash must not repeat
let uniqCount = 0;
function uniq(str: string) {
  return `${str}-${++uniqCount}`;
}
