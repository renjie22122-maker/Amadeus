// Hint for review only. Never evaluate shell syntax or authorize a command here.
export function literalBody(command: string) {
  const text = command.trim();
  // PowerShell can interpret typographic quotes as real delimiters.
  if (/[\x00-\x08\x0a-\x1f\x60^%!\u2018-\u201f]/.test(text)) return;
  if (!/^(?:powershell|pwsh)(?:\.exe)?\s/i.test(text)) return text;
  const body =
    /^(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?:NoProfile|NoLogo|NonInteractive|nop))*\s+-(?:Command|c)\s+"(.+)"$/i.exec(
      text,
    )?.[1];
  // cmd passes \" to the PowerShell executable as a literal double quote.
  // Strip one wrapper only. Mixed quoting and ambiguous backslash runs
  // cannot be treated as data. Do not decode shell expressions or escapes.
  if (!body || /(?:^|[^\\])"|\\{2,}"|\\$/.test(body)) return;
  return body.replace(/\\"/g, '"').trim();
}

// Accept literal patterns and file arguments in either order. Reject all
// unrecognised switches, redirections, expressions and script blocks here.
function searchStatement(part: string) {
  const statement = part.trim();
  const cmdlet = /^(?:Select-String|sls)\s+(.+)$/i.exec(statement);
  if (cmdlet) {
    const args = cmdlet[1]
      .replace(
        /(?:^|\s+)-(?:SimpleMatch|CaseSensitive|Quiet|List|AllMatches|NotMatch|Raw|NoEmphasis)(?=\s|$)/gi,
        ' ',
      )
      .trim();
    return /^(?:-(?:LiteralPath|Path)\s+\x01\s+)?(?:-Pattern\s+)?[\x01\x02](?:\s*,\s*[\x01\x02])*(?:\s+-(?:LiteralPath|Path)\s+\x01)?$/i.test(
      args,
    );
  }
  // Restrict native searches to common, literal forms. In particular do
  // not accept shell wrappers, execution flags or unquoted command names.
  return (
    /^(?:rg|grep|git\s+grep)(?:\.exe)?\s+(?:-(?:[inFwHEr]+|-fixed-strings|-ignore-case|-line-number|-regexp|e|-)\s+)*\x02(?:\s+\x01)*$/i.test(
      statement,
    ) || /^findstr(?:\.exe)?\s+(?:\/[ILNRS]+\s+)*(?:\/C:)?\x02(?:\s+\x01)*$/i.test(statement)
  );
}

export function onlySearchTerms(body: string, pattern: RegExp) {
  // Preserve quoted command names (including & 'Stop-Process'), nested
  // interpreters and expandable strings as potential executable content.
  // Mark data with control characters already excluded by literalBody.
  if (/(?:^|[;|])\s*(?:rg|grep|git\s+grep|findstr)\b/i.test(body) && /'[^']*[|$][^']*'/.test(body))
    return false;
  const marked = body.replace(/'(?:[^'&]|'')*'|"[^"$&]*"/g, (literal) =>
    pattern.test(literal) ? '\x02' : '\x01',
  );
  if (pattern.test(marked) || /["'&#]|\b(?:iex|Invoke-Expression|powershell|pwsh)\b/i.test(marked))
    return false;
  // A pipe inside a literal cannot split the surrounding statement. Every
  // matching literal must be a pattern, never a script argument.
  const terms = marked.split(/[;|]/).filter((part) => part.includes('\x02'));
  return terms.length > 0 && terms.every(searchStatement);
}
