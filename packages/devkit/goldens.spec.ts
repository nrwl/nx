import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as executors from './goldens/executors';
import * as generators from './goldens/generators';
import * as graphPlugins from './goldens/graph-plugins';
import * as projectGraph from './goldens/project-graph';
import * as utils from './goldens/utils';
import * as workspace from './goldens/workspace';
import * as root from './index';

const topics = {
  executors,
  generators,
  'graph-plugins': graphPlugins,
  'project-graph': projectGraph,
  utils,
  workspace,
};

describe('@nx/devkit topic entries', () => {
  it('covers every topic file', () => {
    const files = readdirSync(join(__dirname, 'goldens')).map((f) =>
      f.replace(/\.ts$/, '')
    );
    expect(Object.keys(topics).sort()).toEqual(files.sort());
  });

  it('export the same values as the root entry', () => {
    const topicExports = new Set(
      Object.values(topics).flatMap((topic) => Object.keys(topic))
    );
    expect([...topicExports].sort()).toEqual(Object.keys(root).sort());
  });
});
