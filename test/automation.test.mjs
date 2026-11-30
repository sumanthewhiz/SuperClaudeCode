import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { JobStore, compareJobs, loadCases, runCases } from '../dist/automation.js';
import { fixture, fakeClaude } from './helpers.mjs';

async function dataset(f, cases) {
  const file = path.join(f.root, 'suite.json');
  await writeFile(file, JSON.stringify({ name: 'Sample', cases }));
  await f.store.update((config) => {
    config.claudePath = fakeClaude;
  });
  return file;
}

test('batch workers honor bounded concurrency and persist every result without changing prompts', async (t) => {
  const f = await fixture(t);
  const cases = Array.from({ length: 7 }, (_, index) => ({
    id: `task-${index}`,
    prompt: `message ${index}`,
    cwd: path.join(f.root, `workspace-${index}`),
  }));
  await Promise.all(cases.map((item) => mkdir(item.cwd)));
  const file = await dataset(f, cases);
  let active = 0;
  let maximum = 0;
  const prompts = [];
  let release;
  const started = new Promise((resolve) => {
    release = resolve;
  });
  const timeout = setTimeout(() => release(), 5000);
  t.after(() => clearTimeout(timeout));
  const job = await runCases(f.store, file, { concurrency: 3 }, async (_target, args) => {
    active++;
    maximum = Math.max(maximum, active);
    prompts.push(args.at(-1));
    if (prompts.length === 3) release();
    assert.ok(!args.includes('--plugin-dir'));
    assert.ok(!args.includes('--settings'));
    assert.ok(!args.includes('--max-turns'));
    await started;
    active--;
    return {
      code: 0,
      stdout: JSON.stringify({ is_error: false, result: args.at(-1) }),
      stderr: '',
    };
  });
  assert.equal(maximum, 3);
  assert.equal(active, 0);
  assert.equal(job.status, 'completed');
  assert.deepEqual(prompts.sort(), cases.map((item) => item.prompt).sort());
  assert.ok(job.cases.every((item) => item.status === 'completed'));
  assert.equal((await new JobStore(f.home).find(job.id.slice(0, 8))).cases.length, 7);
  for (const item of job.cases)
    assert.ok((await readFile(item.outputFile, 'utf8')).includes('message'));
});

test('parallel batches serialize cases in the same directory to prevent competing writers', async (t) => {
  const f = await fixture(t);
  const file = await dataset(f, [
    { id: 'first', prompt: 'one', cwd: f.cwd },
    { id: 'second', prompt: 'two', cwd: f.cwd },
  ]);
  let active = 0;
  let maximum = 0;
  await runCases(f.store, file, { concurrency: 2 }, async (_target, args) => {
    maximum = Math.max(maximum, ++active);
    await sleep(30);
    active--;
    return {
      code: 0,
      stdout: JSON.stringify({ result: args.at(-1), is_error: false }),
      stderr: '',
    };
  });
  assert.equal(maximum, 1);
});

test('evaluation distinguishes passing, failing and engine-error cases', async (t) => {
  const f = await fixture(t);
  const file = await dataset(f, [
    { id: 'pass', prompt: 'READY', expect: { equals: 'READY', notContains: ['error'] } },
    { id: 'fail', prompt: 'NOT READY', expect: { equals: 'READY' } },
    { id: 'error', prompt: 'failure', expect: { contains: ['READY'] } },
  ]);
  const job = await runCases(f.store, file, { evaluation: true }, async (_target, args) => ({
    code: args.at(-1) === 'failure' ? 9 : 0,
    stdout: JSON.stringify({ is_error: false, result: args.at(-1) }),
    stderr: '',
  }));
  assert.equal(job.status, 'failed');
  assert.deepEqual(
    job.cases.map((item) => item.status),
    ['passed', 'failed', 'error'],
  );
});

test('malformed native output cannot accidentally pass an evaluation check', async (t) => {
  const f = await fixture(t);
  const file = await dataset(f, [
    { id: 'case', prompt: 'unused', expect: { contains: ['READY'] } },
  ]);
  const job = await runCases(f.store, file, { evaluation: true }, async () => ({
    code: 0,
    stdout: 'READY but not a native result',
    stderr: '',
  }));
  assert.equal(job.cases[0].status, 'error');
  assert.equal(job.status, 'failed');
});

test('offline scoring never invokes Claude and comparisons flag missing or changed cases', async (t) => {
  const f = await fixture(t);
  const file = await dataset(f, [{ id: 'ready', prompt: 'unused', expect: { equals: 'READY' } }]);
  const responses = path.join(f.root, 'responses');
  await mkdir(responses);
  await writeFile(path.join(responses, 'ready.txt'), 'READY\n');
  const execute = async () => {
    throw new Error('Offline scoring must not execute Claude');
  };
  const baseline = await runCases(f.store, file, { evaluation: true, responses }, execute);
  await writeFile(path.join(responses, 'ready.txt'), 'NOT READY');
  const candidate = await runCases(f.store, file, { evaluation: true, responses }, execute);
  assert.equal(baseline.status, 'completed');
  assert.equal(candidate.status, 'failed');
  assert.deepEqual(compareJobs(baseline, candidate), [
    { id: 'ready', baseline: 'passed', candidate: 'failed', changed: true },
  ]);
});

test('invalid or ungraded datasets fail before any model execution', async (t) => {
  const f = await fixture(t);
  const file = await dataset(f, [
    { id: 'same', prompt: 'one' },
    { id: 'same', prompt: 'two' },
  ]);
  await assert.rejects(loadCases(file, false), /Duplicate case/);
  await writeFile(
    file,
    JSON.stringify({ name: 'missing check', cases: [{ id: 'case', prompt: 'unused' }] }),
  );
  await assert.rejects(loadCases(file, true), /no expectations/);
});

test('cancellation stops scheduling new cases and leaves a complete cancelled manifest', async (t) => {
  const f = await fixture(t);
  const file = await dataset(
    f,
    Array.from({ length: 5 }, (_, index) => ({ id: `case-${index}`, prompt: 'unused' })),
  );
  const controller = new AbortController();
  let executions = 0;
  const job = await runCases(f.store, file, { signal: controller.signal }, async () => {
    executions++;
    controller.abort();
    throw new Error('cancelled');
  });
  assert.equal(executions, 1);
  assert.equal(job.status, 'cancelled');
  assert.ok(job.cases.every((item) => item.status === 'cancelled'));
  assert.equal(job.pid, undefined);
});
