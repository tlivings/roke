import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simulate } from './simulation.fixtures.js';
import { scheduleOf } from './simulation-schedule.fixtures.js';

const DEFAULT_SEEDS = 60;
const PER_SEED_TIMEOUT_MS = 30_000;

/** `SIMULATION_SEED` reruns one seed; `SIMULATION_SEEDS` runs that many, from 1. */
const only = process.env.SIMULATION_SEED;
const count = Number(process.env.SIMULATION_SEEDS ?? DEFAULT_SEEDS);
const seeds = only === undefined ? Array.from({ length: count }, (_, index) => index + 1) : [Number(only)];

const root = mkdtempSync(join(tmpdir(), 'simulation-'));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('a host through crashes, rivals, handoffs and lost nodes', () => {
  test.each(seeds)('seed %i keeps every invariant', async (seed) => {
    await simulate(root, scheduleOf(seed));
  }, PER_SEED_TIMEOUT_MS);

  test('a seed runs the same way twice', async () => {
    const [seed] = seeds;
    const first = await simulate(join(root, 'first'), scheduleOf(seed!));

    expect(await simulate(join(root, 'second'), scheduleOf(seed!))).toEqual([...first]);
  }, PER_SEED_TIMEOUT_MS);
});
