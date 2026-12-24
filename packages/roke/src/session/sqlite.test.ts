import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from './sqlite.js';

const NORMAL = 1;
const FULL = 2;

const root = mkdtempSync(join(tmpdir(), 'sqlite-'));

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the sync level a commit runs at', () => {
  let db: Database;

  function synchronous(): number {
    return db.getOnce<{ synchronous: number }>('PRAGMA synchronous')!.synchronous;
  }

  beforeEach(() => {
    db = new Database(join(mkdtempSync(join(root, 'db-')), 'file.db'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; CREATE TABLE t (id INTEGER PRIMARY KEY)');
  });

  afterEach(() => db.close());

  test('a transaction commits at FULL unless it is relaxed', () => {
    expect(db.inTransaction(synchronous)).toBe(FULL);
  });

  test('a relaxed transaction commits at NORMAL and leaves FULL behind it, each time', () => {
    for (let id = 1; id <= 3; ++id) {
      const during = db.inTransaction(() => {
        db.runOnce('INSERT INTO t (id) VALUES (?)', id);

        return synchronous();
      }, { relaxed: true });

      expect(during).toBe(NORMAL);
      expect(synchronous()).toBe(FULL);
    }

    expect(db.getOnce<{ count: number }>('SELECT COUNT(*) AS count FROM t')).toEqual({ count: 3 });
  });

  test('a relaxed transaction that throws rolls back and leaves FULL behind it', () => {
    expect(() => db.inTransaction(() => {
      db.runOnce('INSERT INTO t (id) VALUES (1)');
      throw new Error('refused');
    }, { relaxed: true })).toThrow('refused');

    expect(synchronous()).toBe(FULL);
    expect(db.getOnce<{ count: number }>('SELECT COUNT(*) AS count FROM t')).toEqual({ count: 0 });
  });

  test('relaxed runs one statement at NORMAL and leaves FULL behind it', () => {
    expect(db.relaxed(synchronous)).toBe(NORMAL);
    expect(synchronous()).toBe(FULL);
  });

  test('a relaxed transaction nested in a durable one commits with it, at FULL', () => {
    expect(db.inTransaction(() => db.inTransaction(synchronous, { relaxed: true }))).toBe(FULL);
  });
});
