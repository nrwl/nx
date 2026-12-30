import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';

const kinds = ['io', 'cpu', 'memory'] as const;

const sources = {
  // Not namespaced: covers the whole machine, including other containers.
  machine: (kind: string) => `/proc/pressure/${kind}`,
  agent: (kind: string) => `/sys/fs/cgroup/${kind}.pressure`,
};

/**
 * Logs the share of the run during which processes were stalled on each
 * resource. `some` is at least one process, `full` is all of them at once.
 */
export function startPressureReport(): () => void {
  const startedAt = Date.now();
  const before = readAll();

  return () => {
    const seconds = (Date.now() - startedAt) / 1000;
    const after = readAll();
    for (const source of Object.keys(sources)) {
      const shares = Object.keys(after)
        .filter((key) => key.startsWith(`${source} `) && key in before)
        .map((key) => {
          const stalledSeconds = (after[key] - before[key]) / 1e6;
          const percent = ((stalledSeconds / seconds) * 100).toFixed(1);
          return `${key.slice(source.length + 1)}=${percent}%`;
        });
      console.log(
        `[pressure] ${source} ${shares.join(' ') || 'unavailable'} over ${seconds.toFixed(0)}s on ${hostname()}`
      );
    }
  };
}

function readAll(): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const [source, path] of Object.entries(sources)) {
    for (const kind of kinds) {
      let text: string;
      try {
        text = readFileSync(path(kind), 'utf8');
      } catch {
        continue;
      }
      for (const [, scope, total] of text.matchAll(
        /^(some|full) .*total=(\d+)$/gm
      )) {
        totals[`${source} ${kind}.${scope}`] = Number(total);
      }
    }
  }
  return totals;
}
