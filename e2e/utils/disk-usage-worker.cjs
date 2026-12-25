const { readdirSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');
const { parentPort } = require('node:worker_threads');

const SAMPLE_INTERVAL_MS = 5000;
const SECTOR_BYTES = 512;
const MB = 1024 * 1024;

const startedAt = Date.now();
const firstDisks = readDisks();
const firstAgent = readAgentTotals();

/** @type {Map<number, { ppid: number, name: string, read: number, write: number, absorbedRead: number, absorbedWrite: number }>} */
let processes = new Map();
const usage = new Map();
let samples = 0;

sample(true);
const timer = setInterval(sample, SAMPLE_INTERVAL_MS);

parentPort.once('message', () => {
  clearInterval(timer);
  sample();
  parentPort.postMessage(report());
  parentPort.close();
});

function sample(isFirst = false) {
  const next = new Map();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const io = readFileSync(`/proc/${pid}/io`, 'utf8');
      const previous = processes.get(pid);
      next.set(pid, {
        ppid: Number(readStat(`/proc/${pid}/stat`)[1]),
        name: nameOf(pid),
        read: Number(/^read_bytes: (\d+)/m.exec(io)[1]),
        write: Number(/^write_bytes: (\d+)/m.exec(io)[1]),
        absorbedRead: previous?.absorbedRead ?? 0,
        absorbedWrite: previous?.absorbedWrite ?? 0,
      });
    } catch {
      // Exited since the directory was listed, or owned by another user.
    }
  }

  // Linux adds an exited child's totals to the parent that reaps it, so they
  // are taken back out of the parent's own usage below.
  for (const [pid, gone] of processes) {
    if (next.has(pid)) continue;
    let ancestor = gone.ppid;
    while (!next.has(ancestor) && processes.has(ancestor)) {
      ancestor = processes.get(ancestor).ppid;
    }
    const parent = next.get(ancestor);
    if (parent) {
      parent.absorbedRead += gone.read;
      parent.absorbedWrite += gone.write;
    }
  }

  for (const [pid, current] of next) {
    const previous = processes.get(pid);
    const entry = usageOf(current.name);
    if (!isFirst) {
      entry.read += ownDelta(current, previous, 'read', 'absorbedRead');
      entry.write += ownDelta(current, previous, 'write', 'absorbedWrite');
    }
    entry.waiting += countWaitingThreads(pid);
  }
  processes = next;
  samples++;
}

function ownDelta(current, previous, total, absorbed) {
  const before = previous ? previous[total] - previous[absorbed] : 0;
  return Math.max(0, current[total] - current[absorbed] - before);
}

function usageOf(name) {
  if (!usage.has(name)) usage.set(name, { read: 0, write: 0, waiting: 0 });
  return usage.get(name);
}

// State `D` is an uninterruptible wait, which is almost always disk.
function countWaitingThreads(pid) {
  let waiting = 0;
  try {
    for (const tid of readdirSync(`/proc/${pid}/task`)) {
      if (readStat(`/proc/${pid}/task/${tid}/stat`)[0] === 'D') waiting++;
    }
  } catch {}
  return waiting;
}

// The name in field 2 can contain spaces, so fields are read from after it.
function readStat(path) {
  const text = readFileSync(path, 'utf8');
  return text.slice(text.lastIndexOf(')') + 2).split(' ');
}

function nameOf(pid) {
  const [command = '', ...args] = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    .split('\0')
    .filter(Boolean);
  const program = basename(command.split(' ')[0]);
  const script =
    program === 'node' ? (args.find((arg) => !arg.startsWith('-')) ?? '') : '';
  const target = script || command;
  if (/plugin-worker/.test(target)) return 'nx-plugin-worker';
  if (/daemon\/server\/start/.test(target)) return 'nx-daemon';
  if (/verdaccio/.test(command) || /verdaccio/.test(script)) return 'verdaccio';
  if (/jest/.test(basename(target))) return 'jest';
  if (/\/nx\/dist\/bin\/|\/\.bin\/nx$/.test(target)) return 'nx-cli';
  if (program === 'java') return 'java';
  if (/chrom|firefox|webkit|cypress/i.test(program)) return 'browser';
  return (basename(script) || program || 'unknown')
    .replace(/\s/g, '_')
    .slice(0, 40);
}

function readDisks() {
  const disks = new Map();
  try {
    const wholeDisks = new Set(readdirSync('/sys/block'));
    for (const line of readFileSync('/proc/diskstats', 'utf8').split('\n')) {
      const f = line.trim().split(/\s+/);
      if (!wholeDisks.has(f[2]) || /^(loop|ram|zram|dm-)/.test(f[2])) continue;
      const [reads, , readSectors, readMs, writes, , writeSectors, writeMs] = f
        .slice(3)
        .map(Number);
      disks.set(f[2], {
        operations: reads + writes,
        read: readSectors * SECTOR_BYTES,
        write: writeSectors * SECTOR_BYTES,
        waitMs: readMs + writeMs,
        busyMs: Number(f[12]),
      });
    }
  } catch {}
  return disks;
}

function readAgentTotals() {
  try {
    const text = readFileSync('/sys/fs/cgroup/io.stat', 'utf8');
    const sum = (key) =>
      [...text.matchAll(new RegExp(`${key}=(\\d+)`, 'g'))].reduce(
        (total, match) => total + Number(match[1]),
        0
      );
    return { read: sum('rbytes'), write: sum('wbytes') };
  } catch {
    return null;
  }
}

function report() {
  const seconds = (Date.now() - startedAt) / 1000;
  const rate = (bytes) => `${(bytes / MB / seconds).toFixed(1)}MB/s`;
  const lines = [];
  for (const [name, now] of readDisks()) {
    const before = firstDisks.get(name);
    if (!before || now.operations === before.operations) continue;
    const operations = now.operations - before.operations;
    lines.push(
      `[disk] machine ${name} busy=${((now.busyMs - before.busyMs) / seconds / 10).toFixed(1)}%` +
        ` read=${rate(now.read - before.read)} write=${rate(now.write - before.write)}` +
        ` iops=${(operations / seconds).toFixed(0)}` +
        ` await=${((now.waitMs - before.waitMs) / operations).toFixed(1)}ms`
    );
  }
  const agent = readAgentTotals();
  lines.push(
    agent && firstAgent
      ? `[disk] agent read=${rate(agent.read - firstAgent.read)} write=${rate(agent.write - firstAgent.write)}`
      : '[disk] agent unavailable'
  );
  const programs = [...usage].filter(([, u]) => u.read || u.write || u.waiting);
  programs.sort(
    ([, a], [, b]) =>
      b.waiting - a.waiting || b.read + b.write - a.read - a.write
  );
  for (const [name, u] of programs.slice(0, 15)) {
    lines.push(
      `[disk] program ${name} read=${(u.read / MB).toFixed(0)}MB write=${(u.write / MB).toFixed(0)}MB` +
        ` waiting=${(u.waiting / samples).toFixed(2)}`
    );
  }
  return lines;
}
