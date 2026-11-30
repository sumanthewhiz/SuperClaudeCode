import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isErrno, messageOf, UserError } from './errors.js';
import { Launcher } from './launcher.js';
import { capture } from './process.js';
import { nameSchema, sessionSchema } from './schema.js';
import { SessionStore } from './sessions.js';
import { atomicJson, readJson } from './storage.js';
import type { ConfigStore } from './storage.js';

export const expectationSchema = z
  .object({
    equals: z.string().optional(),
    contains: z.array(z.string().min(1)).optional(),
    notContains: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.equals !== undefined ||
      Boolean(value.contains?.length) ||
      Boolean(value.notContains?.length),
    'Provide at least one nonempty expectation.',
  );

const taskSchema = z
  .object({
    id: nameSchema,
    prompt: z.string().min(1).max(100000),
    cwd: z.string().min(1).optional(),
    workspace: nameSchema.optional(),
    profile: nameSchema.optional(),
    expect: expectationSchema.optional(),
  })
  .strict()
  .refine((value) => !(value.cwd && value.workspace), 'Choose cwd or workspace, not both.');

export const suiteSchema = z
  .object({
    name: z.string().min(1).max(200),
    cases: z.array(taskSchema).min(1).max(1000),
  })
  .strict();
export type TaskCase = z.infer<typeof taskSchema>;

const caseResultSchema = z.object({
  id: nameSchema,
  status: z.enum(['pending', 'running', 'passed', 'failed', 'error', 'cancelled', 'completed']),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
  outputFile: z.string().optional(),
  stderrFile: z.string().optional(),
  checks: z.array(z.object({ check: z.string(), passed: z.boolean() })).optional(),
  error: z.string().optional(),
  costUsd: z.number().nonnegative().optional(),
});
const jobSchema = z.object({
  version: z.literal(1),
  id: z.uuid(),
  kind: z.enum(['batch', 'eval']),
  name: z.string(),
  source: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  pid: z.number().int().positive().optional(),
  outputDirectory: z.string(),
  replay: z.boolean(),
  cases: z.array(caseResultSchema),
});
export type Job = z.infer<typeof jobSchema>;

export async function loadCases(input: string, evaluation: boolean) {
  const file = path.resolve(input);
  const content = await readFile(file, 'utf8');
  let suite: z.infer<typeof suiteSchema>;
  try {
    if (path.extname(file).toLowerCase() === '.jsonl') {
      suite = suiteSchema.parse({
        name: path.basename(file, '.jsonl'),
        cases: content
          .split(/\r?\n/)
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line)),
      });
    } else {
      const parsed: unknown = JSON.parse(content);
      suite = suiteSchema.parse(
        Array.isArray(parsed) ? { name: path.basename(file), cases: parsed } : parsed,
      );
    }
  } catch (error) {
    throw new UserError(
      `Invalid task file ${file}: ${error instanceof z.ZodError ? messageOf(error) : 'Invalid JSON.'}`,
    );
  }
  const ids = new Set<string>();
  for (const item of suite.cases) {
    if (ids.has(item.id)) throw new UserError(`Duplicate case ID: ${item.id}`);
    ids.add(item.id);
    if (evaluation && !item.expect)
      throw new UserError(`Evaluation case "${item.id}" has no expectations.`);
    if (item.cwd) item.cwd = path.resolve(path.dirname(file), item.cwd);
  }
  return { ...suite, file };
}

export function score(text: string, expectation: z.infer<typeof expectationSchema>) {
  const checks: { check: string; passed: boolean }[] = [];
  if (expectation.equals !== undefined)
    checks.push({ check: 'equals', passed: text.trim() === expectation.equals });
  for (const value of expectation.contains || [])
    checks.push({ check: `contains: ${value}`, passed: text.includes(value) });
  for (const value of expectation.notContains || [])
    checks.push({ check: `notContains: ${value}`, passed: !text.includes(value) });
  return checks;
}

