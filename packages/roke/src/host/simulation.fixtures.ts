// A whole-system simulator: a real host, harness and `sqliteStore` over slot files and
// `MemoryBlobs`, driven through one seed's schedule and checked against what the kernel promises.
// A process dies by being cut off from its store, its blobs and the outside world at a chosen
// moment, as `crash-matrix.test.ts` does at a commit, and its successor opens the same directory.
// A lost node's successor opens an empty one and restores the last image.
//
// Nothing runs on its own: each model call waits at a gate, each action body waits before its
// effect and after it, and only the schedule lets one through, so a seed gives one interleaving.
// The one clock that matters is `CLOSE_TIMEOUT_MS`, which ends a close that is not let drain.
//
// Effects land in a ledger outside the store, which no crash or restore rewinds: it is what the
// outside world saw.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CoreErrors, parseSessionRecord } from '../core/index.js';
import type { Decision, Executable, ExecutionContext, JsonObject, JsonValue, Model, ModelAsk, SessionRecord, SpineEntry, TurnResult } from '../core/index.js';
import { openHarness } from '../harness/index.js';
import type { Harness } from '../harness/index.js';
import { asModel, createExecutable } from '../runtime/index.js';
import type { FoldResult } from '../runtime/index.js';
import { MemoryBlobs, SessionLog, sqliteStore } from '../session/index.js';
import type { Blobs, SqliteStore } from '../session/index.js';
import { createHost } from './host.js';
import type { Host, Turn } from './host.js';
import type { TurnInput } from './turn.js';
import { ACTION_NAMES } from './simulation-schedule.fixtures.js';
import type { ActionName, Operation, Phase, Schedule } from './simulation-schedule.fixtures.js';

const OWNER = 'u1';
const CLOSE_TIMEOUT_MS = 60;
const TURN_LIMIT_MS = 600_000;
/** No schedule holds work for half of it: one that needs more is stuck. */
const MAX_GRANTS = 2_000;
/** Event-loop turns with nothing new before the system counts as waiting on the schedule. */
const QUIET_TURNS = 3;

/** What a live host answers when it did not settle the request: another process owns it, or this one is going away. */
const UNSETTLED_CODES: ReadonlySet<string> = new Set([
  CoreErrors.HOST_CLOSED.code,
  CoreErrors.HARNESS_CLOSED.code,
  CoreErrors.SESSION_FENCED.code,
  CoreErrors.SESSION_BUSY.code,
]);

class InvariantBroken extends Error {
  readonly expected: unknown;
  readonly actual: unknown;

  constructor(invariant: string, expected: unknown, actual: unknown) {
    super(invariant);
    this.name = 'InvariantBroken';
    this.expected = expected;
    this.actual = actual;
  }
}

function holds(invariant: string, expected: unknown, actual: unknown): void {
  if (!Bun.deepEquals(actual, expected)) {
    throw new InvariantBroken(invariant, expected, actual);
  }
}

interface Effect {
  readonly key: string;
  readonly action: ActionName;
  readonly actionId: string;
}

interface Request {
  readonly requestId: string;
  readonly session: number;
  readonly input: TurnInput;
  /** A live host said the log holds it. Losing the node takes the word back. */
  acknowledged: boolean;
  readonly answers: { readonly outcome: TurnResult['outcome']; readonly text: string }[];
}

/** Whether a process is alive, and the write it dies around. */
interface Life {
  readonly name: string;
  alive: boolean;
  doom: { readonly at: 'append' | 'put'; left: number; readonly phase: Phase } | undefined;
  /** The host's own image of a slot it restored. */
  imaging: Promise<unknown>;
}

interface Process {
  readonly life: Life;
  readonly raw: SqliteStore;
  readonly harness: Harness<SqliteStore>;
  readonly host: Host<SqliteStore>;
}

interface Waiting {
  readonly life: Life;
  readonly label: string;
  readonly pass: () => void;
  readonly fail: (reason: unknown) => void;
}

const inputSchema = z.object({ request: z.string(), rounds: z.array(z.array(z.enum(ACTION_NAMES))) });

