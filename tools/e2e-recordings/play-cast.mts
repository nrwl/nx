// Replays an e2e recording in this terminal.
//   node tools/e2e-recordings/play-cast.mts <file.cast>
//   node tools/e2e-recordings/play-cast.mts --run <runId | Nx Cloud link> [--task <taskId>]   (fetches the task's outputs)
//   node tools/e2e-recordings/play-cast.mts   (asks for an Nx Cloud link)
// Options: --pick <n | part of the test name> (when there are several), --save <file.cast>, --speed <x>,
//   --idle <seconds> (shortens pauses longer than this; plays in real time by default)
// Keys while playing: space pauses and resumes, ← → seek 1s, s/d slow down/speed up, q quits.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    run: { type: 'string' },
    task: { type: 'string' },
    pick: { type: 'string' },
    save: { type: 'string' },
    speed: { type: 'string', default: '1' },
    idle: { type: 'string' },
  },
});

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const cast = await loadCast();
if (values.save) {
  writeFileSync(values.save, cast);
  console.log(`Saved ${values.save}`);
} else {
  await play(cast, Number(values.speed) || 1);
}

async function loadCast(): Promise<string> {
  if (positionals[0]) return readFileSync(positionals[0], 'utf-8');
  let { run, task } = values;
  if (!run && interactive) run = await ask('Nx Cloud run or task link: ');
  if (run) {
    const link = parseCloudLink(run);
    run = link.run;
    task ??= link.task;
  }
  if (run && !task && interactive) return chooseFailedTask(run);
  if (!run || !task) {
    const usage = readFileSync(new URL(import.meta.url), 'utf-8').split('\n');
    console.error(
      usage
        .slice(
          0,
          usage.findIndex((l) => !l.startsWith('//'))
        )
        .join('\n')
    );
    process.exit(1);
  }
  const casts = castsFromArtifact(run, task);
  if (!casts?.length) {
    console.error(noRecordings(run, task, casts));
    process.exit(1);
  }
  return pickCast(casts);
}

function noRecordings(run: string, task: string, casts?: string[]): string {
  return casts
    ? `${task} has no recordings. Passing tests keep theirs on CI only when slower than 2 minutes.`
    : `Could not download the outputs of ${task} from run ${run}. A run is only available once it finishes.`;
}

// Failed e2e tasks are the usual reason to open a run.
async function chooseFailedTask(run: string): Promise<string> {
  let failed: string[] = [];
  try {
    failed = cloudApi(
      `/nx-cloud/data/v1/runs/${encodeURIComponent(run)}/tasks?limit=500&statuses=FAILED`
    )
      .items.map((item: { id: string }) => item.id)
      .filter((id: string) => id.includes(':e2e-ci--'));
  } catch {
    // An unfinished or unknown run; the download below reports it.
  }
  if (!failed.length) {
    const task = await ask('Task id (e.g. e2e-nx:e2e-ci--src/misc.test.ts): ');
    const casts = castsFromArtifact(run, task);
    if (!casts?.length) {
      console.error(noRecordings(run, task, casts));
      process.exit(1);
    }
    return pickCast(casts);
  }
  while (failed.length) {
    const task = failed[await select('Failed e2e task', failed)];
    const casts = castsFromArtifact(run, task);
    if (casts?.length) return pickCast(casts);
    console.log(noRecordings(run, task, casts));
    failed = failed.filter((t) => t !== task);
  }
  console.error('None of the failed e2e tasks have recordings.');
  process.exit(1);
}

