import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), 'superclaude-perf-'));
const cli = path.join(project, 'dist', 'cli.js');
const engine = path.join(project, 'test', 'fixtures', 'fake-claude.mjs');
const samples = 9;
const env = {
  ...process.env,
  SUPERCLAUDE_HOME: path.join(root, 'state'),
  SUPERCLAUDE_BIN: engine,
  NO_COLOR: '1',
};

function measure(wrapped, mode) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const args = wrapped
      ? [cli, '--print', '--ephemeral', '--', mode]
      : [engine, '--no-session-persistence', '--print', mode];
    const child = spawn(process.execPath, args, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let first;
    let last;
    let bytes = 0;
    let stderr = '';
    const hash = createHash('sha256');
    child.stdout.on('data', (data) => {
      first ??= performance.now();
      last = performance.now();
      bytes += data.length;
      hash.update(data);
    });
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`Benchmark child exited ${code}: ${stderr}`));
      else
        resolve({
          firstByteMs: (first ?? performance.now()) - started,
          totalMs: performance.now() - started,
          streamMs: Math.max(0, (last ?? 0) - (first ?? 0)),
          bytes,
          hash: hash.digest('hex'),
        });
    });
  });
}
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (value) => Math.round(value * 100) / 100;

try {
  const results = {};
  for (const mode of ['--fixture-ready', '--fixture-throughput']) {
    const direct = [];
    const wrapped = [];
    await measure(false, mode);
    await measure(true, mode);
    for (let index = 0; index < samples; index++) {
      for (const isWrapped of index % 2 ? [true, false] : [false, true]) {
        (isWrapped ? wrapped : direct).push(await measure(isWrapped, mode));
      }
      assert.equal(wrapped[index].hash, direct[index].hash);
      assert.equal(wrapped[index].bytes, direct[index].bytes);
    }
    results[mode === '--fixture-ready' ? 'startup' : 'streaming'] = {
      directMedianFirstByteMs: round(median(direct.map((item) => item.firstByteMs))),
      wrappedMedianFirstByteMs: round(median(wrapped.map((item) => item.firstByteMs))),
      medianStartupDeltaMs: round(
        median(wrapped.map((item) => item.firstByteMs)) -
          median(direct.map((item) => item.firstByteMs)),
      ),
      directMedianStreamMs: round(median(direct.map((item) => item.streamMs))),
      wrappedMedianStreamMs: round(median(wrapped.map((item) => item.streamMs))),
      identicalBytesAndHashes: true,
      bytesPerRun: direct[0].bytes,
    };
  }
  const report = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    samplesPerCondition: samples,
    method:
      'Interleaved local synthetic engine, warm-up excluded. Startup delta includes CLI initialization. Streaming duration excludes startup. No model requests.',
    ...results,
    interpretation:
      'Measures local dispatch and byte transport only, not model quality or network/model latency. Interactive integrations and opt-in monitoring have separate startup/context costs. Zero overhead is not claimed.',
  };
  const output = process.argv.indexOf('--output');
  if (output >= 0) {
    if (!process.argv[output + 1]) throw new Error('--output needs a file path.');
    const file = path.resolve(process.argv[output + 1]);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
