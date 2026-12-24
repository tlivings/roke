// A release sample is a slot file as JSON text: the release's own DDL and every row, so a diff
// can be reviewed and the DDL compared. `scripts/session-sample.ts` writes one with the kernel of
// the release it samples, so the kernel is an argument here and only its types are imported.
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { createHost, Host } from '../host/index.js';
import type { asModel, createExecutable, openHarness, SessionLog, SqliteStore, sqliteStore } from '../index.js';

type SampleRow = Readonly<Record<string, string | number | null>>;

export interface SlotDump {
  /** `PRAGMA user_version`. */
  readonly slotSchemaVersion: number;
  readonly pageSize: number;
  /** `sqlite_master` in creation order, without what SQLite creates itself. */
  readonly schema: readonly { readonly type: string; readonly name: string; readonly sql: string }[];
  readonly rows: Readonly<Record<string, readonly SampleRow[]>>;
}

export interface ReleaseSample extends SlotDump {
  /** The writer's version in `packages/roke/package.json`. */
  readonly release: string;
  /** Absent when the working tree wrote it: a release's sample is part of the release commit. */
  readonly commit?: string;
  readonly sessionId: string;
}

export interface SampleKernel {
  readonly asModel: typeof asModel;
  readonly createExecutable: typeof createExecutable;
  readonly openHarness: typeof openHarness;
  readonly sqliteStore: typeof sqliteStore;
  readonly createHost: typeof createHost;
}

export interface SampleHost {
  readonly host: Host<SqliteStore>;
  readonly log: SessionLog<SqliteStore>;
}

export const SAMPLE_OWNER = 'release-sample';
export const SAMPLE_SLOT_FILE = 'slot-0000.db';

/** Each turn is one action and then a finish, and the reducer counts the actions. */
export async function sampleHost(kernel: SampleKernel, dir: string): Promise<SampleHost> {
  const lookup = kernel.createExecutable({
    name: 'lookup',
    kind: 'action',
    description: 'sample action',
    schema: z.object({}),
    execute: () => 'ok',
  });
  const model = kernel.asModel<Record<string, never>, number>({
    init: () => 0,
    evolve(answers, entry) {
      if (entry.kind === 'opening') {
        return 0;
      }

      return entry.kind === 'answer' ? answers + 1 : answers;
    },
    // eslint-disable-next-line require-yield
    async *decide({ state }) {
      return state > 0 ?
        { kind: 'finish', text: 'done' } :
        { kind: 'act', actions: [{ name: 'lookup', input: {} }] };
    },
  }, { id: 'rules:sample', name: 'sample' });
  const harness = await kernel.openHarness({
    store: kernel.sqliteStore({ dir, slots: 1 }),
    model,
    executables: [lookup],
    initialSessionState: {},
    sessionReducer: (state) => ({ ...state, calls: ((state?.calls as number | undefined) ?? 0) + 1 }),
  });

  return { host: kernel.createHost({ harness }), log: harness.log };
}

function isVirtual(object: { readonly sql: string }): boolean {
  return object.sql.startsWith('CREATE VIRTUAL TABLE');
}

/** Take it with the store closed. */
export function dumpSlot(path: string): SlotDump {
  const db = new Database(path);

  try {
    const objects = db.query<{ type: string; name: string; sql: string }, []>(
      'SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid',
    ).all();
    // A virtual table makes its shadow tables itself, and refuses a second one.
    const shadowPrefixes = objects.filter(isVirtual).map(({ name }) => `${name}_`);
    const schema = objects.filter(({ name }) => !shadowPrefixes.some((prefix) => name.startsWith(prefix)));
    const rows: Record<string, SampleRow[]> = {};

    for (const object of schema) {
      if (object.type !== 'table') {
        continue;
      }

      // `text_rows` points at `entry_text` by rowid, so that rowid is data.
      rows[object.name] = db.query<SampleRow, []>(
        isVirtual(object) ? `SELECT rowid, * FROM ${object.name} ORDER BY rowid` : `SELECT * FROM ${object.name}`,
      ).all();
    }

    return {
      slotSchemaVersion: db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version,
      pageSize: db.query<{ page_size: number }, []>('PRAGMA page_size').get()!.page_size,
      schema,
      rows,
    };
  }
  finally {
    db.close();
  }
}

export function restoreSlot(dump: SlotDump, path: string): void {
  const db = new Database(path);

  try {
    db.exec(`PRAGMA page_size = ${dump.pageSize}`);

    db.transaction(() => {
      for (const { sql } of dump.schema) {
        db.exec(sql);
      }

      for (const [table, rows] of Object.entries(dump.rows)) {
        for (const row of rows) {
          const columns = Object.keys(row);

          db.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
        }
      }
    })();

    db.exec(`PRAGMA user_version = ${dump.slotSchemaVersion}`);
  }
  finally {
    db.close();
  }
}
