// Replays an e2e recording in this terminal.
//   node e2e/utils/play-cast.mts <file.cast>
//   node e2e/utils/play-cast.mts --from-log <saved task log>
//   node e2e/utils/play-cast.mts --run <runId> --task <taskId>   (fetches the task's outputs, or its log, from Nx Cloud)
// Options: --pick <n | part of the test name> (when there are several), --save <file.cast>, --speed <x>,
//   --idle <seconds> (cap on pauses; 0 plays in real time, default from the recording)
// Keys while playing: space pauses and resumes, ← → seek 1s, q quits.
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'from-log': { type: 'string' },
    run: { type: 'string' },
    task: { type: 'string' },
    pick: { type: 'string' },
    save: { type: 'string' },
    speed: { type: 'string', default: '1' },
    idle: { type: 'string' },
  },
});

const cast = loadCast();
if (values.save) {
  writeFileSync(values.save, cast);
  console.log(`Saved ${values.save}`);
} else {
  await play(cast, Number(values.speed) || 1);
}

function loadCast(): string {
  if (positionals[0]) return readFileSync(positionals[0], 'utf-8');
  if (values['from-log']) {
    return pickCast(castsFromLog(readFileSync(values['from-log'], 'utf-8')));
  }
  if (values.run && values.task) {
    const casts = castsFromArtifact();
    return pickCast(casts.length ? casts : castsFromLog(fetchTaskLog()));
  }
  console.error(
    readFileSync(new URL(import.meta.url), 'utf-8')
      .split('\n')
      .slice(0, 6)
      .join('\n')
  );
  process.exit(1);
}

function fetchTaskLog(): string {
  const query = `task=${encodeURIComponent(`${values.run}:${values.task}`)}`;
  const response = execFileSync(
    'pnpm',
    ['nx-cloud', 'api', `/nx-cloud/data/batch/v0/task-logs?${query}`],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const item = JSON.parse(response.slice(response.indexOf('{'))).items[0];
  if (!item?.url) {
    console.error(`No log for ${values.task}: ${item?.error?.message}`);
    console.error('A run is only available once it finishes.');
    process.exit(1);
  }
  return execFileSync('sh', ['-c', 'curl -sf "$0" | tar -xzO', item.url], {
    encoding: 'utf-8',
    maxBuffer: 512 * 1024 * 1024,
  });
}

// The task's outputs hold its recordings (e2e-recording-outputs-plugin.ts);
// Nx Agents upload them for failed tasks too. Empty when there are none.
function castsFromArtifact(): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'nx-e2e-artifact-'));
  try {
    const path = [values.run, values.task]
      .map(encodeURIComponent)
      .join('/tasks/');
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
    return readdirSync(join(dir, 'outputs'), {
      recursive: true,
      encoding: 'utf-8',
    })
      .filter((f) => f.endsWith('.cast'))
      .sort()
      .map((f) => readFileSync(join(dir, 'outputs', f), 'utf-8'));
  } catch {
    return [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Matches the block written by embedCastForLog in cast-embed.ts.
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

function pickCast(blocks: string[]): string {
  if (blocks.length === 0) {
    console.error('No e2e recordings found.');
    process.exit(1);
  }
  const titles = blocks.map((b) => JSON.parse(b.split('\n')[0]).title ?? '');
  const query = values.pick;
  let matches = blocks.map((_, i) => i);
  if (query && /^\d+$/.test(query)) {
    matches = blocks[Number(query) - 1] ? [Number(query) - 1] : [];
  } else if (query) {
    matches = matches.filter((i) =>
      titles[i].toLowerCase().includes(query.toLowerCase())
    );
  }
  if (matches.length !== 1) {
    console.log(
      query && matches.length === 0
        ? `No recording matches "${query}". Recordings:`
        : 'Recordings (choose one with --pick <n or part of the test name>):'
    );
    (matches.length ? matches : blocks.map((_, i) => i)).forEach((i) =>
      console.log(`  ${i + 1}. ${titles[i]}`)
    );
    process.exit(query ? 1 : 0);
  }
  return blocks[matches[0]];
}

async function play(cast: string, speed: number) {
  const [headerLine, ...eventLines] = cast.split('\n').filter(Boolean);
  const header = JSON.parse(headerLine);
  const idle =
    values.idle === undefined ? header.idle_time_limit : Number(values.idle);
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
  // scroll region. Needs a row below the recording's own height.
  const rows = process.stdout.isTTY ? process.stdout.rows : 0;
  const statusBar = rows > header.height;
  if (statusBar) process.stdout.write(`\x1b[1;${rows - 1}r`);
  const showTime = () => {
    const status = `${paused ? '⏸ paused' : '▶ playing'}  ${clockTime(clock)} / ${clockTime(end)}`;
    if (process.stdout.isTTY) process.stdout.write(`\x1b]0;${status}\x07`);
    if (statusBar) {
      process.stdout.write(
        `\x1b7\x1b[${rows};1H\x1b[0m\x1b[2K\x1b[7m ${status} \x1b[0m\x1b[2m  space pause · ← → seek 1s · q quit\x1b[0m\x1b8`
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
  process.stdin.on('data', (chunk) => {
    // Keys pressed quickly can arrive together in one chunk.
    for (const [k] of chunk.toString().matchAll(/\x1b\[[A-D]|[^]/g)) {
      if (k === ' ') handlers.togglePause();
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