function responseText(raw: string, native: boolean): { text: string; costUsd?: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (native)
      throw new UserError('Claude returned invalid structured output. See the saved response.');
    return { text: raw };
  }
  if (
    native &&
    (!parsed ||
      typeof parsed !== 'object' ||
      !('result' in parsed) ||
      typeof parsed.result !== 'string')
  ) {
    throw new UserError('Claude returned no text result. See the saved response.');
  }
  if (!parsed || typeof parsed !== 'object') return { text: raw };
  if ('is_error' in parsed && parsed.is_error === true) {
    throw new UserError('Claude reported an unsuccessful result. See the saved response.');
  }
  return {
    text: 'result' in parsed && typeof parsed.result === 'string' ? parsed.result : raw,
    ...('total_cost_usd' in parsed &&
    typeof parsed.total_cost_usd === 'number' &&
    parsed.total_cost_usd >= 0
      ? { costUsd: parsed.total_cost_usd }
      : {}),
  };
}

export class JobStore {
  constructor(readonly home: string) {}
  file(id: string): string {
    sessionSchema.shape.id.parse(id);
    return path.join(this.home, 'jobs', id, 'run.json');
  }
  async list(): Promise<Job[]> {
    let ids: string[];
    try {
      ids = await readdir(path.join(this.home, 'jobs'));
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
    const rows = await Promise.all(
      ids
        .filter((id) => sessionSchema.shape.id.safeParse(id).success)
        .map(async (id) => {
          try {
            return await readJson(this.file(id), jobSchema);
          } catch (error) {
            if (isErrno(error, 'ENOENT')) return undefined;
            throw error;
          }
        }),
    );
    return rows
      .filter((row): row is Job => Boolean(row))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async find(id: string): Promise<Job> {
    if (!/^[0-9a-f-]{4,36}$/i.test(id))
      throw new UserError('Use a job UUID or an unambiguous prefix of at least four characters.');
    const matches = (await this.list()).filter((job) => job.id.startsWith(id.toLowerCase()));
    if (matches.length !== 1)
      throw new UserError(matches.length ? 'Ambiguous job ID.' : 'Job not found.');
    return matches[0]!;
  }
}

export interface RunCasesOptions {
  evaluation?: boolean;
  concurrency?: number;
  timeoutSeconds?: number;
  maxTurns?: number;
  profile?: string;
  config?: string;
  output?: string;
  responses?: string;
  rawArgs?: string[];
  signal?: AbortSignal;
  onProgress?: (id: string, status: string) => void;
}

export async function runCases(
  store: ConfigStore,
  input: string,
  options: RunCasesOptions = {},
  execute = capture,
): Promise<Job> {
  const suite = await loadCases(input, options.evaluation === true);
  const concurrency = z
    .number()
    .int()
    .min(1)
    .max(8)
    .parse(options.concurrency ?? 1);
  const timeout =
    options.timeoutSeconds === undefined
      ? 0
      : z.number().min(1).max(86400).parse(options.timeoutSeconds);
  const maxTurns =
    options.maxTurns === undefined
      ? undefined
      : z.number().int().min(1).max(1000).parse(options.maxTurns);
  const rawArgs = options.rawArgs || [];
  if (
    rawArgs.some((arg) =>
      ['--output-format', '--input-format', '--no-session-persistence'].includes(
        arg.split('=')[0]!,
      ),
    )
  ) {
    throw new UserError(
      'Batch and evaluation runs own their input, output format and persistence flags.',
    );
  }
  const id = randomUUID();
  const jobs = new JobStore(store.home);
  const outputDirectory = options.output
    ? path.resolve(options.output, id)
    : path.dirname(jobs.file(id));
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const job: Job = {
    version: 1,
    id,
    kind: options.evaluation ? 'eval' : 'batch',
    name: suite.name,
    source: suite.file,
    createdAt: now,
    updatedAt: now,
    status: 'running',
    pid: process.pid,
    outputDirectory,
    replay: Boolean(options.responses),
    cases: suite.cases.map((item) => ({
      id: item.id,
      status: 'pending',
      exitCode: null,
      durationMs: 0,
    })),
  };
  let writes = Promise.resolve();
  const save = (): Promise<void> => {
    writes = writes.then(async () => {
      job.updatedAt = new Date().toISOString();
      await atomicJson(jobs.file(id), jobSchema.parse(job));
    });
    return writes;
  };
  await save();
  const directories = new Map<string, Promise<void>>();
  const inDirectory = async <T>(cwd: string, executeCase: () => Promise<T>): Promise<T> => {
    const key = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
    const previous = directories.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    directories.set(
      key,
      previous.then(() => current),
    );
    await previous;
    try {
      if (options.signal?.aborted) throw new UserError('Operation cancelled.');
      return await executeCase();
    } finally {
      release();
    }
  };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < suite.cases.length && !options.signal?.aborted) {
      const index = next++;
      const item = suite.cases[index]!;
      const result = job.cases[index]!;
      const started = Date.now();
      result.status = 'running';
      await save();
      options.onProgress?.(item.id, 'running');
      try {
        let stdout = '';
        let code = 0;
        if (options.responses) {
          result.outputFile = path.resolve(options.responses, `${item.id}.txt`);
          stdout = await readFile(result.outputFile, 'utf8');
        } else {
          const launcher = new Launcher(
            store,
            new SessionStore(store.home),
            async (target, args, cwd, env) =>
              inDirectory(cwd, async () => {
                const captured = await execute(
                  target,
                  args,
                  cwd,
                  timeout * 1000,
                  env,
                  options.signal,
                  16 * 1024 * 1024,
                );
                stdout = captured.stdout;
                result.outputFile = path.join(outputDirectory, `${item.id}.txt`);
                result.stderrFile = path.join(outputDirectory, `${item.id}.stderr.log`);
                await writeFile(result.outputFile, stdout, { flag: 'wx', mode: 0o600 });
                await writeFile(result.stderrFile, captured.stderr, { flag: 'wx', mode: 0o600 });
                return { code: captured.code, signal: null };
              }),
          );
          code = await launcher.launch({
            cwd: item.cwd,
            workspace: item.workspace,
            profile: item.profile || options.profile,
            config: options.config,
            prompt: item.prompt,
            print: true,
            ephemeral: true,
            monitor: false,
            rawArgs: [
              '--output-format',
              'json',
              ...(maxTurns === undefined ? [] : ['--max-turns', String(maxTurns)]),
              ...rawArgs,
            ],
          });
        }
        result.exitCode = code;
        if (code !== 0) throw new UserError(`Claude exited with code ${code}.`);
        const response = responseText(stdout, !options.responses);
        result.costUsd = response.costUsd;
        if (options.evaluation && item.expect) {
          result.checks = score(response.text, item.expect);
          result.status = result.checks.every((check) => check.passed) ? 'passed' : 'failed';
        } else result.status = 'completed';
      } catch (error) {
        result.status = options.signal?.aborted ? 'cancelled' : 'error';
        result.error = messageOf(error);
      } finally {
        result.durationMs = Date.now() - started;
        await save();
        options.onProgress?.(item.id, result.status);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, suite.cases.length) }, worker));
  if (options.signal?.aborted) {
    for (const result of job.cases) {
      if (result.status === 'pending') result.status = 'cancelled';
    }
    job.status = 'cancelled';
  } else {
    job.status = job.cases.some((result) => ['failed', 'error'].includes(result.status))
      ? 'failed'
      : 'completed';
  }
  delete job.pid;
  await save();
  return job;
}

export function compareJobs(baseline: Job, candidate: Job) {
  const previous = new Map(baseline.cases.map((item) => [item.id, item.status]));
  const current = new Map(candidate.cases.map((item) => [item.id, item.status]));
  return [...new Set([...previous.keys(), ...current.keys()])].map((id) => ({
    id,
    baseline: previous.get(id) || 'missing',
    candidate: current.get(id) || 'missing',
    changed: previous.get(id) !== current.get(id),
  }));
}