/** A run id, or the run (and task) in a link such as https://nx.app/runs/<id>?taskId=<task>. */
function parseCloudLink(value: string): { run: string; task?: string } {
  if (!/^https?:\/\//.test(value)) return { run: value };
  const url = new URL(value);
  const run = url.pathname.match(/\/runs\/([^/]+)/)?.[1];
  if (!run) {
    console.error(`No run id in ${value}`);
    process.exit(1);
  }
  return { run, task: url.searchParams.get('taskId') ?? undefined };
}

function cloudApi(path: string) {
  const out = execFileSync('pnpm', ['nx-cloud', 'api', path], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return JSON.parse(out.slice(out.indexOf('{')));
}

/** Arrow-key list; returns the chosen index. */
async function select(question: string, items: string[]): Promise<number> {
  const out = process.stdout;
  const width = (out.columns || 80) - 3;
  const visible = Math.min(items.length, Math.max(3, (out.rows || 24) - 2));
  let index = 0;
  let top = 0;
  const render = (first: boolean) => {
    top = Math.min(Math.max(top, index - visible + 1), index);
    let text = first ? '' : `\r\x1b[${visible + 1}A`;
    text += `\x1b[2K${question} \x1b[2m(↑ ↓, enter)\x1b[0m\r\n`;
    for (let i = top; i < top + visible; i++) {
      // The start is often a shared describe block; the end tells items apart.
      const label =
        items[i].length > width ? `…${items[i].slice(-(width - 1))}` : items[i];
      text += `\x1b[2K${i === index ? `\x1b[36m❯ ${label}\x1b[0m` : `  ${label}`}\r\n`;
    }
    out.write(text);
  };
  render(true);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      for (const [k] of chunk.toString().matchAll(/\x1b\[[A-D]|[^]/g)) {
        if (k === '\x1b[A' || k === 'k') index = Math.max(index - 1, 0);
        else if (k === '\x1b[B' || k === 'j')
          index = Math.min(index + 1, items.length - 1);
        else if (k === '\r' || k === '\n') {
          process.stdin.off('data', onData);
          process.stdin.setRawMode(false);
          return resolve(index);
        } else if (k === '\x03' || k === 'q') {
          process.stdin.setRawMode(false);
          process.exit(130);
        }
      }
      render(false);
    };
    process.stdin.on('data', onData);
  });
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

// The task's outputs hold its recordings (e2e-recording-outputs-plugin.ts);
// Nx Agents upload them for failed tasks too. Undefined when the download fails.
function castsFromArtifact(run: string, task: string): string[] | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'nx-e2e-artifact-'));
  try {
    const path = [run, task].map(encodeURIComponent).join('/tasks/');
    try {
      execFileSync(
        'pnpm',
        [
          'nx-cloud',
          'api',
          `/nx-cloud/data/v1/runs/${path}/assets/artifact`,
          '-o',
          join(dir, 'artifact.tar.gz'),
        ],
        { stdio: 'ignore' }
      );
      execFileSync('tar', ['-xzf', join(dir, 'artifact.tar.gz'), '-C', dir]);
    } catch {
      return undefined;
    }
    const outputs = join(dir, 'outputs');
    if (!existsSync(outputs)) return [];
    return readdirSync(outputs, { recursive: true, encoding: 'utf-8' })
      .filter((f) => f.endsWith('.cast'))
      .sort()
      .map((f) => readFileSync(join(outputs, f), 'utf-8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function pickCast(casts: string[]): Promise<string> {
  const titles = casts.map((c) => JSON.parse(c.split('\n')[0]).title ?? '');
  const matching = (query: string) =>
    /^\d+$/.test(query)
      ? casts[Number(query) - 1]
        ? [Number(query) - 1]
        : []
      : titles.flatMap((title, i) =>
          title.toLowerCase().includes(query.toLowerCase()) ? [i] : []
        );
  const query = values.pick;
  const matches = query ? matching(query) : titles.map((_, i) => i);
  if (matches.length === 1) return casts[matches[0]];
  if (query && matches.length === 0) {
    console.log(`No recording matches "${query}".`);
  }
  if (interactive) return casts[await select('Recording', titles)];
  console.log('Recordings:');
  (matches.length ? matches : titles.map((_, i) => i)).forEach((i) =>
    console.log(`  ${i + 1}. ${titles[i]}`)
  );
  console.log('Choose one with --pick <n or part of the test name>.');
  process.exit(query ? 1 : 0);
}

async function play(cast: string, startSpeed: number) {
  let speed = startSpeed;
  const [headerLine, ...eventLines] = cast.split('\n').filter(Boolean);
  const header = JSON.parse(headerLine);
  const idle = Number(values.idle);
  const idleLimit = idle > 0 ? idle : Infinity;

  // Each event at its playback time, i.e. with long pauses already shortened.
  let playTime = 0;
  let previous = 0;
  const events = eventLines.flatMap((line) => {
    const [time, code, data] = JSON.parse(line) as [number, string, string];
    const gap = time - previous;
    previous = time;
    playTime += Math.min(gap, idleLimit);
    return code === 'o'
      ? [{ at: playTime, data, pause: gap > idleLimit ? gap : 0 }]
      : [];
  });
  const end = playTime;

  let next = 0;
  let clock = 0;
  let paused = false;
  let atLineStart = true;
  const write = (data: string) => {
    process.stdout.write(data);
    atLineStart = data.endsWith('\n');
  };
  const restart = () => {
    process.stdout.write('\x1b[0m\x1b[2J\x1b[3J\x1b[H');
    write(
      `\x1b[2m▶ ${header.title ?? ''} (${header.width}x${header.height})\x1b[0m\r\n`
    );
    next = 0;
  };
  // A status line on the bottom row, kept out of the recording's way with a
  // scroll region. A terminal no taller than the recording can let a full-screen
  // TUI recording draw over it until the next redraw.
  const rows = process.stdout.isTTY ? process.stdout.rows : 0;
  const statusBar = rows >= 2;
  if (statusBar) process.stdout.write(`\x1b[1;${rows - 1}r`);
  const showTime = () => {
    const icon = paused ? '⏸' : '▶';
    const time = `${clockTime(clock)} / ${clockTime(end)}`;
    if (process.stdout.isTTY) {
      process.stdout.write(`\x1b]0;${icon} ${time} (${speed}×)\x07`);
    }
    if (statusBar) {
      const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
      const bar = `${icon} ${dim('←')} ${time} ${dim('→')} (${speed}×) ${dim('s/d')}   ${dim('q: quit')}`;
      process.stdout.write(
        `\x1b7\x1b[${rows};1H\x1b[0m\x1b[2K${bar}\x1b[0m\x1b8`
      );
    }
  };
  const clearStatus = () => {
    if (statusBar) {
      process.stdout.write(`\x1b7\x1b[${rows};1H\x1b[2K\x1b8\x1b[r`);
    }
  };
  const stopKeys = listenForKeys({
    togglePause: () => (paused = !paused),
    changeSpeed: (step) => {
      speed = Math.min(Math.max(speed + step, 0.25), 16);
    },
    seek: (seconds) => {
      const target = Math.min(Math.max(clock + seconds, 0), end);
      // A terminal can't undo output, so going back replays from the start.
      if (target < clock) restart();
      clock = target;
    },
    quit: () => clearStatus(),
  });

  restart();
  let last = performance.now();
  while (next < events.length) {
    while (next < events.length && events[next].at <= clock) {
      const { data, pause } = events[next++];
      if (pause) {
        // Inline, so it can smear a full-screen TUI until its next redraw.
        write(
          `${atLineStart ? '' : '\r\n'}\x1b[2m⏸ ${formatDuration(pause)} pause, shortened to ${formatDuration(idleLimit)}\x1b[0m\r\n`
        );
      }
      write(data);
    }
    showTime();
    await new Promise((r) => setTimeout(r, 50));
    const now = performance.now();
    if (!paused) clock += ((now - last) / 1000) * speed;
    last = now;
  }
  stopKeys();
  clearStatus();
  process.stdout.write('\x1b[0m\r\n\x1b[2m■ end of recording\x1b[0m\r\n');
}

function listenForKeys(handlers: {
  togglePause: () => void;
  changeSpeed: (step: number) => void;
  seek: (seconds: number) => void;
  quit: () => void;
}): () => void {
  const stop = () => {
    if (process.stdout.isTTY) process.stdout.write('\x1b]0;\x07');
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
  };
  if (!process.stdin.isTTY) return stop;
  process.stdin.setRawMode(true);
  // The prompts' readline pauses stdin when it closes; a 'data' listener alone doesn't resume it.
  process.stdin.resume();
  process.stdin.on('data', (chunk) => {
    // Keys pressed quickly can arrive together in one chunk.
    for (const [k] of chunk.toString().matchAll(/\x1b\[[A-D]|[^]/g)) {
      if (k === ' ') handlers.togglePause();
      else if (k === 's' || k === 'S') handlers.changeSpeed(-0.25);
      else if (k === 'd' || k === 'D') handlers.changeSpeed(0.25);
      else if (k === '\x1b[C') handlers.seek(1);
      else if (k === '\x1b[D') handlers.seek(-1);
      else if (k === 'q' || k === '\x03') {
        stop();
        handlers.quit();
        process.stdout.write('\x1b[0m\r\n');
        process.exit(0);
      }
    }
  });
  return stop;
}

function clockTime(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}
