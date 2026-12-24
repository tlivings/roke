// Writes the sample session of one release, which `release-samples.test.ts` reads with every later
// one (docs/storage.md, "Compatibility across releases"). Nothing is downloaded: a past release is
// built from git history.
// Usage: bun scripts/session-sample.ts                      the working tree, at its package.json version
//        bun scripts/session-sample.ts <version> <git-ref>  a release from git history
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dumpSlot, SAMPLE_OWNER, SAMPLE_SLOT_FILE, sampleHost } from '../packages/roke/src/session/release-samples.fixtures';
import type { ReleaseSample, SampleKernel } from '../packages/roke/src/session/release-samples.fixtures';

const ROOT = resolve(import.meta.dir, '..');
const PACKAGE = 'packages/roke';
const SAMPLES = join(ROOT, PACKAGE, 'src/session/release-samples');
const USAGE = 'Usage: bun scripts/session-sample.ts [<version> <git-ref>]';
const WRITE_SESSION = '--write';

function run(command: string[], stdin?: Uint8Array): Uint8Array {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, { cwd: ROOT, stdin });

  if (exitCode !== 0) {
    throw new Error(`\`${command.join(' ')}\` exited ${exitCode}: ${stderr.toString().trim()}`);
  }

  return stdout;
}

function textOf(output: Uint8Array): string {
  return new TextDecoder().decode(output).trim();
}

function versionAt(kernelRoot: string): string {
  return (JSON.parse(readFileSync(join(kernelRoot, 'package.json'), 'utf8')) as { version: string }).version;
}

/** The release's own source, over this checkout's dependencies. */
function extractKernel(ref: string, dir: string): string {
  const kernelRoot = join(dir, PACKAGE);

  run(['tar', '-x', '-C', dir], run(['git', 'archive', '--format=tar', ref, `${PACKAGE}/src`, `${PACKAGE}/package.json`]));
  symlinkSync(join(ROOT, PACKAGE, 'node_modules'), join(kernelRoot, 'node_modules'));

  return kernelRoot;
}

/** Runs in a child process, so one process loads one kernel. */
async function writeSession(kernelRoot: string, dataDir: string): Promise<string> {
  const kernel = {
    ...await import(join(kernelRoot, 'src/index.ts')),
    ...await import(join(kernelRoot, 'src/host/index.ts')),
  } as SampleKernel;
  const { host } = await sampleHost(kernel, dataDir);
  const sessionId = await host.create({ ownerId: SAMPLE_OWNER });
  const result = await host.send(sessionId, { input: 'first', requestId: 'sample-1' }).result;

  await host.close();

  if (result.outcome !== 'success') {
    throw new Error(`the sample turn ended ${result.outcome}: ${JSON.stringify(result.error)}`);
  }

  return sessionId;
}

function writeSample(version: string, kernelRoot: string, dir: string, commit?: string): string {
  const path = join(SAMPLES, `${version}.json`);

  if (existsSync(path)) {
    throw new Error(`release-samples/${version}.json exists: a published release's sample is never regenerated; delete it by hand only if that release was never published`);
  }

  const dataDir = join(dir, 'data');
  const sessionId = textOf(run([process.execPath, import.meta.path, WRITE_SESSION, kernelRoot, dataDir]));
  const sample: ReleaseSample = { release: version, commit, sessionId, ...dumpSlot(join(dataDir, SAMPLE_SLOT_FILE)) };

  mkdirSync(SAMPLES, { recursive: true });
  writeFileSync(path, `${JSON.stringify(sample, null, 2)}\n`);

  return path;
}

function sampleFromHistory(version: string, ref: string, dir: string): string {
  const kernelRoot = extractKernel(ref, dir);
  const found = versionAt(kernelRoot);

  if (found !== version) {
    throw new Error(`${ref} is @expediagroup/roke ${found}, not ${version}`);
  }

  return writeSample(version, kernelRoot, dir, textOf(run(['git', 'rev-parse', `${ref}^{commit}`])));
}

function main(args: readonly string[]): void {
  const [version, ref] = args;

  if (args.length !== 0 && args.length !== 2) {
    throw new Error(USAGE);
  }

  const dir = mkdtempSync(join(tmpdir(), 'session-sample-'));

  try {
    const kernelRoot = join(ROOT, PACKAGE);
    const path = version !== undefined && ref !== undefined ?
      sampleFromHistory(version, ref, dir) :
      writeSample(versionAt(kernelRoot), kernelRoot, dir);

    console.log(`Wrote ${path}`);
  }
  finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [mode, ...rest] = process.argv.slice(2);

if (mode === WRITE_SESSION) {
  console.log(await writeSession(rest[0]!, rest[1]!));
}
else {
  main(process.argv.slice(2));
}
