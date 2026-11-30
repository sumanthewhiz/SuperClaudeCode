import pc from 'picocolors';
import type { Check } from './doctor.js';

export function text(value: unknown): string {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\u001b\[[0-9;]*m/g, '');
}

export function json(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function table(headers: string[], rows: unknown[][]): void {
  if (!rows.length) {
    console.log(pc.dim('Nothing registered yet.'));
    return;
  }
  const cells = [headers, ...rows].map((row) =>
    row.map((value) => {
      const clean = text(value);
      return clean.length > 76 ? `${clean.slice(0, 73)}...` : clean;
    }),
  );
  const widths = headers.map((_, column) =>
    Math.max(...cells.map((row) => row[column]?.length ?? 0)),
  );
  cells.forEach((row, index) => {
    const line = row
      .map((cell, column) => cell.padEnd(widths[column]!))
      .join('  ')
      .trimEnd();
    console.log(index === 0 ? pc.bold(line) : line);
  });
}

export function showChecks(checks: Check[]): void {
  for (const check of checks) {
    const label =
      check.status === 'ok'
        ? pc.green('[ok]  ')
        : check.status === 'warn'
          ? pc.yellow('[warn]')
          : pc.red('[fail]');
    console.log(`${label} ${pc.bold(text(check.name))}  ${text(check.detail)}`);
  }
}
