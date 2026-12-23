import { removeLegacyWorkers } from './remove-legacy-workers';

describe('removeLegacyWorkers', () => {
  const header = `# yaml-language-server: $schema=https://cloud.nx.app/nx-cloud/static/schemas/workflow.schema.json
name: CI

on:
  main-pushes:
    event: PUSH
    branches: [main]

`;
  const job = `jobs:
  main:
    runs-on: linux-medium-js
`;

  it.each(['build', 'e2e-ci'])(
    'removes the old %s worker setup and keeps the command',
    (target) => {
      const steps = `    steps:
      - run: npx nx affected -t lint test ${target}
`;
      const legacy = `${header}worker-templates:
  default:
    workers: 3 linux-medium-js
    stop-after:
      - ${target}

${job}    workers: default
${steps}`;
      expect(removeLegacyWorkers(legacy)).toBe(header + job + steps);
    }
  );

  it('leaves shared worker templates alone', () => {
    const shared = `worker-templates:
  default:
    workers: 3 linux-medium-js
jobs:
  main:
    workers: default
  release:
    workers: default
`;
    expect(removeLegacyWorkers(shared)).toBe(shared);
  });
});
