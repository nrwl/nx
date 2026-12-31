/**
 * A copy of `target` that records each field read in `fields`. Each field is
 * an enumerable getter, so the copy stays cloneable, and cloning or spreading
 * it records every field.
 */
export function recordFieldReads<T extends object>(
  target: T,
  fields: Set<string>
): T {
  const recorded = {} as T;
  for (const key of Object.keys(target) as Array<keyof T & string>) {
    Object.defineProperty(recorded, key, {
      enumerable: true,
      get() {
        fields.add(key);
        return target[key];
      },
      set(value) {
        target[key] = value;
      },
    });
  }
  return recorded;
}
