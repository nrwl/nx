import type { Mock } from 'vitest';
import type {
  CreateNodesContext,
  CreateNodesResult,
} from '@nx/devkit/graph-plugins';
import type { TargetConfiguration } from '@nx/devkit/workspace';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { createNodes, type AngularProjectConfiguration } from './plugin';
import { loadVite } from './utils/vitest';

function readInferredBuildTarget(
  nodes: Array<readonly [string, CreateNodesResult]>,
  projectRoot: string
): TargetConfiguration {
  const target = nodes[0][1].projects?.[projectRoot]?.targets?.build;
  if (!target) {
    throw new Error(`No build target was inferred for "${projectRoot}".`);
  }
  return target;
}

vi.mock('nx/src/utils/cache-directory', async () => ({
  ...(await vi.importActual<any>('nx/src/utils/cache-directory')),
  workspaceDataDirectory: 'tmp/project-graph-cache',
}));

vi.mock('./utils/vitest', async () => ({
  ...(await vi.importActual<any>('./utils/vitest')),
  loadVite: vi.fn(),
}));

describe('@nx/angular/plugin', () => {
  let createNodesFunction = createNodes[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let cwd: string;

  beforeEach(async () => {
    tempFs = new TempFs('angular-plugin');
    cwd = process.cwd();
    process.chdir(tempFs.tempDir);
    context = {
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };
    tempFs.createFileSync('package-lock.json', '{}');
  });

  afterEach(() => {
    vi.resetModules();
    process.chdir(cwd);
    tempFs.cleanup();
  });

  it('should infer tasks from multiple projects in angular.json', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        build: {
          builder: '@angular-devkit/build-angular:browser',
          options: { outputPath: 'dist/my-app' },
        },
        test: {
          builder: '@angular-devkit/build-angular:karma',
        },
        serve: {
          builder: '@angular-devkit/build-angular:dev-server',
          options: { browserTarget: 'my-app:build' },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
            },
          },
        },
      },
    });
    await addAngularProjectToWorkspace(
      'my-lib',
      '',
      {
        root: 'projects/my-lib',
        sourceRoot: 'projects/my-lib/src',
        projectType: 'library',
        architect: {
          build: {
            builder: '@angular-devkit/build-angular:ng-packagr',
            options: { project: 'projects/my-lib/ng-package.json' },
          },
          test: {
            builder: '@angular-devkit/build-angular:karma',
          },
        },
      },
      {
        'projects/my-lib/ng-package.json': JSON.stringify({
          dest: '../../dist/my-lib',
        }),
      }
    );

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "angular.json",
          {
            "projects": {
              ".": {
                "projectType": "application",
                "sourceRoot": "src",
                "targets": {
                  "build": {
                    "cache": true,
                    "command": "ng build",
                    "dependsOn": [
                      "^build",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "fields": [
                          "projects.my-app",
                        ],
                        "json": "{workspaceRoot}/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "build" target for "my-app".",
                      "help": {
                        "command": "npx ng run my-app:build --help",
                        "example": {
                          "options": {
                            "localize": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                    },
                    "outputs": [
                      "{projectRoot}/dist/my-app",
                    ],
                  },
                  "serve": {
                    "command": "ng serve",
                    "configurations": {
                      "production": {
                        "command": "ng run my-app:serve:production",
                      },
                    },
                    "continuous": true,
                    "metadata": {
                      "description": "Run the "serve" target for "my-app".",
                      "help": {
                        "command": "npx ng run my-app:serve --help",
                        "example": {
                          "options": {
                            "port": 4201,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                    },
                    "readyWhen": {
                      "command": "node -e "require('@nx/angular/ready-check').waitForDevServer(process.argv[1])" angular.json",
                      "interval": 1000,
                    },
                  },
                  "test": {
                    "cache": true,
                    "command": "ng test",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "fields": [
                          "projects.my-app",
                        ],
                        "json": "{workspaceRoot}/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                          "karma",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "test" target for "my-app".",
                      "help": {
                        "command": "npx ng run my-app:test --help",
                        "example": {
                          "options": {
                            "codeCoverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage/{projectName}",
                    ],
                  },
                },
              },
              "projects/my-lib": {
                "projectType": "library",
                "sourceRoot": "projects/my-lib/src",
                "targets": {
                  "build": {
                    "cache": true,
                    "command": "ng build",
                    "dependsOn": [
                      "^build",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "fields": [
                          "projects.my-lib",
                        ],
                        "json": "{workspaceRoot}/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "build" target for "my-lib".",
                      "help": {
                        "command": "npx ng run my-lib:build --help",
                        "example": {
                          "options": {
                            "watch": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                    },
                    "outputs": [
                      "{workspaceRoot}/dist/my-lib",
                    ],
                  },
                  "test": {
                    "cache": true,
                    "command": "ng test",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "fields": [
                          "projects.my-lib",
                        ],
                        "json": "{workspaceRoot}/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                          "karma",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "test" target for "my-lib".",
                      "help": {
                        "command": "npx ng run my-lib:test --help",
                        "example": {
                          "options": {
                            "codeCoverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage/{projectName}",
                    ],
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should infer tasks from multiple angular.json files', async () => {
    const org1Root = 'nested-ng-workspaces/org1';
    await createAngularWorkspace(org1Root);
    await addAngularProjectToWorkspace('org1-app1', org1Root, {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        build: {
          builder: '@angular-devkit/build-angular:browser',
          options: { outputPath: 'dist/my-app' },
        },
        test: {
          builder: '@angular-devkit/build-angular:karma',
        },
        serve: {
          builder: '@angular-devkit/build-angular:dev-server',
          options: { browserTarget: 'my-app:build' },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
            },
          },
        },
      },
    });
    await addAngularProjectToWorkspace(
      'org1-lib1',
      org1Root,
      {
        root: 'projects/org1-lib1',
        sourceRoot: 'projects/org1-lib1/src',
        projectType: 'library',
        architect: {
          build: {
            builder: '@angular-devkit/build-angular:ng-packagr',
            options: { project: 'projects/org1-lib1/ng-package.json' },
          },
          test: {
            builder: '@angular-devkit/build-angular:karma',
          },
        },
      },
      {
        [`${org1Root}/projects/org1-lib1/ng-package.json`]: JSON.stringify({
          dest: '../../dist/my-lib',
        }),
      }
    );

    const org2Root = 'nested-ng-workspaces/org2';
    await createAngularWorkspace(org2Root);
    await addAngularProjectToWorkspace('org2-app1', org2Root, {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        build: {
          builder: '@angular-devkit/build-angular:browser',
          options: { outputPath: 'dist/my-app' },
        },
        test: {
          builder: '@angular-devkit/build-angular:karma',
        },
        serve: {
          builder: '@angular-devkit/build-angular:dev-server',
          options: { browserTarget: 'my-app:build' },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
            },
          },
        },
      },
    });
    await addAngularProjectToWorkspace(
      'org2-lib1',
      org2Root,
      {
        root: 'projects/org2-lib1',
        sourceRoot: 'projects/org2-lib1/src',
        projectType: 'library',
        architect: {
          build: {
            builder: '@angular-devkit/build-angular:ng-packagr',
            options: { project: 'projects/org2-lib1/ng-package.json' },
          },
          test: {
            builder: '@angular-devkit/build-angular:karma',
          },
        },
      },
      {
        [`${org2Root}/projects/org2-lib1/ng-package.json`]: JSON.stringify({
          dest: '../../dist/my-lib',
        }),
      }
    );

    const nodes = await createNodesFunction(
      [
        'nested-ng-workspaces/org1/angular.json',
        'nested-ng-workspaces/org2/angular.json',
      ],
      {},
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "nested-ng-workspaces/org1/angular.json",
          {
            "projects": {
              "nested-ng-workspaces/org1": {
                "projectType": "application",
                "sourceRoot": "nested-ng-workspaces/org1/src",
                "targets": {
                  "build": {
                    "cache": true,
                    "command": "ng build",
                    "dependsOn": [
                      "^build",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "fields": [
                          "projects.org1-app1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org1/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "build" target for "org1-app1".",
                      "help": {
                        "command": "npx ng run org1-app1:build --help",
                        "example": {
                          "options": {
                            "localize": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org1",
                    },
                    "outputs": [
                      "{projectRoot}/dist/my-app",
                    ],
                  },
                  "serve": {
                    "command": "ng serve",
                    "configurations": {
                      "production": {
                        "command": "ng run org1-app1:serve:production",
                      },
                    },
                    "continuous": true,
                    "metadata": {
                      "description": "Run the "serve" target for "org1-app1".",
                      "help": {
                        "command": "npx ng run org1-app1:serve --help",
                        "example": {
                          "options": {
                            "port": 4201,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org1",
                    },
                    "readyWhen": {
                      "command": "node -e "require('@nx/angular/ready-check').waitForDevServer(process.argv[1])" angular.json",
                      "interval": 1000,
                    },
                  },
                  "test": {
                    "cache": true,
                    "command": "ng test",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "fields": [
                          "projects.org1-app1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org1/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                          "karma",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "test" target for "org1-app1".",
                      "help": {
                        "command": "npx ng run org1-app1:test --help",
                        "example": {
                          "options": {
                            "codeCoverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org1",
                    },
                    "outputs": [
                      "{workspaceRoot}/nested-ng-workspaces/org1/coverage/{projectName}",
                    ],
                  },
                },
              },
              "nested-ng-workspaces/org1/projects/org1-lib1": {
                "projectType": "library",
                "sourceRoot": "nested-ng-workspaces/org1/projects/org1-lib1/src",
                "targets": {
                  "build": {
                    "cache": true,
                    "command": "ng build",
                    "dependsOn": [
                      "^build",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "fields": [
                          "projects.org1-lib1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org1/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "build" target for "org1-lib1".",
                      "help": {
                        "command": "npx ng run org1-lib1:build --help",
                        "example": {
                          "options": {
                            "watch": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org1",
                    },
                    "outputs": [
                      "{workspaceRoot}/nested-ng-workspaces/org1/dist/my-lib",
                    ],
                  },
                  "test": {
                    "cache": true,
                    "command": "ng test",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "fields": [
                          "projects.org1-lib1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org1/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                          "karma",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "test" target for "org1-lib1".",
                      "help": {
                        "command": "npx ng run org1-lib1:test --help",
                        "example": {
                          "options": {
                            "codeCoverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org1",
                    },
                    "outputs": [
                      "{workspaceRoot}/nested-ng-workspaces/org1/coverage/{projectName}",
                    ],
                  },
                },
              },
            },
          },
        ],
        [
          "nested-ng-workspaces/org2/angular.json",
          {
            "projects": {
              "nested-ng-workspaces/org2": {
                "projectType": "application",
                "sourceRoot": "nested-ng-workspaces/org2/src",
                "targets": {
                  "build": {
                    "cache": true,
                    "command": "ng build",
                    "dependsOn": [
                      "^build",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "fields": [
                          "projects.org2-app1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org2/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "build" target for "org2-app1".",
                      "help": {
                        "command": "npx ng run org2-app1:build --help",
                        "example": {
                          "options": {
                            "localize": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org2",
                    },
                    "outputs": [
                      "{projectRoot}/dist/my-app",
                    ],
                  },
                  "serve": {
                    "command": "ng serve",
                    "configurations": {
                      "production": {
                        "command": "ng run org2-app1:serve:production",
                      },
                    },
                    "continuous": true,
                    "metadata": {
                      "description": "Run the "serve" target for "org2-app1".",
                      "help": {
                        "command": "npx ng run org2-app1:serve --help",
                        "example": {
                          "options": {
                            "port": 4201,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org2",
                    },
                    "readyWhen": {
                      "command": "node -e "require('@nx/angular/ready-check').waitForDevServer(process.argv[1])" angular.json",
                      "interval": 1000,
                    },
                  },
                  "test": {
                    "cache": true,
                    "command": "ng test",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "fields": [
                          "projects.org2-app1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org2/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                          "karma",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "test" target for "org2-app1".",
                      "help": {
                        "command": "npx ng run org2-app1:test --help",
                        "example": {
                          "options": {
                            "codeCoverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org2",
                    },
                    "outputs": [
                      "{workspaceRoot}/nested-ng-workspaces/org2/coverage/{projectName}",
                    ],
                  },
                },
              },
              "nested-ng-workspaces/org2/projects/org2-lib1": {
                "projectType": "library",
                "sourceRoot": "nested-ng-workspaces/org2/projects/org2-lib1/src",
                "targets": {
                  "build": {
                    "cache": true,
                    "command": "ng build",
                    "dependsOn": [
                      "^build",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "fields": [
                          "projects.org2-lib1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org2/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "build" target for "org2-lib1".",
                      "help": {
                        "command": "npx ng run org2-lib1:build --help",
                        "example": {
                          "options": {
                            "watch": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org2",
                    },
                    "outputs": [
                      "{workspaceRoot}/nested-ng-workspaces/org2/dist/my-lib",
                    ],
                  },
                  "test": {
                    "cache": true,
                    "command": "ng test",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "fields": [
                          "projects.org2-lib1",
                        ],
                        "json": "{workspaceRoot}/nested-ng-workspaces/org2/angular.json",
                      },
                      {
                        "externalDependencies": [
                          "@angular/cli",
                          "karma",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run the "test" target for "org2-lib1".",
                      "help": {
                        "command": "npx ng run org2-lib1:test --help",
                        "example": {
                          "options": {
                            "codeCoverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "angular",
                      ],
                    },
                    "options": {
                      "cwd": "nested-ng-workspaces/org2",
                    },
                    "outputs": [
                      "{workspaceRoot}/nested-ng-workspaces/org2/coverage/{projectName}",
                    ],
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should infer outputs correctly from ng-package.json `dest` property', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace(
      'my-lib',
      '',
      {
        root: 'projects/my-lib',
        sourceRoot: 'projects/my-lib/src',
        projectType: 'library',
        architect: {
          build: {
            builder: '@angular-devkit/build-angular:ng-packagr',
            options: { project: 'projects/my-lib/ng-package.json' },
          },
          test: {
            builder: '@angular-devkit/build-angular:karma',
          },
        },
      },
      {
        'projects/my-lib/ng-package.json': JSON.stringify({
          dest: '../../build-output/custom-nested/my-lib',
        }),
      }
    );

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(
      nodes[0][1].projects?.['projects/my-lib'].targets?.build.outputs
    ).toEqual(['{workspaceRoot}/build-output/custom-nested/my-lib']);
  });

  it('should infer outputs correctly from existing ng-package.json `dest` property when `project` is a directory', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace(
      'my-lib',
      '',
      {
        root: 'projects/my-lib',
        sourceRoot: 'projects/my-lib/src',
        projectType: 'library',
        architect: {
          build: {
            builder: '@angular-devkit/build-angular:ng-packagr',
            options: { project: 'projects/my-lib' },
          },
          test: {
            builder: '@angular-devkit/build-angular:karma',
          },
        },
      },
      {
        'projects/my-lib/ng-package.json': JSON.stringify({
          dest: '../../build-output/custom-nested/my-lib',
        }),
      }
    );

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(
      nodes[0][1].projects?.['projects/my-lib'].targets?.build.outputs
    ).toEqual(['{workspaceRoot}/build-output/custom-nested/my-lib']);
  });

  it('should infer outputs correctly from ng-package.js `dest` property', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace(
      'my-lib',
      '',
      {
        root: 'projects/my-lib',
        sourceRoot: 'projects/my-lib/src',
        projectType: 'library',
        architect: {
          build: {
            builder: '@angular-devkit/build-angular:ng-packagr',
            options: { project: 'projects/my-lib/ng-package.js' },
          },
          test: {
            builder: '@angular-devkit/build-angular:karma',
          },
        },
      },
      {
        'projects/my-lib/ng-package.js': `
          module.exports = {
            dest: '../../build-output/custom-nested/my-lib',
          };
        `,
      }
    );

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(
      nodes[0][1].projects?.['projects/my-lib'].targets?.build.outputs
    ).toEqual(['{workspaceRoot}/build-output/custom-nested/my-lib']);
  });

  it('should infer outputs correctly from existing ng-package.js `dest` property when `project` is a directory', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace(
      'my-lib',
      '',
      {
        root: 'projects/my-lib',
        sourceRoot: 'projects/my-lib/src',
        projectType: 'library',
        architect: {
          build: {
            builder: '@angular-devkit/build-angular:ng-packagr',
            options: { project: 'projects/my-lib' },
          },
          test: {
            builder: '@angular-devkit/build-angular:karma',
          },
        },
      },
      {
        'projects/my-lib/ng-package.js': `
          module.exports = {
            dest: '../../build-output/custom-nested/my-lib',
          };
        `,
      }
    );

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(
      nodes[0][1].projects?.['projects/my-lib'].targets?.build.outputs
    ).toEqual(['{workspaceRoot}/build-output/custom-nested/my-lib']);
  });

  it('should infer a cacheable build task for the @angular/build:library builder', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-lib', '', {
      root: 'projects/my-lib',
      sourceRoot: 'projects/my-lib',
      projectType: 'library',
      architect: {
        build: {
          builder: '@angular/build:library',
          options: { tsConfig: 'projects/my-lib/tsconfig.lib.json' },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    const buildTarget = readInferredBuildTarget(nodes, 'projects/my-lib');
    expect(buildTarget).toMatchObject({
      cache: true,
      dependsOn: ['^build'],
      inputs: [
        'production',
        '^production',
        {
          json: '{workspaceRoot}/angular.json',
          fields: ['projects.my-lib'],
        },
        { externalDependencies: ['@angular/cli'] },
      ],
      outputs: ['{workspaceRoot}/dist/my-lib'],
    });
    expect(buildTarget.metadata?.help?.example?.options).toEqual({
      watch: true,
    });
  });

  it('should only cache library builds whose configurations write to the same directory', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-lib', '', {
      root: 'projects/my-lib',
      sourceRoot: 'projects/my-lib',
      projectType: 'library',
      architect: {
        build: {
          builder: '@angular/build:library',
          configurations: { production: { outputPath: 'artifacts/my-lib' } },
        },
      },
    });
    await addAngularProjectToWorkspace('other-lib', '', {
      root: 'projects/other-lib',
      sourceRoot: 'projects/other-lib',
      projectType: 'library',
      architect: {
        build: {
          builder: '@angular/build:library',
          configurations: { production: { outputPath: './dist/other-lib/' } },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    const myLibBuild = readInferredBuildTarget(nodes, 'projects/my-lib');
    const otherLibBuild = readInferredBuildTarget(nodes, 'projects/other-lib');
    expect(myLibBuild.cache).toBeUndefined();
    expect(myLibBuild.outputs).toBeUndefined();
    expect(otherLibBuild.cache).toBe(true);
    expect(otherLibBuild.outputs).toStrictEqual([
      '{workspaceRoot}/dist/other-lib',
    ]);
  });

  it('should use the whole angular.json as an input for a project name containing a dot', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my.lib', '', {
      root: 'projects/my.lib',
      sourceRoot: 'projects/my.lib',
      projectType: 'library',
      architect: {
        build: {
          builder: '@angular/build:library',
          options: { tsConfig: 'projects/my.lib/tsconfig.lib.json' },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(
      readInferredBuildTarget(nodes, 'projects/my.lib').inputs
    ).toStrictEqual([
      'production',
      '^production',
      '{workspaceRoot}/angular.json',
      { externalDependencies: ['@angular/cli'] },
    ]);
  });

  it('should infer the `app-shell` task inputs & outputs from the `browserTarget` and `serverTarget` tasks', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        build: {
          builder: '@angular-devkit/build-angular:browser',
          options: { outputPath: 'dist/my-app/browser' },
        },
        serve: {
          builder: '@angular-devkit/build-angular:dev-server',
          options: { browserTarget: 'my-app:build' },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
            },
          },
        },
        server: {
          builder: '@angular-devkit/build-angular:server',
          options: { outputPath: 'dist/my-app/server' },
        },
        'app-shell': {
          builder: '@angular-devkit/build-angular:app-shell',
          options: { route: 'shell' },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
              serverTarget: 'my-app:server:production',
            },
            development: {
              browserTarget: 'my-app:build:development',
              serverTarget: 'my-app:server:development',
            },
          },
          defaultConfiguration: 'production',
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.['app-shell'])
      .toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "ng run my-app:app-shell",
        "configurations": {
          "development": {
            "command": "ng run my-app:app-shell:development",
          },
          "production": {
            "command": "ng run my-app:app-shell:production",
          },
        },
        "defaultConfiguration": "production",
        "inputs": [
          "production",
          "^production",
          {
            "fields": [
              "projects.my-app",
            ],
            "json": "{workspaceRoot}/angular.json",
          },
          {
            "externalDependencies": [
              "@angular/cli",
            ],
          },
        ],
        "metadata": {
          "description": "Run the "app-shell" target for "my-app".",
          "help": {
            "command": "npx ng run my-app:app-shell --help",
            "example": {
              "options": {
                "route": "/some/route",
              },
            },
          },
          "technologies": [
            "angular",
          ],
        },
        "options": {
          "cwd": ".",
        },
        "outputs": [
          "{projectRoot}/dist/my-app/browser",
          "{projectRoot}/dist/my-app/server",
        ],
      }
    `);
  });

  it('should include the `outputIndexPath` option if set in the `app-shell` task outputs', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        build: {
          builder: '@angular-devkit/build-angular:browser',
          options: { outputPath: 'dist/my-app/browser' },
        },
        serve: {
          builder: '@angular-devkit/build-angular:dev-server',
          options: { browserTarget: 'my-app:build' },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
            },
          },
        },
        server: {
          builder: '@angular-devkit/build-angular:server',
          options: { outputPath: 'dist/my-app/server' },
        },
        'app-shell': {
          builder: '@angular-devkit/build-angular:app-shell',
          options: {
            route: 'shell',
            outputIndexPath: 'dist/my-app/index.html',
          },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
              serverTarget: 'my-app:server:production',
            },
            development: {
              browserTarget: 'my-app:build:development',
              serverTarget: 'my-app:server:development',
            },
          },
          defaultConfiguration: 'production',
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(
      nodes[0][1].projects?.['.'].targets?.['app-shell'].outputs
    ).toStrictEqual([
      '{projectRoot}/dist/my-app/browser',
      '{projectRoot}/dist/my-app/server',
      '{projectRoot}/dist/my-app/index.html',
    ]);
  });

  it('should infer the `prerender` task inputs & outputs from the `browserTarget` and `serverTarget` tasks', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        build: {
          builder: '@angular-devkit/build-angular:browser',
          options: { outputPath: 'dist/my-app/browser' },
        },
        serve: {
          builder: '@angular-devkit/build-angular:dev-server',
          options: { browserTarget: 'my-app:build' },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
            },
          },
        },
        server: {
          builder: '@angular-devkit/build-angular:server',
          options: { outputPath: 'dist/my-app/server' },
        },
        prerender: {
          builder: '@angular-devkit/build-angular:prerender',
          options: { routes: ['/'] },
          configurations: {
            production: {
              browserTarget: 'my-app:build:production',
              serverTarget: 'my-app:server:production',
            },
            development: {
              browserTarget: 'my-app:build:development',
              serverTarget: 'my-app:server:development',
            },
          },
          defaultConfiguration: 'production',
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.prerender)
      .toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "ng run my-app:prerender",
        "configurations": {
          "development": {
            "command": "ng run my-app:prerender:development",
          },
          "production": {
            "command": "ng run my-app:prerender:production",
          },
        },
        "defaultConfiguration": "production",
        "inputs": [
          "production",
          "^production",
          {
            "fields": [
              "projects.my-app",
            ],
            "json": "{workspaceRoot}/angular.json",
          },
          {
            "externalDependencies": [
              "@angular/cli",
            ],
          },
        ],
        "metadata": {
          "description": "Run the "prerender" target for "my-app".",
          "help": {
            "command": "npx ng run my-app:prerender --help",
            "example": {
              "options": {
                "discoverRoutes": false,
              },
            },
          },
          "technologies": [
            "angular",
          ],
        },
        "options": {
          "cwd": ".",
        },
        "outputs": [
          "{projectRoot}/dist/my-app/browser",
          "{projectRoot}/dist/my-app/server",
        ],
      }
    `);
  });

  it('should infer tasks using unsupported builders', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        'some-target': {
          builder: '@foo/bar:baz',
          options: { foo: true },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.['some-target'])
      .toMatchInlineSnapshot(`
      {
        "command": "ng run my-app:some-target",
        "metadata": {
          "description": "Run the "some-target" target for "my-app".",
          "help": {
            "command": "npx ng run my-app:some-target --help",
            "example": {},
          },
          "technologies": [
            "angular",
          ],
        },
        "options": {
          "cwd": ".",
        },
      }
    `);
  });

  it('should wait for the server of an ssr-dev-server target', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      projectType: 'application',
      architect: {
        'serve-ssr': {
          builder: '@angular-devkit/build-angular:ssr-dev-server',
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(
      nodes[0][1].projects?.['.'].targets?.['serve-ssr'].readyWhen
    ).toEqual({
      command: `node -e "require('@nx/angular/ready-check').waitForDevServer(process.argv[1])" angular.json`,
      interval: 1000,
    });
  });

  it('should use coverage.reportsDirectory from vitest config when runnerConfig is set', async () => {
    (loadVite as Mock).mockResolvedValue({
      resolveConfig: vi.fn().mockResolvedValue({
        test: {
          coverage: {
            reportsDirectory: 'custom-coverage-dir',
          },
        },
      }),
    });

    await createAngularWorkspace('');
    await tempFs.createFile('vitest-base.config.ts', 'export default {}');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        test: {
          builder: '@angular/build:unit-test',
          options: {
            runnerConfig: true,
          },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).toEqual([
      '{projectRoot}/custom-coverage-dir',
    ]);
  });

  it('should infer default vitest outputs for @angular/build:unit-test builder', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        test: {
          builder: '@angular/build:unit-test',
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).toEqual([
      '{workspaceRoot}/coverage/{projectName}',
    ]);
    expect(nodes[0][1].projects?.['.'].targets?.test.inputs).toContainEqual({
      externalDependencies: ['@angular/cli', 'vitest'],
    });
    expect(
      nodes[0][1].projects?.['.'].targets?.test.metadata?.help?.example.options
    ).toEqual({ coverage: true });
  });

  it('should include outputFile in vitest outputs when specified in executor options', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        test: {
          builder: '@angular/build:unit-test',
          options: {
            outputFile: 'test-results/results.json',
          },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).toEqual([
      '{workspaceRoot}/coverage/{projectName}',
      '{projectRoot}/test-results/results.json',
    ]);
  });

  it('should include outputFile from reporters tuples in vitest outputs', async () => {
    await createAngularWorkspace('');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        test: {
          builder: '@angular/build:unit-test',
          options: {
            reporters: [
              'default',
              ['junit', { outputFile: 'test-results/junit.xml' }],
            ],
          },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).toEqual([
      '{workspaceRoot}/coverage/{projectName}',
      '{projectRoot}/test-results/junit.xml',
    ]);
  });

  it('should use executor outputFile and ignore config outputFile when both are set', async () => {
    (loadVite as Mock).mockResolvedValue({
      resolveConfig: vi.fn().mockResolvedValue({
        test: {
          outputFile: 'config-results.xml',
        },
      }),
    });

    await createAngularWorkspace('');
    await tempFs.createFile('vitest-base.config.ts', 'export default {}');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        test: {
          builder: '@angular/build:unit-test',
          options: {
            runnerConfig: true,
            outputFile: 'executor-results.json',
          },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).toEqual([
      '{workspaceRoot}/coverage/{projectName}',
      '{projectRoot}/executor-results.json',
    ]);
    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).not.toContain(
      '{projectRoot}/config-results.xml'
    );
  });

  it('should use executor reporters and ignore config reporters when both are set', async () => {
    (loadVite as Mock).mockResolvedValue({
      resolveConfig: vi.fn().mockResolvedValue({
        test: {
          reporters: [['junit', { outputFile: 'config-junit.xml' }]],
        },
      }),
    });

    await createAngularWorkspace('');
    await tempFs.createFile('vitest-base.config.ts', 'export default {}');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        test: {
          builder: '@angular/build:unit-test',
          options: {
            runnerConfig: true,
            reporters: [['json', { outputFile: 'executor-json.json' }]],
          },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).toEqual([
      '{workspaceRoot}/coverage/{projectName}',
      '{projectRoot}/executor-json.json',
    ]);
    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).not.toContain(
      '{projectRoot}/config-junit.xml'
    );
  });

  it('should use config outputFile and reporters when executor options are not set', async () => {
    (loadVite as Mock).mockResolvedValue({
      resolveConfig: vi.fn().mockResolvedValue({
        test: {
          outputFile: 'config-results.xml',
          reporters: [['junit', { outputFile: 'config-junit.xml' }]],
        },
      }),
    });

    await createAngularWorkspace('');
    await tempFs.createFile('vitest-base.config.ts', 'export default {}');
    await addAngularProjectToWorkspace('my-app', '', {
      root: '',
      sourceRoot: 'src',
      projectType: 'application',
      architect: {
        test: {
          builder: '@angular/build:unit-test',
          options: {
            runnerConfig: true,
          },
        },
      },
    });

    const nodes = await createNodesFunction(['angular.json'], {}, context);

    expect(nodes[0][1].projects?.['.'].targets?.test.outputs).toEqual([
      '{workspaceRoot}/coverage/{projectName}',
      '{projectRoot}/config-results.xml',
      '{projectRoot}/config-junit.xml',
    ]);
  });

  async function createAngularWorkspace(root: string) {
    await tempFs.createFiles({
      [`${root}/package.json`]: '{}',
      [`${root}/angular.json`]: JSON.stringify({ projects: {} }),
    });
  }

  async function addAngularProjectToWorkspace(
    project: string,
    angularWorkspaceRoot: string,
    projectConfiguration: AngularProjectConfiguration,
    files?: Record<string, string>
  ) {
    const angularJson = JSON.parse(
      await tempFs.readFile(`${angularWorkspaceRoot}/angular.json`)
    );
    angularJson.projects[project] = projectConfiguration;
    tempFs.writeFile(
      `${angularWorkspaceRoot}/angular.json`,
      JSON.stringify(angularJson, null, 2)
    );

    if (files) {
      await tempFs.createFiles(files);
    }
  }
});
