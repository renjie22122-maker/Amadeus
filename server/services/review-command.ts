import { isAbsolute, relative, resolve, sep } from 'node:path';

export type ReviewLocation = { directory: string; problem?: 'ambiguous' | 'outside-scope' };
export type SourceTarget = {
  location: ReviewLocation;
  name: string;
  kind: 'script' | 'package' | 'node';
  lifecycle?: string;
  discoverTests?: boolean;
};

// A small literal subset, deliberately not a shell. Never expand variables, execute
// commands or use a process-wide chdir while deriving a file to inspect.
function* segments(command: string) {
  let words: string[] = [],
    word = '',
    quote = '',
    redirect = false,
    uncertain = false;
  const flush = () => {
    if (word) {
      if (!redirect) words.push(word);
      word = '';
      redirect = false;
    }
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      if (c === "'" && process.platform === 'win32') uncertain = true;
      quote = c;
    } else if (/[|&;\r\n]/.test(c)) {
      flush();
      const operator = (c === '|' || c === '&') && command[i + 1] === c ? c + command[++i] : c;
      yield { words, operator, uncertain: uncertain || redirect };
      words = [];
      redirect = uncertain = false;
    } else if (c === '>' || c === '<') {
      // Drop redirect destinations, including quoted log names and 2>&1.
      if (/^\d$/.test(word)) word = '';
      flush();
      if (command[i + 1] === c) i++;
      if (command[i + 1] === '&' && /\d/.test(command[i + 2] || '')) i += 2;
      else redirect = true;
    } else if (/\s/.test(c)) flush();
    else {
      if (c === '^' || c === '(' || c === ')') uncertain = true;
      word += c;
    }
  }
  flush();
  yield { words, operator: '', uncertain: !!quote || uncertain || redirect };
}

export function literalLocation(root: string, base: ReviewLocation, name: string): ReviewLocation {
  if (base.problem) return base;
  if (!name || /[$%!\x60*?^<>\r\n\0]/.test(name) || /^~[/\\]/.test(name))
    return { directory: '', problem: 'ambiguous' };
  if (
    /^\\|^[/\\]{2}|^[a-z]:(?![\\/])/i.test(name) ||
    (process.platform !== 'win32' && /^[a-z]:/i.test(name)) ||
    (process.platform === 'win32' && name.startsWith('/'))
  )
    return { directory: '', problem: 'outside-scope' };
  const path = name.replaceAll('\\', '/');
  if (
    path
      .split('/')
      .some((part) => ['.git', '.agentdemo'].includes(part.replace(/[ .]+$/g, '').toLowerCase()))
  )
    return { directory: '', problem: 'outside-scope' };
  const result = relative(root, resolve(root, base.directory, path));
  if (
    result === '..' ||
    result.startsWith('..' + sep) ||
    isAbsolute(result) ||
    result.includes(':')
  )
    return { directory: '', problem: 'outside-scope' };
  return { directory: result.split(sep).join('/') };
}

const scriptName = /\.(?:pyw?|[cm]?[jt]s|ps1|sh|bat|cmd)$/i;
function executable(word: string) {
  return word
    .split(/[\\/]/)
    .at(-1)!
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '');
}

function scripts(program: string, args: string[]) {
  const python = /^(?:py|pythonw?(?:\d+(?:\.\d+)?)?)$/.test(program);
  const node = /^(?:node|tsx|ts-node|bun|deno)$/.test(program);
  const powershell = /^(?:pwsh|powershell)$/.test(program);
  const shell = /^(?:bash|sh|zsh)$/.test(program);
  const paths: string[] = [];
  if (
    !python &&
    !node &&
    !powershell &&
    !shell &&
    !['call', 'source', 'cmd', '.', 'env', 'npx', 'uv'].includes(program)
  )
    return paths;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (
      (python && /^-(?:m|c)/.test(arg)) ||
      (node && /^(-e|-p|--eval|--print)(=|$)/.test(arg)) ||
      (powershell && /^-(command|encodedcommand|c|enc)$/i.test(arg)) ||
      (shell && /^-\w*c/.test(arg))
    )
      break;
    if (
      (python && ['-X', '-W', '--check-hash-based-pycs'].includes(arg)) ||
      (powershell && /^-(executionpolicy|windowstyle|inputformat|outputformat)$/i.test(arg))
    ) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (scriptName.test(arg)) paths.push(arg);
    // Trailing .py arguments to a generator may be data or outputs, not executed code.
    if (
      python ||
      powershell ||
      shell ||
      (node &&
        !args.includes('--test') &&
        !['-r', '--require', '--import', '--loader'].includes(args[i - 1]))
    )
      break;
  }
  return paths;
}

export function* reviewTargets(
  root: string,
  command: string,
  start: ReviewLocation = { directory: '' },
): Generator<SourceTarget> {
  let location = start;
  const stack: ReviewLocation[] = [];
  const ambiguous: ReviewLocation = { directory: '', problem: 'ambiguous' };
  let previous = '&&';
  for (const { words, operator, uncertain } of segments(command)) {
    // A failed earlier cd can reach an OR branch or an unconditional command
    // with the original cwd. Never pick one of the possible directories.
    if (previous !== '&&' && location !== start) location = ambiguous;
    previous = operator;
    if (!words.length) continue;
    const [raw, ...args] = words;
    const program = executable(raw);
    if (['cd', 'chdir', 'pushd', 'popd'].includes(raw.toLowerCase())) {
      if (program === 'pushd') stack.push(location);
      if (/^\/d$/i.test(args[0] || '')) args.shift();
      if (uncertain || operator !== '&&') location = ambiguous;
      else if (program === 'popd') location = (!args.length && stack.pop()) || ambiguous;
      else location = args.length === 1 ? literalLocation(root, location, args[0]) : ambiguous;
      continue;
    }
    if (
      /^(?:cd[.\\/]|[a-z]:$|set-location$)/i.test(raw) ||
      (uncertain && /\b(?:cd|chdir|pushd|popd)\b/i.test(words.join(' ')))
    )
      location = ambiguous;
    let here = uncertain ? ambiguous : location;
    if (['npm', 'pnpm', 'yarn'].includes(program)) {
      if (['-v', '--version', '-h', '--help'].includes(args[0])) continue;
      if (['--prefix', '--dir', '--cwd', '-C'].includes(args[0])) {
        here = literalLocation(root, here, args[1] || '');
        args.splice(0, 2);
      }
      if (args[0]?.startsWith('-')) here = ambiguous;
      if (args[0] === 'run' || args[0] === 'run-script') args.shift();
      yield { kind: 'package', name: 'package.json', location: here, lifecycle: args[0] };
    } else if (!['echo', 'rem', 'printf', 'type', 'cat'].includes(program)) {
      const paths =
        scriptName.test(raw) && !/^(?:node|python|py)\.cmd$/i.test(raw)
          ? [raw]
          : scripts(program, args);
      for (const name of paths) yield { kind: 'script', location: here, name };
      if (program === 'node' && (paths.length || args.includes('--test')))
        yield {
          kind: 'node',
          location: here,
          name: 'package.json',
          discoverTests: !paths.length && args.includes('--test'),
        };
    }
  }
}