interface PlannedAction {
  readonly name: ActionName;
  readonly key: string;
}

interface Plan {
  readonly request: string;
  readonly seen: readonly string[];
  readonly rounds: readonly (readonly PlannedAction[])[];
}

/**
 * The scripted rule: it decides each round of a request once, and leaves a call answered as
 * unknown alone. So an effect that happens twice was repeated by the kernel, not by the model.
 */
function follow(plan: Plan, entry: SpineEntry): Plan {
  if (entry.kind === 'decision') {
    return { ...plan, rounds: plan.rounds.slice(1) };
  }

  if (entry.kind !== 'opening') {
    return plan;
  }

  const { request, rounds } = inputSchema.parse(entry.input);

  // A replayed attempt opens again under the request it continues.
  if (plan.seen.includes(request)) {
    return plan;
  }

  const opened = rounds.map((round, r) => round.map((name, i) => ({ name, key: `${request}/${r}/${i}` })));

  return { request, seen: [...plan.seen, request], rounds: entry.steer ? [...plan.rounds, ...opened] : opened };
}

function requestOf(effect: Effect): string {
  return effect.key.split('/')[0]!;
}

function repeated(keys: readonly string[]): string[] {
  return [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))];
}

function dead(life: Life): Error {
  return new Error(`${life.name} is dead`);
}

function requireAlive(life: Life): void {
  if (!life.alive) {
    throw dead(life);
  }
}

function eventLoopTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** Lookups and subscriptions: they write nothing, so a dead process may make them. */
const LOCAL_CALLS: ReadonlySet<string | symbol> = new Set(['slotOf', 'slotForOwner', 'observe']);

class World {
  readonly trace: string[] = [];
  private readonly blobs = new MemoryBlobs();
  private readonly ledger: Effect[] = [];
  private readonly requests = new Map<string, Request>();
  /** By the schedule's session number. An id is derived from its owner and handle, so every process gives the same one. */
  private readonly sessionIds = new Map<number, string>();
  /** Requests a lost node's last image never saw: outside the per-request guarantee, since sending one again admits it anew. */
  private readonly unknowable = new Set<string>();
  /** Requests a lost node's last image showed as pending: each is settled as unknown, and never run again. */
  private readonly uncertain = new Set<string>();
  private readonly processes = new Set<Process>();
  private readonly broken: InvariantBroken[] = [];
  private readonly root: string;
  private readonly schedule: Schedule;
  private waiting: Waiting[] = [];
  private activity = 0;
  private directories = 0;
  private started = 0;
  private dir: string;
  private current!: Process;

  constructor(root: string, schedule: Schedule) {
    this.root = root;
    this.schedule = schedule;
    this.dir = this.newDirectory('node');
  }

  async run(): Promise<void> {
    try {
      await this.serve();

      for (const [index, operation] of this.schedule.operations.entries()) {
        this.trace.push(`${String(index + 1).padStart(4)}. ${JSON.stringify(operation)}`);
        await this.perform(operation);
        await this.quiet();
        await this.check();
      }

      this.trace.push(' end. every turn finishes; then one more crash, recovery, and every turn finishes');
      await this.drain();
      await this.check();
      this.killAll();
      await this.serve();
      await this.drain();
      await this.check();
      await this.checkLog();
    }
    finally {
      this.killAll();
    }
  }

  private newDirectory(role: string): string {
    this.directories += 1;
    const dir = join(this.root, `seed-${this.schedule.seed}-${role}-${this.directories}`);
    mkdirSync(dir, { recursive: true });

    return dir;
  }

  private note(line: string): void {
    this.activity += 1;
    this.trace.push(`        ${line}`);
  }

  private broke(invariant: string, expected: unknown, actual: unknown): void {
    this.broken.push(new InvariantBroken(invariant, expected, actual));
  }

  /** Until everything alive waits at a gate or has nothing to do. */
  private async quiet(): Promise<void> {
    let seen = this.activity;
    let still = 0;

    while (still < QUIET_TURNS) {
      await eventLoopTurn();
      still = this.activity === seen ? still + 1 : 0;
      seen = this.activity;
    }
  }

