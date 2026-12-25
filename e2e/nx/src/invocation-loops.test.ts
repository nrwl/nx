import {
  cleanupProject,
  getStrippedEnvironmentVariables,
  newProject,
  runCLI,
  uniq,
  updateFile,
} from '@nx/e2e-utils';

type Target = string | { command: string; cwd?: string };

function addProject(
  root: string,
  name: string,
  targets: Record<string, Target>
) {
  updateFile(
    `${root}/project.json`,
    JSON.stringify({
      name,
      targets: Object.fromEntries(
        Object.entries(targets).map(([target, options]) => [
          target,
          {
            executor: 'nx:run-commands',
            options:
              typeof options === 'string' ? { command: options } : options,
          },
        ])
      ),
    })
  );
}

describe('recursive task invocation detection', () => {
  beforeAll(() => newProject({ packages: [] }));
  afterAll(() => cleanupProject());

  it('should report a task whose command runs the task itself', () => {
    const app = uniq('app');
    addProject(app, app, { build: `npx nx run ${app}:build` });

    const output = runCLI(`run ${app}:build`, { silenceError: true });

    expect(output).toContain('Recursive task invocation detected');
    expect(output).toContain(`${app}:build -> ${app}:build`);
  });

  // https://github.com/nrwl/nx/issues/37302
  it('should run a task that a sibling task runs nested', () => {
    const slow = uniq('slow');
    const nested = uniq('nested');
    addProject(slow, slow, { work: 'node -e "setTimeout(() => {}, 2000)"' });
    addProject(nested, nested, { work: `npx nx run ${slow}:work` });

    const output = runCLI(`run-many -t work -p ${slow} ${nested} --parallel 2`);

    expect(output).not.toContain('Recursive task invocation detected');
  });

  it('should run a task once more with other overrides', () => {
    const app = uniq('app');
    updateFile(
      `${app}/nest.js`,
      `if (!process.argv.slice(2).some((arg) => arg.startsWith('--flag'))) {
  require('child_process').execSync('npx nx run ${app}:build --flag', {
    stdio: 'inherit',
  });
}
console.log('built ' + process.argv.slice(2).join(' '));
`
    );
    addProject(app, app, { build: `node ${app}/nest.js` });

    const output = runCLI(`run ${app}:build`);

    expect(output).not.toContain('Recursive task invocation detected');
    expect(output).toContain('built --flag');
  });

  it('should run a task of the same name in another workspace', () => {
    const app = uniq('app');
    const otherWorkspace = uniq('other-workspace');
    updateFile('.nxignore', `${otherWorkspace}\n`);
    updateFile(`${otherWorkspace}/nx.json`, '{}');
    addProject(`${otherWorkspace}/${app}`, app, {
      build: 'echo built in the other workspace',
    });
    addProject(app, app, {
      build: {
        command: `npx nx run ${app}:build --skip-nx-cache`,
        cwd: otherWorkspace,
      },
    });

    const output = runCLI(`run ${app}:build`, {
      env: { ...getStrippedEnvironmentVariables(), NX_DAEMON: 'false' },
    });

    expect(output).not.toContain('Recursive task invocation detected');
    expect(output).toContain('built in the other workspace');
  });
});
