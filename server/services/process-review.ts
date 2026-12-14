import { literalBody, onlySearchTerms } from '../../shared/search-arguments.js';

// This is a scope classifier, not a shell or an authorization decision. Only
// recognize literal command forms. Never evaluate expressions or inspect a PID.
const termination = /Stop-Process|taskkill|killall|pkill|\bspps\b|\bkill\b/i;

function directTarget(body: string) {
  const numeric =
    /^Stop-Process\s+-Id\s+([1-9]\d{0,9})(?:\s+-Force)?$/i.exec(body)?.[1] ??
    /^taskkill(?:\.exe)?\s+\/PID\s+([1-9]\d{0,9})(?:\s+\/F)?$/i.exec(body)?.[1];
  if (numeric && Number(numeric) <= 0x7fffffff) return Number(numeric);
}

function inspectedTarget(body: string) {
  // A single Win32_Process lookup followed by a stop of the very same PID.
  // A name, a matching command line or a port are not ownership evidence.
  const lookup =
    /^(?:(\$[a-z_]\w*)\s*=\s*)?Get-CimInstance\s+(?:-ClassName\s+)?Win32_Process\s+-Filter\s+'ProcessId\s*=\s*([1-9]\d{0,9})'\s*;\s*(.+)$/i.exec(
      body,
    );
  if (!lookup) return;
  const [, variable, pid, rest] = lookup;
  let action = rest;
  if (variable) {
    const guard =
      /^if\s*\(([^()]+)\)\s*\{([^{}]+)\}(?:\s*else\s*\{\s*Write-Output\s+'[^']*'\s*;?\s*\})?$/i.exec(
        rest,
      );
    if (!guard) return;
    const tests = guard[1].trim().split(/\s+-and\s+/i);
    for (const test of tests) {
      const clause =
        /^(\$[a-z_]\w*)(?:\.(?:Name|CommandLine)\s+-(?:eq|match|like)\s+'[^']*')?$/i.exec(test);
      if (clause?.[1].toLowerCase() !== variable.toLowerCase()) return;
    }
    action = guard[2]
      .trim()
      .replace(/;\s*Write-Output\s+'[^']*'\s*;?$/i, '')
      .trim();
  }
  const target = directTarget(action);
  if (target === Number(pid)) return target;
}

export function commandScopeSignals(command: string, backend?: string) {
  // The command field of these requests is a display label, not shell input.
  if (
    backend === 'media-service' ||
    backend === 'document-renderer' ||
    backend === 'document-parser'
  )
    command = '';
  const found = termination.test(command);
  const body = found && literalBody(command);
  const quotedProcessCheck = !!body && onlySearchTerms(body, termination);
  const processTermination = found && !quotedProcessCheck;
  const targetPid =
    processTermination && body ? (directTarget(body) ?? inspectedTarget(body)) : undefined;
  return {
    processTermination,
    quotedProcessCheck,
    broadProcessSelection: processTermination && targetPid === undefined,
    targetPid,
    ownershipEstablished: false,
    note: quotedProcessCheck
      ? 'Process termination terms are literal search patterns. Review all other effects normally.'
      : 'A literal PID is a candidate only. Neither cwd, a process name, a port nor command-line text proves task ownership. Verify the process creation identity, authorization and active work.',
  };
}
