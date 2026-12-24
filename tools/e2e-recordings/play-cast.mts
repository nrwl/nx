// Replays an e2e recording in this terminal.
//   node tools/e2e-recordings/play-cast.mts <file.cast>
//   node tools/e2e-recordings/play-cast.mts --run <runId | Nx Cloud link> [--task <taskId>]   (fetches the task's outputs)
//   node tools/e2e-recordings/play-cast.mts   (asks for an Nx Cloud link; a run link lists its failed and retried e2e tasks)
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
import { gunzipSync } from 'node:zlib';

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
  if (run && !task && interactive) return chooseTask(run);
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
  const casts = taskRecordings(run, task);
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

// Failed and retried e2e tasks are the usual reasons to open a run.
async function chooseTask(run: string): Promise<string> {
  const e2eTasks = (query: string): string[] => {
    try {
      return cloudApi(
        `/nx-cloud/data/v1/runs/${encodeURIComponent(run)}/tasks?limit=500&${query}`
      )
        .items.map((item: { id: string }) => item.id)
        .filter((id: string) => /:e2e-(ci--|local$)/.test(id));
    } catch {
      return []; // An unfinished or unknown run; the download below reports it.
    }
  };
  const failed = e2eTasks('statuses=FAILED');
  const retried = e2eTasks('retried=true').filter((t) => !failed.includes(t));
  let tasks = [...failed, ...retried];
  const label = (t: string) =>
    `${t} ${failed.includes(t) ? '(failed)' : '(failed, then passed on retry)'}`;
  if (!tasks.length) {
    const task = await ask('Task id (e.g. e2e-nx:e2e-ci--src/misc.test.ts): ');
    const casts = taskRecordings(run, task);
    if (!casts?.length) {
      console.error(noRecordings(run, task, casts));
      process.exit(1);
    }
    return pickCast(casts);
  }
  while (tasks.length) {
    const task = tasks[await select('e2e task', tasks.map(label))];
    const casts = taskRecordings(run, task);
    if (casts?.length) return pickCast(casts);
    console.log(noRecordings(run, task, casts));
    tasks = tasks.filter((t) => t !== task);
  }
  console.error('None of the failed or retried e2e tasks have recordings.');
  process.exit(1);
}

/**
 * The final attempt's recordings from the task's outputs, plus earlier failed
 * attempts' from their logs: Nx Cloud keeps outputs only for the final attempt.
 * Runs without Nx Agents upload no outputs, so their final log is read instead.
 */
function taskRecordings(run: string, task: string): string[] | undefined {
  const taskPath = [run, task].map(encodeURIComponent).join('/tasks/');
  let final = castsFromArtifact(run, task);
  if (final === undefined) {
    const log = downloadLog(taskPath);
    if (log !== undefined) final = castsFromLog(log);
  }
  let attempts = 0;
  try {
    attempts =
      cloudApi(`/nx-cloud/data/v1/runs/${taskPath}`).priorAttempts?.length ?? 0;
  } catch {
    // Reported by the artifact download.
  }
  const earlier: string[] = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    const label = `attempt ${attempt + 1} of ${attempts + 1}, failed`;
    for (const cast of castsFromLog(downloadLog(taskPath, attempt) ?? '')) {
      const [header, ...events] = cast.split('\n');
      const parsed = JSON.parse(header);
      parsed.title = `${parsed.title ?? ''} (${label})`;
      earlier.push([JSON.stringify(parsed), ...events].join('\n'));
    }
  }
  return final === undefined && !earlier.length
    ? undefined
    : [...earlier, ...(final ?? [])];
}

/** The final attempt's log when `attempt` is omitted; undefined when the download fails. */
function downloadLog(taskPath: string, attempt?: number): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'nx-e2e-log-'));
  const query = attempt === undefined ? '' : `?attempt=${attempt}`;
  try {
    execFileSync(
      'pnpm',
      [
        'nx-cloud',
        'api',
        `/nx-cloud/data/v1/runs/${taskPath}/assets/logs${query}`,
        '-o',
        join(dir, 'logs.tar.gz'),
      ],
      { stdio: 'ignore' }
    );
    return execFileSync('tar', ['-xzOf', join(dir, 'logs.tar.gz')], {
      encoding: 'utf-8',
      maxBuffer: 512 * 1024 * 1024,
    });
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Matches the block written by embedCastForLog in e2e/utils/cast-embed.ts.
function castsFromLog(log: string): string[] {
  const text = log.replace(/\x1b\[[0-9;]*m/g, '');
  return [
    ...text.matchAll(
      /^----- BEGIN NX E2E RECORDING[^\n]*\n([A-Za-z0-9+/=\s]+?)\n----- END NX E2E RECORDING -----/gm
    ),
  ].map((m) =>
    gunzipSync(Buffer.from(m[1].replace(/\s+/g, ''), 'base64')).toString(
      'utf-8'
    )
  );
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