  private gate(life: Life, label: string, signal: AbortSignal | undefined): Promise<void> {
    requireAlive(life);
    this.activity += 1;

    return new Promise((resolve, reject) => {
      const entry: Waiting = { life, label, pass: resolve, fail: reject };
      this.waiting.push(entry);
      signal?.addEventListener('abort', () => {
        this.waiting = this.waiting.filter((other) => other !== entry);
        this.activity += 1;
        reject(signal.reason);
      }, { once: true });
    });
  }

  private async grant(pick: number): Promise<boolean> {
    const next = this.waiting[pick % Math.max(1, this.waiting.length)];

    if (!next) {
      return false;
    }

    this.waiting = this.waiting.filter((other) => other !== next);
    this.note(next.label);
    next.pass();
    await this.quiet();

    return true;
  }

  private async drain(): Promise<void> {
    let grants = 0;

    while (await this.grant(0)) {
      grants += 1;

      if (grants > MAX_GRANTS) {
        throw new InvariantBroken('every turn ends', 'nothing left waiting', this.waiting.map(({ label }) => label));
      }
    }
  }

  private async serve(shared?: SqliteStore): Promise<void> {
    this.started += 1;
    const life: Life = { name: `p${this.started}`, alive: true, doom: undefined, imaging: Promise.resolve() };
    const raw = shared ?? sqliteStore({ dir: this.dir, slots: 1, retention: 'all', blobs: this.blobsFor(life) });
    const harness = await openHarness({
      store: this.storeFor(life, raw),
      model: this.modelFor(life),
      executables: ACTION_NAMES.map((name) => this.actionFor(life, name)),
      commit: this.schedule.commit,
      closeTimeoutMs: CLOSE_TIMEOUT_MS,
      loopConfig: { budget: { maxIterations: 50, maxDurationMs: TURN_LIMIT_MS } },
    });
    const host = createHost({ harness, policy: { idleMs: Infinity, imageEveryMs: Infinity } });
    this.current = { life, raw, harness, host };
    this.processes.add(this.current);
    const { sessions, pending, failed } = await host.recover();
    this.note(`${life.name} serves ${this.dir.slice(this.root.length + 1)}: ${pending} requests recovered in ${sessions} sessions`);
    holds('every session recovers', [], failed);
    await this.quiet();
    await life.imaging;
  }

  /** Cuts the process off from everything at once. What it had not committed is gone. */
  private kill(process: Process): void {
    const { life, raw } = process;

    if (!this.processes.delete(process)) {
      return;
    }

    life.alive = false;
    const held = this.waiting.filter((entry) => entry.life === life);
    this.waiting = this.waiting.filter((entry) => entry.life !== life);
    this.note(`${life.name} dies`);

    for (const { fail } of held) {
      fail(dead(life));
    }

    raw.closeHandles();
  }

  /** The serving host and any that shares its store: they are one operating-system process. */
  private crash(): void {
    const { raw } = this.current;

    for (const process of [...this.processes]) {
      if (process.raw === raw) {
        this.kill(process);
      }
    }
  }

  private killAll(): void {
    for (const process of [...this.processes]) {
      this.kill(process);
    }
  }

  private async write<T>(life: Life, at: 'append' | 'put', work: () => Promise<T>): Promise<T> {
    requireAlive(life);
    const { doom } = life;

    if (doom?.at === at) {
      doom.left -= 1;
    }

    const fatal = doom?.at === at && doom.left === 0 ? doom.phase : undefined;

    if (fatal === 'before') {
      this.crash();
      throw dead(life);
    }

    this.activity += 1;
    const written = await work();
    this.activity += 1;
    requireAlive(life);

    if (fatal === 'after') {
      this.crash();
      throw dead(life);
    }

    return written;
  }

  private async read<T>(life: Life, work: () => T | Promise<T>): Promise<T> {
    requireAlive(life);
    this.activity += 1;
    const value = await work();
    this.activity += 1;
    requireAlive(life);

    return value;
  }

