type Id = string | number;
type Stats = {
  count: number;
  duplicates: number;
  invalid: number;
  missingArrays: number;
  // An absent or non-unique parent cannot establish a stable assignment.
  owners: Map<Id, Id | null>;
};
const identifier = (v: unknown): v is Id =>
  (typeof v === 'string' && !!v.trim()) || (typeof v === 'number' && Number.isSafeInteger(v));
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const field = (s: string) => /^[a-zA-Z_][\w-]{0,47}$/.test(s);
const reference = (s: string) => /^(?:ids|keys)$|_(?:ids|keys)$|(?:Ids|IDs|Keys)$/.test(s);

// Parse first to validate the grammar. Then compare decoded keys within each
// object, before using JSON.parse's last-value-wins representation for counts.
function tables(text: string) {
  if (Buffer.byteLength(text) > 1_000_000) throw Error('size');
  const value: unknown = JSON.parse(text);
  const stack: Set<string>[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (match[0] === '{') stack.push(new Set());
    else if (match[0] === '}') stack.pop();
    else if (match[1]) {
      const key: string = JSON.parse(match[0].slice(0, -1));
      const current = stack.at(-1)!;
      if (current.has(key)) throw Error('duplicate');
      current.add(key);
    }
    if (stack.length > 96) throw Error('depth');
  }
  const result = new Map<string, unknown[]>();
  if (Array.isArray(value)) result.set('$', value);
  if (record(value))
    for (const [key, rows] of Object.entries(value))
      if (field(key) && Array.isArray(rows)) result.set(key, rows);
  return result;
}

function columns(rows: unknown[]) {
  const names = new Set<string>();
  const arrays = new Set<string>();
  for (const row of rows) {
    if (!record(row)) continue;
    for (const [key, value] of Object.entries(row)) {
      if (!field(key)) continue;
      if (/^(?:id|key)$/i.test(key) || /_(id|key)$|(?:Id|ID|Key)$/.test(key)) names.add(key);
      if ((Array.isArray(value) && value.some(identifier)) || reference(key)) arrays.add(key);
    }
  }
  const id =
    ['id', 'key', 'ID', 'Id', 'Key'].find((name) => names.has(name)) ??
    (names.size === 1 ? [...names][0] : undefined);
  return { id, arrays };
}

function stats(rows: unknown[], id: string, nested?: string, parents?: Stats) {
  const s: Stats = { count: 0, duplicates: 0, invalid: 0, missingArrays: 0, owners: new Map() };
  for (const row of rows) {
    const key = record(row) && Object.hasOwn(row, id) ? row[id] : undefined;
    const values: unknown = nested ? (record(row) ? row[nested] : undefined) : [key];
    if (!Array.isArray(values)) {
      s.missingArrays++;
      continue;
    }
    const owner = identifier(key) && (!parents || parents.owners.get(key) === key) ? key : null;
    for (const v of values) {
      s.count++;
      if (!identifier(v)) s.invalid++;
      else if (s.owners.has(v)) {
        s.duplicates++;
        s.owners.set(v, null);
      } else s.owners.set(v, owner);
    }
  }
  return s;
}

function fact(label: string, nested: boolean, a: Stats | undefined, b: Stats) {
  const count = (get: (s: Stats) => number) => (a ? get(a) + ' -> ' + get(b) : String(get(b)));
  const facts = [
    label + (nested ? ' entries ' : ' rows ') + count((s) => s.count),
    'unique ' + count((s) => s.owners.size),
    'duplicates ' + count((s) => s.duplicates),
    'invalid ' + count((s) => s.invalid),
  ];
  if (nested) {
    facts.push('missing arrays ' + count((s) => s.missingArrays));
    facts.push(
      'ambiguous owners ' + count((s) => [...s.owners.values()].filter((v) => v === null).length),
    );
  }
  if (a) {
    let retained = 0,
      reassigned = 0;
    for (const [id, owner] of a.owners) {
      const current = b.owners.get(id);
      if (current === undefined) continue;
      retained++;
      if (current !== null && owner !== null && owner !== current) reassigned++;
    }
    facts.push(
      'retained ' + retained,
      'removed ' + (a.owners.size - retained),
      'added ' + (b.owners.size - retained),
    );
    if (nested) facts.push('reassigned ' + reassigned);
  } else facts.push('current only');
  return facts.join(', ');
}

// Structural facts do not establish that the identifiers are correct, that
// underlying records are unchanged, or that any acceptance test passed.
export function compareStructure(before: string | undefined, after: string): string[] {
  let previous: Map<string, unknown[]> | undefined, current: Map<string, unknown[]>;
  try {
    previous = before === undefined ? undefined : tables(before);
    current = tables(after);
  } catch {
    return ['JSON structure unavailable (invalid input, duplicate key, or scan limit)'];
  }
  const facts: string[] = [];
  for (const name of new Set([...current.keys(), ...(previous?.keys() ?? [])])) {
    if (facts.length >= 12) break;
    const a = previous?.get(name);
    const b = current.get(name);
    const oldCols = columns(a ?? []);
    const newCols = columns(b ?? []);
    const id = newCols.id ?? oldCols.id;
    if (!id) continue;
    if (!b) {
      facts.push(name + ' array missing in current JSON');
      continue;
    }
    if ((a?.length && oldCols.id !== id) || (b.length && newCols.id !== id)) {
      facts.push(name + ' row identity field changed or unavailable');
      continue;
    }
    const oldRows = a && stats(a, id);
    const newRows = stats(b, id);
    facts.push(fact(name + '.' + id, false, oldRows, newRows));
    const arrays = [...new Set([...oldCols.arrays, ...newCols.arrays])];
    arrays.sort((x, y) => Number(reference(y)) - Number(reference(x)));
    for (const key of arrays) {
      if (facts.length >= 12) break;
      const oldRefs = a && stats(a, id, key, oldRows);
      facts.push(fact(name + '.' + key, true, oldRefs, stats(b, id, key, newRows)));
    }
  }
  return facts;
}
