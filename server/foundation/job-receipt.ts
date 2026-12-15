// A successful local wrapper may only have handed work to another process.
// Parse complete protocol lines, never instructions, paths or endpoints from logs.
export const watchWindowMs = 72 * 60 * 60 * 1000;
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const marker = new RegExp('^AMADEUS_WAIT comfyui (' + uuid + ')$', 'i');
const submitted = new RegExp(
  '^(?:\\[\\d{2}:\\d{2}:\\d{2}\\] )?submitted key=([^\\s]{1,384}) prompt_id=(' +
    uuid +
    ')(?: -> .*)?$',
  'i',
);
const timeout = new RegExp(
  '^(?:\\[\\d{2}:\\d{2}:\\d{2}\\] )?TIMEOUT ([^\\s]{1,384}) prompt_id=(' + uuid + ')(?:;.*)?$',
  'i',
);

export function batchNotComplete(stdout: unknown) {
  return (
    typeof stdout === 'string' &&
    /^(?:STOP_AFTER_TIMEOUT|AMADEUS_WAIT(?: [^\r\n]*)?)\r?$/m.test(stdout)
  );
}

export function pendingReceipt(stdout: unknown): string | undefined {
  if (typeof stdout !== 'string' || !batchNotComplete(stdout)) return;
  const lines = stdout.trimEnd().split(/\r?\n/);
  const last = lines.at(-1) || '';
  const direct = marker.exec(last);
  if (
    direct &&
    lines.filter((l) => l.startsWith('AMADEUS_WAIT') || l === 'STOP_AFTER_TIMEOUT').length === 1
  )
    return direct[1];
  if (/^DONE stage=\S+ attempted=\d+$/.test(last)) lines.pop();
  if (lines.pop() !== 'STOP_AFTER_TIMEOUT') return;
  const match = timeout.exec(lines.pop() || '');
  if (!match) return;
  const prior = new Set<string>();
  for (const line of lines) {
    if (line === 'STOP_AFTER_TIMEOUT' || line.startsWith('AMADEUS_WAIT')) return;
    const entry = submitted.exec(line);
    if (entry && entry[1] === match[1]) prior.add(entry[2]);
  }
  if (prior.size === 1 && prior.has(match[2])) return match[2];
}