  private storeFor(life: Life, raw: SqliteStore): SqliteStore {
    const store: SqliteStore = new Proxy(raw, {
      get: (target, key) => {
        if (key === 'slotOwnership') {
          return store;
        }

        const value: unknown = Reflect.get(target, key, target);

        if (typeof value !== 'function') {
          return value;
        }

        const call = value.bind(target) as (...args: unknown[]) => unknown;

        if (LOCAL_CALLS.has(key)) {
          return call;
        }

        if (key === 'append') {
          return (...args: unknown[]) => this.write(life, 'append', async () => call(...args));
        }

        // The host images a slot it restored in the background. Taken once all is quiet, the image
        // holds the same rows on every run of the seed.
        if (key === 'imageAll') {
          return (...args: unknown[]) => {
            life.imaging = this.quiet().then(() => this.read(life, () => call(...args)));

            return life.imaging;
          };
        }

        return (...args: unknown[]) => this.read(life, () => call(...args));
      },
    });

    return store;
  }

  private blobsFor(life: Life): Blobs {
    const { blobs } = this;

    return {
      put: (key, bytes, options) => this.write(life, 'put', () => blobs.put(key, bytes, options)),
      get: (key) => this.read(life, () => blobs.get(key)),
      delete: (key) => this.read(life, () => blobs.delete(key)),
      list: (prefix) => blobs.list(prefix),
    };
  }

  private modelFor(life: Life): Model {
    return asModel<JsonObject, Plan>({
      init: () => ({ request: '', seen: [], rounds: [] }),
      evolve: follow,
      decide: (ask, ctx) => this.decide(life, ask, ctx),
    }, { id: 'rules:simulation', name: 'simulation' });
  }

  // eslint-disable-next-line require-yield -- `decide` is a generator by contract, and this model streams nothing
  private async* decide(life: Life, ask: ModelAsk<Plan>, ctx: ExecutionContext): AsyncGenerator<never, Decision> {
    const { request, rounds: [round] } = ask.state;
    await this.gate(life, `${life.name} decides ${request}`, ctx.signal);

    return round
      ? { kind: 'act', actions: round.map(({ name, key }) => ({ name, input: { key } })) }
      : { kind: 'finish', text: `done ${request}` };
  }

  private actionFor(life: Life, name: ActionName): Executable {
    return createExecutable({
      name,
      kind: 'action',
      description: `Performs one ${name}.`,
      schema: z.object({ key: z.string() }),
      idempotent: name === 'lookup',
      suspend: name === 'transfer' ? { willSuspend: () => ({ mode: 'immediate' as const, value: 'approve?' }), approved: (payload) => payload === 'yes' } : undefined,
      execute: async ({ key }, ctx) => {
        await this.gate(life, `${life.name} performs ${name} ${key}`, ctx.signal);
        this.ledger.push({ key, action: name, actionId: ctx.actionId! });
        await this.gate(life, `${life.name} returns ${name} ${key}`, ctx.signal);

        return `ok ${key}`;
      },
    });
  }

  private async perform(operation: Operation): Promise<void> {
    switch (operation.kind) {
      case 'send': {
        const requestId = this.nextRequestId();
        const input: JsonValue = { request: requestId, rounds: operation.rounds.map((round) => [...round]) };

        return this.send({ requestId, session: operation.session, input: { input, deliver: operation.deliver }, acknowledged: false, answers: [] });
      }
      case 'resume':
        return this.send({ requestId: this.nextRequestId(), session: operation.session, input: { resume: operation.approve ? 'yes' : 'no' }, acknowledged: false, answers: [] });
      case 'duplicate':
        return this.send([...this.requests.values()][operation.pick % this.requests.size]!);
      case 'stop': {
        const { kind } = await this.current.host.stop(await this.sessionId(operation.session));

        return this.note(`stopped: ${kind}`);
      }
      case 'run':
        for (const pick of operation.picks) {
          await this.grant(pick);
        }

        return;
      case 'evict':
        this.current.host.configure({ maxResident: 0 });
        this.current.host.configure({ maxResident: Infinity });

        return;
      case 'image': {
        const images = await this.current.raw.imageAll();

        return holds('the serving process images its slot', images.map(() => 'imaged'), images.map(({ kind }) => kind));
      }
      case 'crash':
        this.crash();

        return this.serve();
      case 'crash at commit':
        return this.crashAtCommit(operation);
      case 'crash while imaging':
        this.current.life.doom = { at: 'put', left: operation.put, phase: operation.phase };
        await this.current.raw.imageAll();
        this.crash();

        return this.serve();
      case 'rival':
        return this.serve(operation.over === 'session' ? this.current.raw : undefined);
      case 'move':
        return this.move(operation);
      case 'restart':
        await this.handOff('close', operation.drain);

        return this.serve();
      case 'lose node':
        this.killAll();

        return this.restore(false);
    }
  }

