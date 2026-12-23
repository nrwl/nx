import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeDbConnections,
  getDbConnection,
  RunningTasksService,
} from '../native-bindings';

// Runs in its own process, as what fails here is that process's exit
const attachAndKill = async (nativePath: string, dir: string) => {
  const native = require(nativePath);
  const target = { executor: 'nx:run-commands', options: '{}' };
  const task = {
    id: 'app:serve',
    target: { project: 'app', target: 'serve' },
    overrides: {},
    outputs: [],
    projectRoot: 'app',
    cache: false,
    parallelism: true,
    continuous: true,
  };
  const orchestrator = new native.TaskOrchestrator(
    native.taskGraphReference({
      roots: [task.id],
      tasks: { [task.id]: task },
      dependencies: { [task.id]: [] },
      continuousDependencies: { [task.id]: [] },
    }),
    native.transferProjectGraph({
      nodes: { app: { root: 'app', targets: { serve: target } } },
      dependencies: { app: [] },
      externalNodes: {},
    }),
    [{ hasBatchImplementation: false, preferBatch: false, overridesHash: '' }],
    {
      options: {},
      outputStyle: 'static',
      workspaceRoot: dir,
      workspaceDataDirectory: dir,
      localDbName: 'workspace',
      sharedWorkspaceDataDirectory: dir,
      cacheDirectory: dir,
      nxJson: {},
      lifeCycles: { command: '' },
      execPath: process.execPath,
      forkArgv: [],
      batchWorkerArgv: [],
      forkRelay: '',
      bail: false,
      colorSupported: false,
      initiatingTaskIds: [task.id],
      hashingDeferredTaskIds: [],
      hashes: ['hash'],
      producerStatics: {},
      executorSchemas: [],
    },
    null,
    null,
    null,
    null,
    null,
    async () => null
  );
  const running = await orchestrator.startContinuousTask(task.id, 0);
  // As `runContinuousTasks` does once every task it started is shared
  orchestrator.dispose();
  running.onExit((code: number) =>
    console.log(`shared ${running.shared}, exit ${code}`)
  );
  await running.kill();
};

describe('a RunningTask another process runs', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'nx-shared-task-')));
  });

  afterEach(() => {
    closeDbConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  it('should let its process exit once killed after dispose', () => {
    const owner = new RunningTasksService(getDbConnection(dir, 'workspace'));
    owner.addRunningTask('app:serve');

    const args = [
      join(__dirname, '../native-bindings/native-bindings.js'),
      dir,
    ].map((arg) => JSON.stringify(arg));
    const { status, signal, stdout, stderr } = spawnSync(
      process.execPath,
      ['-e', `(${attachAndKill})(${args})`],
      { encoding: 'utf8', timeout: 10_000 }
    );

    expect({ status, signal }, stderr).toEqual({ status: 0, signal: null });
    expect(stdout).toContain('shared true, exit 0');
    expect(owner.getRunningTasks(['app:serve'])).toEqual(['app:serve']);
  });
});
