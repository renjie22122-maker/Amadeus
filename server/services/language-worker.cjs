// In-process LSP transport over a disposable worker port. All project reads come
// from the broker. Never load project tsconfig hooks, plugins, or installed packages.
const { workerData, parentPort } = require('node:worker_threads');
const ts = require('typescript');
const { join, dirname } = require('node:path');
const { readFileSync } = require('node:fs');
const { documents, request, limit } = workerData;
const options = {
  allowJs: true,
  checkJs: true,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  jsx: ts.JsxEmit.Preserve,
  types: [],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022,
};
const lib = dirname(require.resolve('typescript'));
const files = new Map(documents.map((d) => [d.path, d]));
const snapshots = new Map();
const builtin = /^\/lib\/lib(?:\.[a-z0-9-]+)*\.d\.ts$/;
function read(file) {
  if (files.has(file)) return files.get(file).text;
  if (!builtin.test(file)) return undefined;
  try {
    return readFileSync(join(lib, file.slice(5)), 'utf8');
  } catch {
    return undefined;
  }
}
const host = {
  getCompilationSettings: () => options,
  getScriptFileNames: () => [...files.keys()],
  getScriptVersion: () => '1',
  getCurrentDirectory: () => '/src',
  getDefaultLibFileName: () => '/lib/' + ts.getDefaultLibFileName(options),
  fileExists: (f) => files.has(f) || builtin.test(f),
  readFile: read,
  getDirectories: () => [],
  readDirectory: () => [],
  useCaseSensitiveFileNames: () => true,
  directoryExists: (dir) =>
    dir === '/lib' || [...files.keys()].some((f) => f.startsWith(dir + '/')),
  getScriptSnapshot(file) {
    if (!snapshots.has(file)) {
      const body = read(file);
      if (body === undefined) return;
      snapshots.set(file, ts.ScriptSnapshot.fromString(body));
    }
    return snapshots.get(file);
  },
};
const service = ts.createLanguageService(host);
const program = service.getProgram();
const pos = (file, index) => {
  const p = program.getSourceFile(file).getLineAndCharacterOfPosition(index);
  return { line: p.line, character: p.character };
};
const range = (file, span) => ({
  start: pos(file, span.start),
  end: pos(file, span.start + span.length),
});
const location = (x) => ({ uri: files.get(x.fileName).uri, range: range(x.fileName, x.textSpan) });
const params = request.params;
const file = documents.find((d) => d.uri === params.textDocument.uri).path;
const source = program.getSourceFile(file);
function offset() {
  const { line, character } = params.position;
  const start = source.getLineStarts()[line];
  if (start === undefined || character > source.getLineEndOfPosition(start) - start)
    throw Error('POSITION');
  return start + character;
}
let total = 0,
  omitted = 0;
const collect = (items) => {
  total = items.length;
  return items.slice(0, limit);
};
function handle() {
  switch (request.method) {
    case 'textDocument/diagnostic': {
      const issues = [
        ...service.getSyntacticDiagnostics(file),
        ...service.getSemanticDiagnostics(file),
      ];
      return {
        kind: 'full',
        items: collect(issues).map((d) => ({
          range: range(file, { start: d.start || 0, length: d.length || 0 }),
          severity: d.category === ts.DiagnosticCategory.Error ? 1 : 2,
          source: 'ts',
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, '\n').slice(0, 700),
        })),
      };
    }
    case 'textDocument/hover': {
      const item = service.getQuickInfoAtPosition(file, offset());
      total = item ? 1 : 0;
      return item
        ? {
            contents: {
              kind: 'plaintext',
              value: ts.displayPartsToString(item.displayParts).slice(0, 2200),
            },
            range: range(file, item.textSpan),
          }
        : null;
    }
    case 'textDocument/definition':
    case 'textDocument/references': {
      const refs =
        (request.method.endsWith('definition')
          ? service.getDefinitionAtPosition(file, offset())
          : service.getReferencesAtPosition(file, offset())) || [];
      const local = refs.filter((x) => files.has(x.fileName));
      omitted = refs.length - local.length;
      return collect(local).map(location);
    }
    case 'textDocument/rename': {
      const index = offset(),
        info = service.getRenameInfo(file, index, { allowRenameOfImportPath: false });
      if (
        !info.canRename ||
        info.fileToRename ||
        !ts.isIdentifierText(params.newName, options.target) ||
        ts.stringToToken(params.newName) !== undefined
      )
        throw Error('RENAME');
      const refs = service.findRenameLocations(file, index, false, false, true) || [];
      if (!refs.length || refs.some((x) => !files.has(x.fileName))) throw Error('RENAME');
      const changes = Object.create(null);
      for (const r of collect(refs)) {
        const l = location(r);
        (changes[l.uri] ??= []).push({
          range: l.range,
          newText: (r.prefixText || '') + params.newName + (r.suffixText || ''),
        });
      }
      return { changes };
    }
    default:
      throw Error('METHOD');
  }
}
try {
  const result = handle();
  parentPort.postMessage({
    jsonrpc: '2.0',
    id: request.id,
    result,
    total,
    omitted,
    truncated: total > limit,
  });
} catch (e) {
  const reason =
    e.message === 'POSITION'
      ? 'Invalid UTF-16 position'
      : e.message === 'RENAME'
        ? 'This symbol cannot be renamed here, or newName is not a valid identifier.'
        : 'Language service could not analyze this snapshot';
  parentPort.postMessage({
    jsonrpc: '2.0',
    id: request.id,
    error: { code: -32602, message: reason },
  });
} finally {
  service.dispose();
}