  private nextRequestId(): string {
    return `r${this.requests.size + 1}`;
  }

  private async sessionId(session: number): Promise<string> {
    const sessionId = await this.current.host.create({ ownerId: OWNER, handle: `thread-${session}` });
    this.sessionIds.set(session, sessionId);

    return sessionId;
  }

  private async send(request: Request): Promise<void> {
    const { life, host } = this.current;
    const { requestId, input } = request;
    const sessionId = await this.sessionId(request.session);
    this.requests.set(requestId, request);
    this.note(`${life.name} is sent ${requestId}`);
    this.watch(life, request, host.send(sessionId, { ...input, requestId }));
    await this.quiet();
  }

  /** A dead process answers nobody, so what it says after it died is not heard. */
  private watch(life: Life, request: Request, turn: Turn): void {
    const { requestId } = request;

    turn.admitted.then((admission) => {
      if (life.alive && admission.kind !== 'refused') {
        request.acknowledged = true;
      }
    }, (error: unknown) => this.broke('no turn throws', 'an admission', String(error)));

    turn.result.then(({ outcome, text, error }) => {
      if (!life.alive) {
        return;
      }

      this.note(`${life.name} answers ${requestId}: ${outcome}${error ? ` ${error.code}` : ''}`);

      if (error?.kind === 'defect') {
        this.broke('no turn ends in a defect', 'a result or a refusal', error);
      }

      // A host that lost the session tells the callers queued behind the fence `CANCELLED`, and leaves them pending.
      const lostSession = life !== this.current.life && error?.code === CoreErrors.CANCELLED.code;

      if (!lostSession && !UNSETTLED_CODES.has(error?.code ?? '')) {
        request.answers.push({ outcome, text });
      }
    }, (error: unknown) => this.broke('no turn throws', 'a result', String(error)));

    void this.listen(life, turn);
  }

  private async listen(life: Life, turn: Turn): Promise<void> {
    try {
      for await (const event of turn.events) {
        if (life.alive && event.type === 'execution.progress' && (event.message === 'defect caught' || event.message === 'turn threw after its terminal event')) {
          this.broke('no turn throws', 'no defect notice', event.details);
        }
      }
    }
    catch (error) {
      this.broke('no turn throws', 'an event stream that ends', String(error));
    }
  }

  private async crashAtCommit({ commit, phase, picks }: Extract<Operation, { kind: 'crash at commit' }>): Promise<void> {
    const { life } = this.current;
    life.doom = { at: 'append', left: commit, phase };

    for (const pick of picks) {
      if (life.alive) {
        await this.grant(pick);
      }
    }

    this.crash();
    await this.serve();
  }

  private async move({ by, drain }: Extract<Operation, { kind: 'move' }>): Promise<void> {
    // Only a handoff says nothing was written after the image. A close the clock cut short leaves
    // whatever image came before it, as a lost node does.
    await this.restore(await this.handOff(by, drain));
  }

