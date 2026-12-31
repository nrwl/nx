declare module '@zkochan/js-yaml' {
  export function dump(obj: unknown): string;
  export function load(str: string): unknown;
}
