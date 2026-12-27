// A local projection only. Never open a report URL, apply a proposed change or render HTML.
export function reportSummary(input: unknown) {
  const data = input as any;
  if (data?.version !== '2.1.0' || !Array.isArray(data.runs) || data.runs.length > 500)
    throw Error('SARIF 2.1.0');
  const counts = { error: 0, warning: 0, note: 0, none: 0, unspecified: 0 };
  const tools = new Set<string>();
  let total = 0,
    failed = 0,
    missing = 0;
  for (const run of data.runs) {
    const name = run?.tool?.driver?.name;
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      (run.results != null && !Array.isArray(run.results))
    )
      throw Error('SARIF run');
    tools.add(name.slice(0, 80).replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ''));
    if (!Array.isArray(run.results)) missing++;
    if (
      Array.isArray(run.invocations) &&
      run.invocations.some((x: any) => x?.executionSuccessful === false)
    )
      failed++;
    for (const r of run.results || []) {
      if (!r || typeof r !== 'object' || Array.isArray(r) || ++total > 50000)
        throw Error('SARIF results');
      if (typeof r.level === 'string' && Object.hasOwn(counts, r.level))
        counts[r.level as keyof typeof counts]++;
      else counts.unspecified++;
    }
  }
  return { tools: [...tools].slice(0, 20), total, counts, failed, missing, runs: data.runs.length };
}
