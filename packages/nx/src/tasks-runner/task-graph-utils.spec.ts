import type { MockInstance } from 'vitest';
import '../internal-testing-utils/mock-fs';

import {
  AcyclicGraph,
  assertTaskGraphDoesNotContainInvalidTargets,
  findCycle,
  findCycles,
  makeAcyclic,
  stronglyConnectedComponents,
  validateNoAtomizedTasks,
} from './task-graph-utils';
import { TaskGraph } from '../config/task-graph';

describe('task graph utils', () => {
  describe('findCycle', () => {
    it('should return a cycle if it is there', () => {
      expect(
        findCycle({
          dependencies: {
            a: ['b', 'c'],
            b: ['d'],
            c: ['e'],
            d: [],
            e: ['q', 'a'],
            q: [],
          },
        })
      ).toEqual(['a', 'c', 'e', 'a']);

      expect(
        findCycle({
          dependencies: {
            a: ['b', 'c'],
            b: ['d'],
            c: ['a'],
            d: [],
            e: ['f'],
            f: ['q'],
            q: ['e'],
          },
        })
      ).toEqual(['a', 'c', 'a']);
    });

    it('should return a continuous cycle is there', () => {
      expect(
        findCycle({
          dependencies: {
            a: [],
            b: [],
            c: [],
            d: [],
            e: [],
            q: [],
          },
          continuousDependencies: {
            a: [{ id: 'b' }, { id: 'c' }],
            b: [{ id: 'd' }],
            c: [{ id: 'e' }],
            d: [],
            e: [{ id: 'q' }, { id: 'a' }],
            q: [],
          },
        })
      ).toEqual(['a', 'c', 'e', 'a']);

      expect(
        findCycle({
          dependencies: {
            a: [{ id: 'b' }],
            b: [],
            c: [],
            d: [],
            e: [],
            f: [],
            q: [],
          },
          continuousDependencies: {
            a: [],
            b: [{ id: 'a' }],
            c: [],
            d: [],
            e: [],
            f: [],
            q: [],
          },
        })
      ).toEqual(['a', 'b', 'a']);
    });

    it('should return null when no cycle', () => {
      expect(
        findCycle({
          dependencies: {
            a: ['b', 'c'],
            b: ['d'],
            c: ['e'],
            d: [],
            e: ['q'],
            q: [],
          },
        })
      ).toEqual(null);
    });
  });

  describe('stronglyConnectedComponents', () => {
    it('groups tasks that reach each other', () => {
      const component = stronglyConnectedComponents({
        a: ['b'],
        b: ['c'],
        c: ['a', 'd'],
        d: ['e'],
        e: ['d'],
        f: [],
      });
      expect(component.get('a')).toBe(component.get('b'));
      expect(component.get('b')).toBe(component.get('c'));
      expect(component.get('d')).toBe(component.get('e'));
      expect(component.get('a')).not.toBe(component.get('d'));
      expect(component.get('f')).not.toBe(component.get('a'));
      expect(component.get('f')).not.toBe(component.get('d'));
    });

    it('handles a long chain without overflowing the stack', () => {
      const dependencies: Record<string, string[]> = {};
      for (let i = 0; i < 100_000; i++) dependencies[i] = [String(i + 1)];
      dependencies[100_000] = ['0'];
      const component = stronglyConnectedComponents(dependencies);
      expect(new Set(component.values()).size).toBe(1);
    });
  });

  describe('AcyclicGraph', () => {
    it('refuses an edge whose target reaches its source', () => {
      const graph = new AcyclicGraph({});
      expect(graph.addEdge('c', 'd')).toBe(true);
      expect(graph.addEdge('a', 'b')).toBe(true);
      expect(graph.addEdge('b', 'c')).toBe(true);
      expect(graph.addEdge('d', 'a')).toBe(false);
      expect(graph.addEdge('a', 'd')).toBe(true);
    });

    it('only lets an initial cycle block edges that would join it', () => {
      const graph = new AcyclicGraph({ a: ['b'], b: ['a'], c: [] });
      expect(graph.addEdge('a', 'b')).toBe(false);
      expect(graph.addEdge('c', 'a')).toBe(true);
      expect(graph.addEdge('b', 'c')).toBe(false);
    });

    it('agrees with a plain reachability check', () => {
      let seed = 1;
      const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      const kept: Record<string, string[]> = {};
      for (let i = 0; i < 40; i++) kept[i] = [String(random(30))];
      const graph = new AcyclicGraph(structuredClone(kept));
      const reaches = (from: string, to: string) => {
        const seen = new Set([from]);
        const queue = [from];
        while (queue.length) {
          for (const next of kept[queue.pop()!] ?? []) {
            if (!seen.has(next)) {
              seen.add(next);
              queue.push(next);
            }
          }
        }
        return seen.has(to);
      };

      for (let i = 0; i < 2000; i++) {
        const from = String(random(40));
        const to = String(random(40));
        const added = !reaches(to, from);
        expect(graph.addEdge(from, to)).toBe(added);
        if (added) kept[from].push(to);
      }
    });
  });

  describe('findCycles', () => {
    it('should return all cycles', () => {
      expect(
        findCycles({
          dependencies: {
            a: ['b', 'c'],
            b: ['d'],
            c: ['e'],
            d: [],
            e: ['q', 'a'],
            q: [],
          },
        })
      ).toEqual(new Set(['a', 'c', 'e']));

      expect(
        findCycles({
          dependencies: {
            a: ['b', 'c'],
            b: ['d'],
            c: ['a'],
            d: [],
            e: ['f'],
            f: ['q'],
            q: ['e'],
          },
        })
      ).toEqual(new Set(['a', 'c', 'e', 'f', 'q']));
      expect(
        findCycles({
          dependencies: {
            a: ['b', 'c'],
            b: ['d'],
            c: ['f'],
            d: ['a'],
            e: [],
            f: ['q'],
            q: ['c'],
          },
        })
      ).toEqual(new Set(['a', 'b', 'd', 'c', 'f', 'q']));
    });

    it('should return null when no cycle', () => {
      expect(
        findCycles({
          dependencies: {
            a: ['b', 'c'],
            b: ['d'],
            c: ['e'],
            d: [],
            e: ['q'],
            q: [],
          },
        })
      ).toEqual(null);
    });
  });

  describe('makeAcyclic', () => {
    it('should remove cycles when they are there', () => {
      const graph = {
        roots: ['d'],
        dependencies: {
          a: [{ id: 'b' }, { id: 'c' }],
          b: [{ id: 'd' }],
          c: [{ id: 'e' }],
          d: [],
          e: [{ id: 'a' }],
        },
      };
      makeAcyclic(graph);

      expect(graph.dependencies).toEqual({
        a: [{ id: 'b' }, { id: 'c' }],
        b: [{ id: 'd' }],
        c: [{ id: 'e' }],
        d: [],
        e: [],
      });
      expect(graph.roots).toEqual(['d', 'e']);
    });

    it('should not drop unrelated dependencies when only one dep type has the cycle', () => {
      const graph = {
        roots: ['d'],
        dependencies: {
          a: [{ id: 'b' }, { id: 'c' }],
          b: [{ id: 'd' }],
          c: [{ id: 'e' }],
          d: [],
          e: [{ id: 'a' }],
        },
        continuousDependencies: {
          a: [{ id: 'b' }],
          b: [],
          c: [],
          d: [],
          e: [{ id: 'b' }],
        },
      };

      makeAcyclic(graph);

      expect(graph.dependencies).toEqual({
        a: [{ id: 'b' }, { id: 'c' }],
        b: [{ id: 'd' }],
        c: [{ id: 'e' }],
        d: [],
        e: [],
      });
      expect(graph.continuousDependencies).toEqual({
        a: [{ id: 'b' }],
        b: [],
        c: [],
        d: [],
        e: [{ id: 'b' }],
      });
    });
  });

  describe('validateNoAtomizedTasks', () => {
    let mockProcessExit: MockInstance;
    let env: NodeJS.ProcessEnv;

    beforeEach(() => {
      env = process.env;
      process.env = {};

      mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((code: number) => {
          return undefined as never;
        });
    });

    afterEach(() => {
      process.env = env;
      mockProcessExit.mockRestore();
    });

    it('should do nothing if no tasks are atomized', () => {
      const taskGraph = {
        tasks: {
          'e2e:e2e': {
            id: 'e2e:e2e',
            target: {
              project: 'e2e',
              target: 'e2e',
            },
          },
        },
      };
      const projectGraph = {
        nodes: {
          e2e: {
            data: {
              targets: {
                e2e: {},
              },
            },
          },
        },
      };
      validateNoAtomizedTasks(taskGraph as any, projectGraph as any);
      expect(mockProcessExit).not.toHaveBeenCalled();
    });

    it('should exit if atomized task is present', () => {
      const taskGraph = {
        tasks: {
          'e2e:e2e-ci': {
            id: 'e2e:e2e-ci',
            target: {
              project: 'e2e',
              target: 'e2e-ci',
            },
          },
        },
      };
      const projectGraph = {
        nodes: {
          e2e: {
            data: {
              targets: {
                'e2e-ci': {
                  metadata: {
                    nonAtomizedTarget: 'e2e',
                  },
                },
              },
            },
          },
        },
      };
      validateNoAtomizedTasks(taskGraph as any, projectGraph as any);
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });
    it('should exit if multiple atomized tasks are present', () => {
      const taskGraph = {
        tasks: {
          'e2e:e2e-ci': {
            id: 'e2e:e2e-ci',
            target: {
              project: 'e2e',
              target: 'e2e-ci',
            },
          },
          'gradle:test-ci': {
            id: 'gradle:test-ci',
            target: {
              project: 'gradle',
              target: 'test-ci',
            },
          },
        },
      };
      const projectGraph = {
        nodes: {
          e2e: {
            data: {
              targets: {
                'e2e-ci': {
                  metadata: {
                    nonAtomizedTarget: 'e2e',
                  },
                },
              },
            },
          },
          gradle: {
            data: {
              targets: {
                'test-ci': {
                  metadata: {
                    nonAtomizedTarget: 'test',
                  },
                },
              },
            },
          },
        },
      };
      validateNoAtomizedTasks(taskGraph as any, projectGraph as any);
      expect(mockProcessExit).toHaveBeenCalledWith(1);
    });
  });

  describe('assertTaskGraphDoesNotContainInvalidTargets', () => {
    it('should throw if a task has parallelism set to false and has continuous dependencies', () => {
      const taskGraph: TaskGraph = {
        tasks: {
          'a:build': {
            id: 'a:build',
            target: { project: 'a', target: 'build' },
            parallelism: false,
            overrides: {},
            outputs: [],
          },
          'b:watch': {
            id: 'b:watch',
            target: { project: 'b', target: 'watch' },
            parallelism: false,
            overrides: {},
            outputs: [],
          },
        },
        continuousDependencies: {
          'a:build': [{ id: 'b:watch' }],
          'b:watch': [],
        },
        roots: ['a:build'],
        dependencies: {
          'a:build': [],
          'b:watch': [],
        },
      };
      expect(() => {
        assertTaskGraphDoesNotContainInvalidTargets(taskGraph);
      }).toThrowErrorMatchingInlineSnapshot(`
        [NonParallelTaskDependsOnContinuousTasksError: The following tasks do not support parallelism but depend on continuous tasks:
         - a:build -> b:watch]
      `);
    });

    it('should throw if a task that is depended on and is continuous has parallelism set to false', () => {
      const taskGraph: TaskGraph = {
        tasks: {
          'a:build': {
            id: 'a:build',
            target: { project: 'a', target: 'build' },
            overrides: {},
            outputs: [],
            parallelism: true,
          },
          'b:watch': {
            id: 'b:watch',
            target: { project: 'b', target: 'watch' },
            parallelism: false,
            overrides: {},
            outputs: [],
          },
        },
        continuousDependencies: {
          'a:build': [{ id: 'b:watch' }],
          'b:watch': [],
        },
        dependencies: { 'a:build': [], 'b:watch': [] },
        roots: ['a:build'],
      };
      expect(() => {
        assertTaskGraphDoesNotContainInvalidTargets(taskGraph);
      }).toThrowErrorMatchingInlineSnapshot(`
        [DependingOnNonParallelContinuousTaskError: The following continuous tasks do not support parallelism but are depended on:
         - b:watch <- a:build
        Parallelism must be enabled for a continuous task if it is depended on, as the tasks that depend on it will run in parallel with it.]
      `);
    });
  });
});
