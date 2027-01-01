import { z } from 'zod';

// This schema is for a separately prepared, pseudonymous checklist. It is
// deliberately incompatible with a live database or a credential export.
const asset = z.string().regex(/^A[1-9]\d{0,5}$/);
const finding = z.string().regex(/^F[1-9]\d{0,5}$/);
const inventory = z
  .object({
    assets: z
      .array(
        z
          .object({
            id: asset,
            kind: z.enum(['service', 'library', 'device', 'application', 'other']).optional(),
            ownerAssigned: z.boolean(),
            inScope: z.boolean(),
            reviewed: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(500),
    findings: z
      .array(
        z
          .object({
            id: finding,
            asset,
            category: z
              .enum(['config', 'dependency', 'identity', 'data', 'process', 'other'])
              .optional(),
            severity: z.enum(['low', 'medium', 'high', 'critical']),
            state: z.enum(['open', 'fixed', 'accepted']),
            verified: z.boolean(),
          })
          .strict(),
      )
      .max(1000),
    links: z
      .array(
        z
          .object({
            from: asset,
            to: asset,
            kind: z.enum(['depends-on', 'related', 'contains']),
          })
          .strict(),
      )
      .max(500)
      .optional(),
    evidence: z
      .array(
        z
          .object({
            finding,
            redacted: z.boolean(),
            integrityChecked: z.boolean(),
          })
          .strict(),
      )
      .max(1000),
    credentials: z
      .array(
        z
          .object({
            asset,
            storage: z.enum(['vault', 'plaintext', 'unknown']),
            rotated: z.boolean(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();

const fixture = {
  assets: [
    { id: 'A1', ownerAssigned: true, inScope: true, reviewed: true },
    { id: 'A2', ownerAssigned: false, inScope: false, reviewed: false },
  ],
  findings: [
    { id: 'F1', asset: 'A1', severity: 'high', state: 'open', verified: false },
    { id: 'F2', asset: 'A2', severity: 'low', state: 'fixed', verified: false },
  ],
  evidence: [{ finding: 'F1', redacted: false, integrityChecked: true }],
  credentials: [{ asset: 'A1', storage: 'plaintext', rotated: false }],
};

export type LabInventory = z.infer<typeof inventory>;

export function parseInventory(input: unknown): LabInventory {
  const parsed = inventory.safeParse(input);
  // Never surface unknown field names or input values in receipts.
  if (!parsed.success) throw Error('Invalid anonymous inventory');
  const data = parsed.data;
  const assets = new Set(data.assets.map((a) => a.id));
  const findings = new Set(data.findings.map((f) => f.id));
  if (
    assets.size !== data.assets.length ||
    findings.size !== data.findings.length ||
    data.findings.some((f) => !assets.has(f.asset)) ||
    data.credentials.some((c) => !assets.has(c.asset)) ||
    data.evidence.some((e) => !findings.has(e.finding))
  )
    throw Error('Inconsistent references');
  const seen = new Set<string>();
  for (const { from, to, kind } of data.links ?? []) {
    if (!assets.has(from) || !assets.has(to) || from === to)
      throw Error('Invalid asset connection');
    // Related is undirected, while a dependency has an explicit direction.
    const ends = kind === 'related' && from > to ? [to, from] : [from, to];
    const key = [kind, ...ends].join('|');
    if (seen.has(key)) throw Error('Duplicate asset connection');
    seen.add(key);
  }
  return data;
}

export function inventoryProjection(input: unknown, synthetic: boolean) {
  const data = parseInventory(synthetic ? fixture : input);
  const evidenced = new Set(data.evidence.map((e) => e.finding));
  // No identifiers or arbitrary strings cross the container boundary.
  return {
    inventory: {
      assets: data.assets.map((a) => [a.ownerAssigned, a.inScope, a.reviewed]),
      findings: data.findings.map((f) => [
        f.state === 'open',
        f.severity === 'high' || f.severity === 'critical',
        f.state === 'fixed',
        f.verified,
        evidenced.has(f.id),
      ]),
      evidence: data.evidence.map((e) => [e.redacted, e.integrityChecked]),
      credentials: data.credentials.map((c) => [
        c.storage === 'vault',
        c.storage === 'plaintext',
        c.rotated,
      ]),
    },
  };
}
const count = z.number().int().min(0).max(1000);
export const inventoryReport = z
  .object({
    assets: count,
    unowned: count,
    outsideScope: count,
    unreviewed: count,
    findings: count,
    open: count,
    urgent: count,
    unverifiedFixes: count,
    missingEvidence: count,
    evidence: count,
    notRedacted: count,
    unchecked: count,
    credentials: count,
    nonVault: count,
    plaintext: count,
    notRotated: count,
  })
  .strict()
  .refine(
    (s) =>
      s.assets > 0 &&
      s.assets <= 500 &&
      s.credentials <= 500 &&
      Math.max(s.unowned, s.outsideScope, s.unreviewed) <= s.assets &&
      s.urgent <= s.open &&
      s.open + s.unverifiedFixes <= s.findings &&
      s.missingEvidence <= s.findings &&
      s.findings - s.missingEvidence <= s.evidence &&
      Math.max(s.notRedacted, s.unchecked) <= s.evidence &&
      s.plaintext <= s.nonVault &&
      Math.max(s.nonVault, s.notRotated) <= s.credentials,
  );
export type InventoryReport = z.infer<typeof inventoryReport>;
