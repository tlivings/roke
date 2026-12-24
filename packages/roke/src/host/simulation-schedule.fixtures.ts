// What the simulator does, drawn whole from one seed before anything runs, so a schedule can be
// printed, compared and rerun by its seed alone.
import type { CommitPolicy } from '../session/index.js';

export const ACTION_NAMES = ['charge', 'lookup', 'transfer'] as const;

/** `charge` is not idempotent, `lookup` is, and `transfer` is not and pauses for approval first. */
export type ActionName = (typeof ACTION_NAMES)[number];

export type Phase = 'before' | 'after';

export type Operation =
  | { readonly kind: 'send'; readonly session: number; readonly deliver: 'queue' | 'steer'; readonly rounds: readonly (readonly ActionName[])[] }
  /** Sends an earlier request again, id and all. */
  | { readonly kind: 'duplicate'; readonly pick: number }
  | { readonly kind: 'resume'; readonly session: number; readonly approve: boolean }
  | { readonly kind: 'stop'; readonly session: number }
  /** Lets one waiting model call or action through per pick. */
  | { readonly kind: 'run'; readonly picks: readonly number[] }
  | { readonly kind: 'evict' }
  | { readonly kind: 'image' }
  | { readonly kind: 'crash' }
  /** Dies around the `commit`-th append from here. */
  | { readonly kind: 'crash at commit'; readonly commit: number; readonly phase: Phase; readonly picks: readonly number[] }
  /** Dies around the image's own put (1) or its pointer's (2). */
  | { readonly kind: 'crash while imaging'; readonly put: number; readonly phase: Phase }
  /** A second host takes over while the first still runs: on its own slot handle, or sharing the store. */
  | { readonly kind: 'rival'; readonly over: 'slot' | 'session' }
  /** Hands the slot to a node with an empty directory. Undrained, the close interrupts what is running. */
  | { readonly kind: 'move'; readonly by: 'close' | 'release'; readonly drain: boolean }
  /** Closes as a move does, then a new process opens the same disk. */
  | { readonly kind: 'restart'; readonly drain: boolean }
  /** The disk goes with the process: the next node has only the last image. */
  | { readonly kind: 'lose node' };

export interface Schedule {
  readonly seed: number;
  readonly commit: CommitPolicy;
  readonly operations: readonly Operation[];
}

const SESSION_COUNT = 2;

/** mulberry32, as in `loop/bounds.test.ts`: small, seeded, and the same sequence on every runtime. */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;

  return function () {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POLICIES: readonly CommitPolicy[] = [{ at: 'step' }, { at: 'turn' }, { at: 'turn', checkpointEveryRounds: 1 }, { at: 'turn', checkpointEveryRounds: 2 }];

/** How often each kind is drawn. Sends and runs dominate, or a schedule would have nothing to interrupt. */
const WEIGHTS: Readonly<Record<Operation['kind'], number>> = {
  'send': 6,
  'duplicate': 2,
  'resume': 2,
  'stop': 1,
  'run': 8,
  'evict': 1,
  'image': 2,
  'crash': 1,
  'crash at commit': 2,
  'crash while imaging': 0.5,
  'rival': 1,
  'move': 0.7,
  'restart': 0.7,
  'lose node': 0.7,
};

const ALWAYS: ReadonlySet<Operation['kind']> = new Set(['send', 'run']);
const MIN_OPERATIONS = 8;
const MAX_OPERATIONS = 22;
const PICK_RANGE = 1_000;

export function scheduleOf(seed: number): Schedule {
  const random = randomFrom(seed);

  function int(min: number, max: number): number {
    return min + Math.floor(random() * (max - min + 1));
  }

  function chance(probability: number): boolean {
    return random() < probability;
  }

  function picks(max: number): number[] {
    return Array.from({ length: int(1, max) }, () => int(0, PICK_RANGE));
  }

  function round(): ActionName[] {
    return chance(0.15) ? ['transfer'] : Array.from({ length: int(1, 3) }, () => (chance(0.6) ? 'charge' : 'lookup'));
  }

  function phase(): Phase {
    return chance(0.5) ? 'before' : 'after';
  }

  function session(): number {
    return int(0, SESSION_COUNT - 1);
  }

  function operation(kind: Operation['kind']): Operation {
    switch (kind) {
      case 'send':
        return { kind, session: session(), deliver: chance(0.25) ? 'steer' : 'queue', rounds: Array.from({ length: int(1, 3) }, round) };
      case 'duplicate':
        return { kind, pick: int(0, PICK_RANGE) };
      case 'resume':
        return { kind, session: session(), approve: chance(0.7) };
      case 'stop':
        return { kind, session: session() };
      case 'run':
        return { kind, picks: picks(8) };
      case 'crash at commit':
        return { kind, commit: int(1, 6), phase: phase(), picks: picks(12) };
      case 'crash while imaging':
        return { kind, put: int(1, 2), phase: phase() };
      case 'rival':
        return { kind, over: chance(0.5) ? 'slot' : 'session' };
      case 'move':
        return { kind, by: chance(0.5) ? 'close' : 'release', drain: chance(0.7) };
      case 'restart':
        return { kind, drain: chance(0.7) };
      case 'evict':
      case 'image':
      case 'crash':
      case 'lose node':
        return { kind };
    }
  }

  const commit = POLICIES[int(0, POLICIES.length - 1)]!;
  // Each seed leaves some kinds out, so some schedules are all one trouble instead of a little of each.
  const kinds = (Object.keys(WEIGHTS) as Operation['kind'][]).filter((kind) => ALWAYS.has(kind) || chance(0.6));
  const total = kinds.reduce((sum, kind) => sum + WEIGHTS[kind], 0);

  function drawnKind(): Operation['kind'] {
    let left = random() * total;

    return kinds.find((kind) => {
      left -= WEIGHTS[kind];

      return left < 0;
    }) ?? 'run';
  }

  return { seed, commit, operations: [operation('send'), ...Array.from({ length: int(MIN_OPERATIONS, MAX_OPERATIONS) }, () => operation(drawnKind()))] };
}
