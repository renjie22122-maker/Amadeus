import { NotStartedError } from '../foundation/errors.js';
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
/** Data-only references. Never evaluates source or follows object prototypes. */
export function workflowValue(
  value: unknown,
  results: unknown[],
  item?: unknown,
  depth = 0,
  budget = { remaining: 2_000_000 },
): any {
  if (depth > 24) throw new NotStartedError('WORKFLOW_DEPTH', 'Workflow data nesting exceeded 24.');
  if (Array.isArray(value))
    return value.map((v) => workflowValue(v, results, item, depth + 1, budget));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length === 1 && typeof record.$ref === 'string') {
    const parts = record.$ref.split('.');
    let selected: any;
    if (parts[0] === 'item') {
      selected = item;
      parts.shift();
    } else {
      const first = parts.shift()!;
      if (!/^(0|[1-9][0-9]*)$/.test(first) || Number(first) >= results.length)
        throw new NotStartedError(
          'WORKFLOW_REFERENCE',
          'References must target an earlier completed step.',
        );
      selected = results[Number(first)];
    }
    for (const part of parts) {
      if (forbidden.has(part) || !selected || !Object.prototype.hasOwnProperty.call(selected, part))
        throw new NotStartedError('WORKFLOW_REFERENCE', 'Unknown or unsafe result property.');
      selected = selected[part];
    }
    if (selected === undefined)
      throw new NotStartedError('WORKFLOW_REFERENCE', 'Reference has no value.');
    // Bound repeated references before cloning them into the next call.
    budget.remaining -= Buffer.byteLength(JSON.stringify(selected));
    if (budget.remaining < 0)
      throw new NotStartedError(
        'WORKFLOW_BOUND',
        'Expanded references exceed 2 MB. Select narrower result fields.',
      );
    return structuredClone(selected);
  }
  const output: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(record)) {
    if (forbidden.has(key)) throw new NotStartedError('WORKFLOW_REFERENCE', 'Unsafe data key.');
    output[key] = workflowValue(v, results, item, depth + 1, budget);
  }
  return output;
}
export function workflowObservation(result: any, budget?: { remaining: number }) {
  const { workflowSpill: spill, ...receipt } = result;
  const content = spill?.full ?? receipt.content;
  const bytes = spill?.bytes ?? Buffer.byteLength(content);
  const oversize =
    (spill && spill.full === undefined) ||
    (budget && (bytes > 1_000_000 || bytes > budget.remaining));
  if (oversize)
    return { ...receipt, spillId: spill?.id, bytes, dataUnavailable: 'WORKFLOW_DATA_LIMIT' };
  if (budget) budget.remaining -= bytes;
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    data = content;
  }
  return { ...receipt, content, data, ...(spill && { spillId: spill.id, bytes }) };
}

// Only host-created envelopes are projected. Never traverse arbitrary JSON
// looking for flags such as "spillId" inside the tool's own data.
export function workflowReport(report: {
  results: any[];
  members?: any[];
  [key: string]: unknown;
}) {
  function preview(member: any) {
    if (!member.spillId) return member;
    const { content, data, ...rest } = member;
    return { ...rest, preview: content.slice(0, 240), truncated: true, readWith: 'read_spill' };
  }
  const results = report.results.map((row) =>
    row.content === undefined && Array.isArray(row.data)
      ? { ...row, data: row.data.map(preview) }
      : preview(row),
  );
  return JSON.stringify({ ...report, results, members: report.members?.map(preview) });
}
