import { readFileSync } from 'fs';
import { join } from 'path';
import * as dotenv from 'dotenv';
import { expand } from 'dotenv-expand';
import { normalizeExecutorSchema } from '../command-line/run/executor-utils';
import {
  checkParallelOnlyOptions,
  normalizeArgs,
  normalizeOptions,
} from '../executors/run-commands/run-commands.impl';
import {
  calculateCwd,
  processEnv,
} from '../executors/run-commands/running-tasks';
import { logger } from '../utils/logger';
import { combineOptionsForExecutor } from '../utils/params';

vi.mock('picocolors', async (importOriginal) => {
  const pc = await importOriginal<typeof import('picocolors')>();
  const plain = pc.createColors(false);
  return { ...plain, default: plain };
});

const nativeTasks = join(__dirname, '../native/tasks');

// Rust's tests replay these corpora against its ports. When a JS change fails
// one here, regenerate it with its gen-corpus.js and bring the port in step.
const corpus = (dir: string, file = 'corpus.json') =>
  JSON.parse(readFileSync(join(nativeTasks, dir, 'fixtures', file), 'utf8'));
const generator = (dir: string, file = 'gen-corpus.js') =>
  require(join(nativeTasks, dir, 'fixtures', file));
const schema = normalizeExecutorSchema(
  require('../executors/run-commands/schema.json')
);

describe('the corpora Rust replays', () => {
  it('hold what combineOptionsForExecutor returns', () => {
    const { generate } = generator('executor_options');
    expect(generate({ combineOptionsForExecutor, schema })).toEqual(
      corpus('executor_options')
    );
  });

  it('hold what combineOptionsForExecutor returns for any schema', () => {
    const { generate } = generator('executor_options', 'gen-schemas-corpus.js');
    const { schemas, cases } = corpus(
      'executor_options',
      'schemas-corpus.json'
    );
    expect(generate({ combineOptionsForExecutor, logger }, schemas)).toEqual(
      cases
    );
  });

  // The corpus holds posix paths and PATH, which Node reads differently on Windows
  it.skipIf(process.platform === 'win32')(
    'hold what run-commands plans',
    () => {
      const { generate } = generator('orchestrator/command_planning');
      expect(
        generate({
          combineOptionsForExecutor,
          schema,
          runCommands: {
            normalizeOptions,
            checkParallelOnlyOptions,
            calculateCwd,
            processEnv,
          },
        })
      ).toEqual(corpus('orchestrator/command_planning'));
    }
  );

  it('hold what normalizeArgs parses from unparsed args and args strings', () => {
    const { generate } = generator(
      'orchestrator/command_planning',
      'gen-yargs-corpus.js'
    );
    // As the file holds it, where -0 is 0
    expect(JSON.parse(JSON.stringify(generate({ normalizeArgs })))).toEqual(
      corpus('orchestrator/command_planning', 'yargs-corpus.json')
    );
  });

  it('hold what dotenv and dotenv-expand return', () => {
    const crate = '../crates/dotenv';
    const { generate } = generator(crate);
    expect(generate({ dotenv, expand })).toEqual(corpus(crate));
  });
});
