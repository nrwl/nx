import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { expandFilesInput, WorkspaceContext } from '../index';

// Callers built against Nx before 24.2, such as Nx Console and the Nx Cloud
// client, still use these shapes.
describe('pre-24.2 native signatures', () => {
  let workspace: string;
  let dataDir: string;
  let context: WorkspaceContext | undefined;

  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'nx-ctx-legacy-')));
    dataDir = mkdtempSync(join(tmpdir(), 'nx-ctx-legacy-data-'));
    write('.gitignore', 'dist\n');
    write('a.ts', 'v0');
    write('dist/out.js', '');
  });

  afterEach(() => {
    context?.stopWatching();
    context = undefined;
    rmSync(workspace, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  function write(file: string, content: string) {
    const path = join(workspace, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }

  it('takes options as the third constructor argument', () => {
    context = new WorkspaceContext(workspace, dataDir, { watch: true });
    context.allFileData();

    writeFileSync(join(workspace, 'a.ts'), 'v1');
    const batch = context.settle();

    const written = [...batch.createdFiles, ...batch.updatedFiles];
    expect(written.map((f) => f.file)).toEqual(['a.ts']);
  });

  it('still exports a free expandFilesInput', () => {
    context = new WorkspaceContext(workspace, dataDir);

    expect(expandFilesInput(workspace, ['dist/**'])).toEqual(['dist/out.js']);
    expect(expandFilesInput(workspace, ['dist/**'])).toEqual(
      context.expandFilesInput(['dist/**'])
    );
  });
});
