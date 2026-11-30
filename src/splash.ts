import pc from 'picocolors';

export function splash(): string {
  return [
    '             ___________________',
    '            /  _______________  \\',
    '           /  /  ___________  \\  \\',
    '           \\  \\_____   _____/ /  /',
    '            \\      /  /      /',
    '             \\    /__/      /',
    '              \\     S      /',
    '               \\__________/',
    '',
    '             Super Claude Code',
    '                 by Suman',
    '',
    '  /scc resume       Switch sessions',
    '  /scc auto on|off  Change native auto mode',
    '',
  ].join('\n');
}

export function showSplash(): void {
  if (process.stdout.isTTY) process.stdout.write(`${pc.cyan(splash())}\n`);
}
