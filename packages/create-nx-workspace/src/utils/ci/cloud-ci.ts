import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnAndWait } from '../child-process-utils';
import type { PackageManager } from '../package-manager';

const prefix: Record<PackageManager, string> = {
  npm: 'npx',
  pnpm: 'pnpm exec',
  yarn: 'yarn',
  bun: 'bunx',
};

export function writeCloudPipeline(
  directory: string,
  base: string,
  pm: PackageManager
) {
  const pipelines = join(directory, '.nx/pipelines');
  if (existsSync(pipelines) || existsSync(join(directory, '.nx/workflows')))
    return;
  mkdirSync(pipelines, { recursive: true });
  // Keep this starter in sync with the default JavaScript setup PR that Nx Cloud opens.
  const branch = JSON.stringify(base);
  writeFileSync(
    join(pipelines, 'ci.yaml'),
    `# yaml-language-server: $schema=https://cloud.nx.app/nx-cloud/static/schemas/workflow.schema.json
triggers:
  pull-requests:
    event: PR
    branches:
      - ${branch}
  pushes:
    event: PUSH
    branches:
      - ${branch}

workflows:
  main:
    # Add more setup here (like Rust or Java) so workers get it too.
    # Copied from the linux-large-js launch template.
    # https://nx.dev/docs/kb/launch-templates
    resource-class: docker_linux_amd64/large
    image: ubuntu24.04-node24.22-v3
    init-steps:
      - name: Checkout
        uses: nx-cloud/checkout@v6.2
      - name: Restore Browser Binary Cache
        uses: nx-cloud/cache@v6.2
        inputs:
          key: package-lock.json|yarn.lock|pnpm-lock.yaml|"browsers"
          paths: |
            '../.cache/Cypress'
          base-branch: ${branch}
      - name: Install Node
        uses: nx-cloud/install-node@v6.2
        inputs:
          cache: auto
          cache_base_branch: ${branch}
      - name: Install Node Modules
        uses: nx-cloud/install-node-modules@v6.2
      - name: Install Browsers (if needed)
        uses: nx-cloud/install-browsers@v6.2
    # Tasks run on this one machine. Uncomment workers to add 3 more machines like this one.
    # Workers start with every run, so large runs can finish sooner and runs usually use more credits.
    # Setup in the init-steps above runs on workers too.
    # https://nx.dev/docs/reference/nx-cloud/ci-config#jobsjobworkers
    # workers: 3
    steps:
      - name: Run affected tasks
        script: |
          ${prefix[pm]} nx affected -t lint test build
`,
    { flag: 'wx' }
  );
}

export async function onboardCloudCi(directory: string, pushed: boolean) {
  if (!pushed) {
    return '\nNx Cloud CI is pending. To continue, push the initial commit to GitHub.com, then run npx nx-cloud onboard in the new workspace. For remote caching with existing CI, run npx nx connect.\n';
  }
  try {
    await spawnAndWait('npx', ['nx-cloud', 'onboard'], directory);
  } catch {
    return '\nWorkspace created. To resume Nx Cloud CI setup, run npx nx-cloud onboard in the new workspace.\n';
  }
}
