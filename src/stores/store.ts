/** Keeps small JSON documents. An own store needs these two operations and nothing else. */
export interface Store {
  /** `null` when there is no document with this key. */
  load(key: string): Promise<{ value: string; version: number } | null>;
  /**
   * Writes version `expectedVersion + 1` if the stored version is `expectedVersion`; 0 means that there must be none.
   *
   * `false` when somebody else was faster. It has to be one atomic step for all processes that use the store,
   * and the document has to be durable when it returns `true`.
   */
  save(key: string, value: string, expectedVersion: number): Promise<boolean>;
}

/** For tests: every restart forgets what was sent. */
export function memoryStore(): Store {
  const documents = new Map<string, { value: string; version: number }>();
  return {
    async load(key) {
      return documents.get(key) ?? null;
    },
    async save(key, value, expectedVersion) {
      if ((documents.get(key)?.version ?? 0) !== expectedVersion) return false;
      documents.set(key, { value, version: expectedVersion + 1 });
      return true;
    },
  };
}
