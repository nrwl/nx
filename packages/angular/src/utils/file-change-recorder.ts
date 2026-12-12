import type { Tree } from '@nx/devkit/generators';
import MagicString from 'magic-string';
import type { Node } from 'typescript';

export class FileChangeRecorder {
  private mutableContent: MagicString;

  get content(): string {
    return this.mutableContent.toString();
  }

  get originalContent(): string {
    return this.mutableContent.original;
  }

  constructor(
    private readonly tree: Tree,
    private readonly filePath: string
  ) {
    this.mutableContent = this.readFileContent();
  }

  applyChanges(): void {
    this.tree.write(this.filePath, this.mutableContent.toString());
  }

  hasChanged(): boolean {
    return this.mutableContent.hasChanged();
  }

  insertLeft(index: number, content: string): void {
    this.mutableContent.appendLeft(index, content);
  }

  insertRight(index: number, content: string): void {
    this.mutableContent.appendRight(index, content);
  }

  remove(index: number, end: number): void {
    this.mutableContent.remove(index, end);
  }

  replace(node: Node, content: string): void {
    this.mutableContent.overwrite(node.getStart(), node.getEnd(), content);
  }

  setContentToFileContent(): void {
    this.mutableContent = this.readFileContent();
  }

  private readFileContent(): MagicString {
    const content = this.tree.read(this.filePath, 'utf-8');
    if (content === null) {
      throw new Error(`Cannot read the file "${this.filePath}".`);
    }
    return new MagicString(content);
  }
}