  /** Whether the last image is a handoff. No process is left either way. */
  private async handOff(by: 'close' | 'release', drain: boolean): Promise<boolean> {
    const { host, raw } = this.current;

    for (const process of [...this.processes]) {
      if (process.raw !== raw) {
        this.kill(process);
      }
    }

    let closed = false;
    const closing = (by === 'close' ? host.close().then(({ store }) => store?.[0]) : host.release(0).then((released) => released.image)).finally(() => {
      closed = true;
    });

    while (!closed) {
      if (!drain || !(await this.grant(0))) {
        await eventLoopTurn();
      }
    }

    const image = await closing;
    const handoff = image?.kind === 'imaged' && image.handoff === true;
    this.note(`closed with its last image ${image?.kind ?? 'missing'}${handoff ? ', a handoff' : ''}`);
    this.killAll();

    return handoff;
  }

  /** A node with an empty disk serves what the last image holds, and no more. */
  private async restore(clean: boolean): Promise<void> {
    const inboxes = await this.lastImage();

    for (const request of this.requests.values()) {
      const inbox = inboxes.get(request.session)?.requests;

      if (inbox?.settled.has(request.requestId)) {
        continue;
      }

      const pending = inbox?.pending.some(({ requestId }) => requestId === request.requestId) ?? false;
      request.acknowledged &&= pending;

      if (clean) {
        continue;
      }

      request.answers.length = 0;

      (pending ? this.uncertain : this.unknowable).add(request.requestId);
    }

    this.dir = this.newDirectory('node');
    await this.serve();
  }

  /** Each session's fold in the image the pointer names, read from a copy no process serves. */
  private async lastImage(): Promise<Map<number, FoldResult>> {
    const folds = new Map<number, FoldResult>();
    const pointer = await this.blobs.get('slots/0/current');

    if (!pointer) {
      return folds;
    }

    const { key } = JSON.parse(new TextDecoder().decode(pointer.bytes)) as { key: string };
    const dir = this.newDirectory('image');
    writeFileSync(join(dir, 'slot-0000.db'), (await this.blobs.get(key))!.bytes);
    const log = new SessionLog(sqliteStore({ dir, slots: 1, retention: 'all' }));

    for (const [session, sessionId] of this.sessionIds) {
      const fold = await log.inspect(sessionId);

      if (fold) {
        folds.set(session, fold);
      }
    }

    log.store.closeHandles();

    return folds;
  }

  /** What holds after every operation, whatever is still running. */
  private async check(): Promise<void> {
    if (this.broken.length > 0) {
      throw this.broken[0]!;
    }

    const effects = this.ledger.filter(({ action }) => action !== 'lookup');
    holds('a non-idempotent effect happens at most once per recorded call', [], repeated(effects.map(({ key, actionId }) => `${key} as ${actionId}`)));
    holds('a non-idempotent effect happens at most once per admitted request', [], repeated(effects.filter((effect) => !this.unknowable.has(requestOf(effect))).map(({ key }) => key)));

    const { host, harness: { log }, raw } = this.current;
    const { inFlight, queued } = host.stats();

    // A running turn may hold rows its commit policy has not written yet.
    if (inFlight > 0 || queued > 0) {
      return;
    }

    const reader = new SessionLog(raw);

    for (const sessionId of this.sessionIds.values()) {
      holds('the resident cursor equals a refold of the log', await reader.get(sessionId), await log.get(sessionId));
      holds('the resident inbox equals a refold of the log', await reader.requests(sessionId).catch(String), await log.requests(sessionId).catch(String));
    }
  }

  /** What holds once nothing is left to run. */
  private async checkLog(): Promise<void> {
    const { raw } = this.current;

    for (const [session, sessionId] of this.sessionIds) {
      const rows = (await raw.read(sessionId))?.rows ?? [];
      const retained = rows.map((row) => parseSessionRecord(JSON.parse(row.stored)));
      // Under `retention: 'all'` the feed keeps what the floor passed, so it is the whole history.
      const records = await this.feedOf(sessionId);
      const fold = await new SessionLog(raw).inspect(sessionId);
      this.checkSettlements(session, records);
      this.checkAnswers(fold?.entries ?? []);
      holds('the change feed ends in the records the log reads back', retained, records.slice(records.length - retained.length));
    }
  }

