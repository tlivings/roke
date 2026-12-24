import type { AppendRequest, RecordStore, SessionRead } from '../core/index.js';

export interface Rewindable<S extends RecordStore> {
  readonly store: S;
  /** From now until its next append, reads of the session say `rewound`, as after a restore from an image older than its last write. */
  rewind(sessionId: string): void;
}

/** `inner`, with the one thing a restore adds: a mark per session that its next committed append clears. */
export function rewindable<S extends RecordStore>(inner: S): Rewindable<S> {
  const marked = new Set<string>();

  async function read(sessionId: string): Promise<SessionRead | undefined> {
    const found = await inner.read(sessionId);

    return found && marked.has(sessionId) ? { ...found, rewound: true } : found;
  }

  async function append(sessionId: string, request: AppendRequest): ReturnType<RecordStore['append']> {
    const appended = await inner.append(sessionId, request);
    marked.delete(sessionId);

    return appended;
  }

  const store = new Proxy(inner, {
    get(target, key) {
      if (key === 'read') {
        return read;
      }

      if (key === 'append') {
        return append;
      }

      const value: unknown = Reflect.get(target, key, target);

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return { store, rewind: (sessionId) => void marked.add(sessionId) };
}
