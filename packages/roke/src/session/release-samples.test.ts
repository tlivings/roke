import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHost } from '../host/index.js';
import { asModel, createExecutable, openHarness, SESSION_RECORD_VERSION, SLOT_SCHEMA_VERSION, sqliteStore } from '../index.js';
import { dumpSlot, restoreSlot, SAMPLE_OWNER, SAMPLE_SLOT_FILE, sampleHost } from './release-samples.fixtures.js';
import type { ReleaseSample, SampleKernel } from './release-samples.fixtures.js';

const SAMPLES = join(import.meta.dir, 'release-samples');
const kernel: SampleKernel = { asModel, createExecutable, openHarness, sqliteStore, createHost };
const samples = readdirSync(SAMPLES).map((file): [string, ReleaseSample] => {
  const sample = JSON.parse(readFileSync(join(SAMPLES, file), 'utf8')) as ReleaseSample;

  return [sample.release, sample];
});

function recordVersionOf(sample: ReleaseSample): number {
  return (JSON.parse(sample.rows.records![0]!.stored as string) as { v: number }).v;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'release-samples-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function freshSlot(): Promise<string> {
  const freshDir = join(dir, 'fresh');
  const { host } = await sampleHost(kernel, freshDir);
  const sessionId = await host.create({ ownerId: SAMPLE_OWNER });

  await host.send(sessionId, { input: 'first' }).result;
  await host.close();

  return join(freshDir, SAMPLE_SLOT_FILE);
}

test('the current package version has a sample', () => {
  const { version } = JSON.parse(readFileSync(join(import.meta.dir, '../../package.json'), 'utf8')) as { version: string };

  if (!existsSync(join(SAMPLES, `${version}.json`))) {
    throw new Error(`No release sample for ${version}: run \`bun scripts/session-sample.ts\` and commit packages/roke/src/session/release-samples/${version}.json`);
  }
});

test('a dumped slot restores to the same dump', async () => {
  const dump = dumpSlot(await freshSlot());
  const restored = join(dir, SAMPLE_SLOT_FILE);

  restoreSlot(dump, restored);

  expect(dump.rows.records!.length).toBeGreaterThan(0);
  expect(dumpSlot(restored)).toEqual(dump);
});

describe.each(samples)('a session written by %s', (release, sample) => {
  const readable = sample.slotSchemaVersion === SLOT_SCHEMA_VERSION && recordVersionOf(sample) === SESSION_RECORD_VERSION;

  test.if(sample.slotSchemaVersion === SLOT_SCHEMA_VERSION)('its slot has the DDL a new slot gets', async () => {
    const { schema } = dumpSlot(await freshSlot());

    if (!Bun.deepEquals(schema, sample.schema)) {
      throw new Error(`SLOT_SCHEMA differs from release ${release} at SLOT_SCHEMA_VERSION ${SLOT_SCHEMA_VERSION}: raise SLOT_SCHEMA_VERSION (docs/storage.md, "Compatibility across releases")`);
    }
  });

  test.if(readable)('is read, folded and continued', async () => {
    restoreSlot(sample, join(dir, SAMPLE_SLOT_FILE));

    const { host, log } = await sampleHost(kernel, dir);
    const stored = await log.get(sample.sessionId);

    expect(stored).toMatchObject({ ownerId: SAMPLE_OWNER, sessionState: { calls: 1 } });
    expect(stored!.spine.map((entry) => entry.kind)).toEqual(['opening', 'decision', 'answer', 'decision']);
    expect((await log.requests(sample.sessionId)).settled.has('sample-1')).toBe(true);

    const result = await host.send(sample.sessionId, { input: 'second', requestId: 'sample-2' }).result;
    await host.close();

    expect(result).toMatchObject({ outcome: 'success', text: 'done' });

    // Reopened, the mixed log of both releases is folded cold.
    const reopened = await sampleHost(kernel, dir);
    const continued = await reopened.log.get(sample.sessionId);
    await reopened.host.close();

    expect(continued!.spine).toHaveLength(8);
    expect(continued!.sessionState).toEqual({ calls: 2 });
  });

  test.if(!readable)('is refused as another version\'s', async () => {
    restoreSlot(sample, join(dir, SAMPLE_SLOT_FILE));

    const { host, log } = await sampleHost(kernel, dir);
    const code = sample.slotSchemaVersion === SLOT_SCHEMA_VERSION ? 'RECORD_VERSION_UNSUPPORTED' : 'SLOT_SCHEMA_MISMATCH';

    await expect(log.get(sample.sessionId)).rejects.toMatchObject({ code });
    await host.close();
  });
});