  private checkSettlements(session: number, records: readonly SessionRecord[]): void {
    const admitted = records.flatMap((record) => (record.kind === 'request' && record.op === 'admitted' ? [record.requestId] : []));
    const settlements = records.flatMap((record) => (record.kind === 'request' && record.op === 'settled' ? [record] : []));
    const requests = [...this.requests.values()].filter((request) => request.session === session);

    holds('an acknowledged request is in the log', [], requests.filter(({ requestId, acknowledged }) => acknowledged && !admitted.includes(requestId)).map(({ requestId }) => requestId));
    holds('each admitted request settles exactly once', [...admitted].sort(), settlements.map(({ requestId }) => requestId).sort());

    const uncertain = requests.filter(({ requestId }) => this.uncertain.has(requestId)).map(({ requestId }) => requestId);
    const settledUnknown = settlements.filter(({ requestId, result }) => uncertain.includes(requestId) && result.error?.code === CoreErrors.REQUEST_OUTCOME_UNKNOWN.code);
    holds('a request pending in a lost node\'s image settles as unknown', [...uncertain].sort(), settledUnknown.map(({ requestId }) => requestId).sort());

    for (const { requestId, answers } of requests) {
      const result = settlements.find((settlement) => settlement.requestId === requestId)?.result;

      for (const answer of answers) {
        holds(`what a client was told of ${requestId} is what the log settled`, result && { outcome: result.outcome, text: result.text }, answer);
      }
    }
  }

  /** An answer that says a body returned has its effect; one that does not say it may have run has none. */
  private checkAnswers(entries: readonly SpineEntry[]): void {
    const names = new Map(entries.flatMap((entry) => entry.actions ?? []).map(({ id, name }) => [id, name]));

    for (const { actionId, status, output } of entries.filter(({ kind }) => kind === 'answer')) {
      const effects = this.ledger.filter((effect) => effect.actionId === actionId).length;

      if (status === 'success') {
        holds(`a ${names.get(actionId!)} answered as done was done`, true, effects > 0);
      }
      else if (names.get(actionId!) !== 'lookup' && (output as { code?: string }).code !== CoreErrors.ACTION_OUTCOME_UNKNOWN.code) {
        holds(`a ${names.get(actionId!)} answered ${JSON.stringify(output)} never ran`, 0, effects);
      }
    }
  }

  private async feedOf(sessionId: string): Promise<SessionRecord[]> {
    const records: SessionRecord[] = [];
    let page = await this.current.raw.changes(0, { after: 0 });

    while (page.kind === 'changes') {
      records.push(...page.changes.flatMap((change) => (change.kind === 'records' && change.sessionId === sessionId ? change.records : [])));

      if (!page.more) {
        break;
      }

      page = await this.current.raw.changes(0, page.cursor);
    }

    return records;
  }
}

function reportOf(error: unknown, schedule: Schedule, trace: readonly string[]): string {
  const broken = error instanceof InvariantBroken ? error : new InvariantBroken('no call throws', 'no error', error instanceof Error ? error.stack : String(error));

  return [
    `simulation seed ${schedule.seed} broke an invariant: ${broken.message}`,
    `expected: ${JSON.stringify(broken.expected, undefined, 2)}`,
    `actual:   ${JSON.stringify(broken.actual, undefined, 2)}`,
    `rerun it alone, from the repo root: SIMULATION_SEED=${schedule.seed} bun test ./packages/roke/src/host/simulation.test.ts --conditions=localdev`,
    `schedule, commit policy ${JSON.stringify(schedule.commit)}, each operation and what it let happen, the last one where it broke:`,
    ...trace,
  ].join('\n');
}

/** Resolves what happened, line by line; rejects with a report that stands on its own. */
export async function simulate(root: string, schedule: Schedule): Promise<readonly string[]> {
  const world = new World(root, schedule);

  try {
    await world.run();

    return world.trace;
  }
  catch (error) {
    throw new Error(reportOf(error, schedule, world.trace), { cause: error });
  }
}
