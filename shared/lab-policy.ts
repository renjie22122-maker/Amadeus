/** Legacy research servers must never enter the ordinary host MCP transport.
 * A labOnly declaration is a quarantine label, not evidence of isolation. */
type Adapter = {
  id?: string;
  labOnly?: boolean;
  args?: readonly string[];
  command?: string;
  cwd?: string;
  name?: string;
};
export function isReservedLabId(id: string) {
  return ['dsh-purge-lab', 'amadeus-defensive-lab'].includes(id.trim().toLowerCase());
}

export function isQuarantinedMcp(server: Adapter) {
  if (server.labOnly === true || isReservedLabId(server.id ?? '')) return true;
  // Older clients may have lost the marker or created a new id during import.
  return [server.command, server.cwd, ...(server.args ?? [])].some(
    (value) =>
      typeof value === 'string' && /(?:^|[\\/])v6-lab(?:[\\/]lab\.mjs)?(?:$|["'\s])/i.test(value),
  );
}

export const labPathPattern =
  /^(?:@(?:[0-9]|1[01])\/)?(?:[\p{L}\p{N}_-]{1,60}\/){0,8}(?:package|tsconfig|lab-inventory)\.json$/u;

export type LabSelection = { check: 'mcp-sample' } | { check: 'mcp-inventory'; path: string };

export function parseLabMcp(text: string): LabSelection | undefined {
  const parts = text
    .trim()
    .replaceAll('\\', '/')
    .split(/[ \t]+/);
  if (parts[0] !== '/lab' || parts[1]?.toLowerCase() !== 'mcp') return;
  if (parts.length === 3 && parts[2] === 'sample') return { check: 'mcp-sample' };
  const path = parts[3];
  if (
    parts.length === 4 &&
    parts[2] === 'inventory' &&
    path.length <= 256 &&
    labPathPattern.test(path) &&
    path.endsWith('lab-inventory.json')
  )
    return { check: 'mcp-inventory', path };
}

export const labMcpIntent = (text: string) => /^\/lab\s+mcp\b/i.test(text.trim());
