import { Terminal } from '@xterm/headless';
import { dots } from 'cli-spinners';
import { once } from 'events';
import { PassThrough } from 'stream';
import { stripVTControlCharacters } from 'util';
import { Spinner } from './spinner';

vi.mock('./is-ci', () => ({ isCI: () => false }));

describe('Spinner', () => {
  let writes: string[];
  let originalIsTTY: boolean;
  let originalColumns: number;

  beforeEach(() => {
    writes = [];
    originalIsTTY = process.stderr.isTTY;
    originalColumns = process.stderr.columns;
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    process.stderr.isTTY = originalIsTTY;
    process.stderr.columns = originalColumns;
    vi.restoreAllMocks();
  });

  const output = () => stripVTControlCharacters(writes.join(''));

  // The rows a terminal shows after every write so far, with frames as `*`.
  const screen = async () => {
    const term = new Terminal({
      cols: 80,
      rows: 24,
      convertEol: true,
      allowProposedApi: true,
    });
    await new Promise<void>((resolve) => term.write(writes.join(''), resolve));
    const buffer = term.buffer.active;
    const rows: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      rows.push(buffer.getLine(i)?.translateToString(true) ?? '');
    }
    term.dispose();
    while (rows.length && !rows[rows.length - 1]) {
      rows.pop();
    }
    return rows.map((row) => row.replace(/[\u2800-\u28FF]/g, '*'));
  };

  describe('without a TTY', () => {
    beforeEach(() => {
      process.stderr.isTTY = false;
    });

    it('prints start, succeed, and fail as plain lines', () => {
      const spinner = new Spinner('Cloning').start();
      spinner.succeed('Cloned');
      spinner.start('Merging').fail('Merge failed');

      expect(spinner.isSpinning).toBe(false);
      expect(output()).toMatchInlineSnapshot(`
        "- Cloning
        ✔ Cloned
        - Merging
        ✖ Merge failed
        "
      `);
    });

    it('persists the current text when succeed has no text', () => {
      new Spinner('Opening Nx Cloud').start().succeed();

      expect(output()).toContain('✔ Opening Nx Cloud\n');
    });

    it('does not wrap write', () => {
      const write = process.stderr.write;
      new Spinner('Cloning').start();

      expect(process.stderr.write).toBe(write);
    });
  });

  describe('with a TTY', () => {
    beforeEach(() => {
      process.stderr.isTTY = true;
      process.stderr.columns = 10;
    });

    it('renders a frame and clears it on stop', () => {
      const spinner = new Spinner('Working').start();
      expect(spinner.isSpinning).toBe(true);
      expect(output()).toBe('⠋ Working');

      writes = [];
      spinner.stop();

      expect(spinner.isSpinning).toBe(false);
      expect(writes.join('')).toContain('\u001B[0K');
    });

    it('clears every wrapped row of long text', () => {
      const spinner = new Spinner('a'.repeat(25)).start();

      writes = [];
      spinner.stop();

      // "⠋ " plus 25 chars is 27 columns, which wraps to 3 rows at width 10.
      const cursorUps = writes.filter((w) => w === '\u001B[1A');
      expect(cursorUps).toHaveLength(2);
    });

    it('prints the prefix before the frame and the persisted line', () => {
      const spinner = new Spinner('Graph');
      spinner.prefixText = '[nx]';
      spinner.start().succeed('Graph ready');

      expect(output()).toContain('[nx] ⠋ Graph');
      expect(output()).toContain('[nx] ✔ Graph ready\n');
    });
  });

  describe('with other output while spinning', () => {
    let originalStdoutIsTTY: boolean;

    beforeEach(() => {
      vi.useFakeTimers({
        toFake: [
          'setInterval',
          'clearInterval',
          'setImmediate',
          'clearImmediate',
        ],
      });
      process.stderr.isTTY = true;
      process.stderr.columns = 80;
      originalStdoutIsTTY = process.stdout.isTTY;
      process.stdout.isTTY = false;
    });

    afterEach(() => {
      process.stdout.isTTY = originalStdoutIsTTY;
      vi.useRealTimers();
    });

    it('keeps other output and leaves no stale frame', async () => {
      const spinner = new Spinner('Creating graph\n  - plugin-a').start();
      process.stderr.write(
        '(node:1) Warning: one\n(Use node --trace-warnings)\n'
      );
      vi.advanceTimersByTime(0);

      expect(await screen()).toEqual([
        '(node:1) Warning: one',
        '(Use node --trace-warnings)',
        '* Creating graph',
        '  - plugin-a',
      ]);

      spinner.text = 'Creating graph\n  - plugin-b';
      vi.advanceTimersByTime(dots.interval);

      expect(await screen()).toEqual([
        '(node:1) Warning: one',
        '(Use node --trace-warnings)',
        '* Creating graph',
        '  - plugin-b',
      ]);

      spinner.stop();

      expect(await screen()).toEqual([
        '(node:1) Warning: one',
        '(Use node --trace-warnings)',
      ]);
    });

    it('keeps output piped from another stream', async () => {
      const spinner = new Spinner('Working').start();
      const source = new PassThrough();
      source.pipe(process.stderr);
      source.end('from a worker\n');
      await once(source, 'end');
      vi.advanceTimersByTime(0);

      expect(await screen()).toEqual(['from a worker', '* Working']);
      spinner.stop();
    });

    it('waits for a partial line to end before drawing a frame', async () => {
      const spinner = new Spinner('Working').start();
      process.stderr.write('Downloading');
      vi.advanceTimersByTime(dots.interval * 3);

      expect(await screen()).toEqual(['Downloading']);

      process.stderr.write(Buffer.from('... done\n'));
      vi.advanceTimersByTime(0);

      expect(await screen()).toEqual(['Downloading... done', '* Working']);
      spinner.stop();
    });

    it('starts the persisted line on a new line after a partial line', async () => {
      const spinner = new Spinner('Working').start();
      process.stderr.write('Downloading');
      spinner.succeed('Done');

      expect(await screen()).toEqual(['Downloading', '✔ Done']);
    });

    it('redraws once after a burst of writes', () => {
      const spinner = new Spinner('Working').start();
      for (let i = 0; i < 50; i++) {
        process.stderr.write(`line ${i}\n`);
      }
      vi.advanceTimersByTime(0);

      expect(writes.filter((w) => w.includes('Working'))).toHaveLength(2);
      spinner.stop();
    });

    it('clears the frame for stdout writes when stdout is a TTY', async () => {
      process.stdout.isTTY = true;
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });
      const spinner = new Spinner('Working').start();
      process.stdout.write('result\n');
      vi.advanceTimersByTime(0);

      expect(await screen()).toEqual(['result', '* Working']);
      spinner.stop();
    });

    it('leaves stdout alone when it is not a TTY', () => {
      const write = process.stdout.write;
      const spinner = new Spinner('Working').start();

      expect(process.stdout.write).toBe(write);
      spinner.stop();
    });

    it('restores write on stop', () => {
      const write = process.stderr.write;
      const spinner = new Spinner('Working').start();

      expect(process.stderr.write).not.toBe(write);

      spinner.stop();

      expect(process.stderr.write).toBe(write);
    });

    it('keeps a write patched on top of its own after stop', () => {
      const spinner = new Spinner('Working').start();
      const wrapper = process.stderr.write;
      const layered = vi.fn(() => true);
      process.stderr.write = layered;
      spinner.stop();

      expect(process.stderr.write).toBe(layered);

      writes = [];
      wrapper.call(process.stderr, 'after\n');

      expect(writes).toEqual(['after\n']);
    });
  });
});
