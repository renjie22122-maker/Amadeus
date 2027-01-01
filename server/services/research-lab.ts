import { inventoryProjection, inventoryReport } from './lab-inventory.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { NotStartedError } from '../foundation/errors.js';
import type { FilePort } from '../contracts/ports.js';
import { inside } from './paths.js';

export const labChecks = [
  'sample',
  'isolation',
  'package',
  'tsconfig',
  'mcp-sample',
  'mcp-inventory',
  'workspace',
] as const;
export type LabCheck = (typeof labChecks)[number];
export const labCommand = 'node --disable-proto=throw lab.cjs';
export const labImage = 'node:24-bookworm-slim';
export const labHash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

const manifest = z.object({
  private: z.boolean().optional(),
  packageManager: z.string().optional(),
  engines: z.object({ node: z.string().optional() }).optional(),
  scripts: z.record(z.string(), z.string()).optional(),
});
const compiler = z.object({
  compilerOptions: z
    .object({
      strict: z.boolean().optional(),
      noUncheckedIndexedAccess: z.boolean().optional(),
      noEmitOnError: z.boolean().optional(),
      skipLibCheck: z.boolean().optional(),
      forceConsistentCasingInFileNames: z.boolean().optional(),
    })
    .optional(),
  extends: z.union([z.string(), z.array(z.string())]).optional(),
});
function flags(check: LabCheck, data: unknown) {
  if (check === 'mcp-sample' || check === 'mcp-inventory')
    return inventoryProjection(data, check === 'mcp-sample');
  if (check === 'isolation') return {};
  if (check === 'sample')
    return { private: true, managerPinned: false, engineSpecified: true, lifecycle: true };
  if (check === 'package') {
    const d = manifest.parse(data);
    return {
      private: d.private === true,
      managerPinned: /^(?:npm|pnpm|yarn|bun)@\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(
        d.packageManager ?? '',
      ),
      engineSpecified: !!d.engines?.node?.trim(),
      lifecycle: ['preinstall', 'install', 'postinstall', 'prepare'].some(
        (n) => !!d.scripts?.[n]?.trim(),
      ),
    };
  }
  const d = compiler.parse(data),
    o = d.compilerOptions;
  return {
    strict: o?.strict === true,
    indexCheck: o?.noUncheckedIndexedAccess === true,
    noEmitOnError: o?.noEmitOnError === true,
    skipLibCheck: o?.skipLibCheck === true,
    casing: o?.forceConsistentCasingInFileNames === true,
    inherits: d.extends !== undefined,
  };
}

function parseDocument(bytes: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed: unknown = JSON.parse(text);
  const keys: Set<string>[] = [];
  // Decode escaped property names before comparing; JSON.parse alone hides duplicates.
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (m[0] === '{') keys.push(new Set());
    else if (m[0] === '}') keys.pop();
    else if (m[1]) {
      const name: string = JSON.parse(m[0].slice(0, -1));
      const level = keys.at(-1)!;
      if (level.has(name)) throw Error();
      level.add(name);
    }
    if (keys.length > 48) throw Error();
  }
  return parsed;
}
export async function labInput(check: LabCheck, file: string | undefined, files: FilePort) {
  if (check === 'workspace')
    throw new NotStartedError('LAB_SCOPE', 'Select a workspace action locally.');
  if (!bundledWorker && (check === 'mcp-inventory' || check === 'mcp-sample'))
    throw new NotStartedError(
      'LAB_UNAVAILABLE',
      'The offline inventory component is missing. Repair the installation.',
    );
  if (!file) return { digest: undefined, projected: JSON.stringify(flags(check, {})) };
  try {
    const { digest, document } = await readLabDocument(file, files);
    return { digest, projected: JSON.stringify(flags(check, document)) };
  } catch {
    throw new NotStartedError(
      'LAB_INPUT',
      'Check the file schema, size, encoding and path. No file contents were exported.',
    );
  }
}
export async function readLabDocument(file: string, files: FilePort) {
  try {
    const target = await files.resolve(file);
    const before = await lstat(target, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 131072n)
      throw Error();
    const bytes = await files.readBytes(file, 131072);
    const verified = await files.resolve(file),
      after = await lstat(verified, { bigint: true });
    if (
      verified !== target ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.nlink !== 1n ||
      BigInt(bytes.length) !== before.size ||
      before.size !== after.size
    )
      throw Error();
    return {
      digest: labHash(bytes),
      document: parseDocument(bytes),
    };
  } catch {
    throw new NotStartedError(
      'LAB_INPUT',
      'Choose one stable, unlinked project file with valid UTF-8 JSON (no comments or duplicate keys), at most 128 KiB. No file contents were exported.',
    );
  }
}

// Only this fixed program and booleans reach the disposable container. No user
// code, commands, names, values, host environment, or repository are mounted.
// A damaged optional component must not stop ordinary conversations or
// the original lab checks. Missing worker => refuse the MCP check only.
function loadBundledWorker() {
  try {
    return readFileSync(new URL('./lab-mcp.cjs', import.meta.url), 'utf8');
  } catch {
    return '';
  }
}
const bundledWorker = loadBundledWorker();
export const labWorkerAvailable = !!bundledWorker;
const program =
  bundledWorker +
  String.raw`

const fs=require('node:fs');
const text=p=>fs.readFileSync(p,'utf8');
const mounts=text('/proc/self/mountinfo').split('\n').map(l=>l.split(' '));
const mount=p=>mounts.find(r=>r[4]===p);
const ro=p=>!!mount(p)?.[5].split(',').includes('ro');
const temporary=p=>mount(p)?.[mount(p).indexOf('-')+1]==='tmpfs';
const status=text('/proc/self/status');
const isolation={
  nonRoot:process.getuid()>0&&process.getgid()>0,
  capsDropped:/^CapEff:\s+0+$/m.test(status),
  noNewPrivileges:/^NoNewPrivs:\s+1$/m.test(status),
  onlyLoopback:fs.readdirSync('/sys/class/net').join(',')==='lo',
  readOnlyRoot:ro('/'),
  readOnlySample:ro('/amadeus-source'),
  volatileWorkspace:temporary('/workspace')&&temporary('/tmp'),
  inputsOnly:fs.readdirSync('/amadeus-source').sort().join(',')==='facts.json,lab.cjs'
};
const flags=JSON.parse(text('facts.json'));
const review=[];
if('private' in flags){
 if(!flags.private)review.push('publication-intent');
 if(!flags.managerPinned)review.push('package-manager-version');
 if(!flags.engineSpecified)review.push('node-version');
 if(flags.lifecycle)review.push('install-hooks');
}
if('strict' in flags){
 if(!flags.strict)review.push('strict-mode');
 if(!flags.indexCheck)review.push('index-access');
 if(!flags.noEmitOnError)review.push('emit-on-errors');
 if(flags.skipLibCheck)review.push('skipped-library-checks');
 if(!flags.casing)review.push('file-name-casing');
 if(flags.inherits)review.push('inherited-options');
}
const report={isolation,review};
function finish(){
  fs.writeFileSync('/workspace/report.json',JSON.stringify(report),{flag:'wx'});
  console.log(text('/workspace/report.json'));
}
if (!flags.inventory || !Object.values(isolation).every(Boolean)) finish();
else if(process.argv[2]==='worker') worker(flags.inventory);
else collect().then(summary=>{report.inventory=summary;finish();}).catch(()=>{process.exitCode=1;});
`;
export const labProgramHash = labHash(program);
const recommendations = {
  'publication-intent':
    'Confirm whether this package should be publishable. For internal-only packages consider private=true.',
  'package-manager-version':
    'Record an exact supported packageManager version for reproducible builds.',
  'node-version': 'Declare supported Node versions in engines.node.',
  'install-hooks':
    'Check the declared install or prepare steps before installing dependencies. No scripts were executed.',
  'strict-mode': 'Check effective strict mode before adopting stricter type checks.',
  'index-access': 'Review unchecked index access and evaluate noUncheckedIndexedAccess.',
  'emit-on-errors':
    'Check the build gate for TypeScript errors before producing deployable output.',
  'skipped-library-checks': 'Confirm the compatibility tradeoff of skipLibCheck.',
  'file-name-casing': 'Check cross-platform file name casing consistency.',
  'inherited-options': 'This file inherits options. Parent configurations were not read.',
};
const report = z
  .object({
    isolation: z
      .object({
        nonRoot: z.boolean(),
        capsDropped: z.boolean(),
        noNewPrivileges: z.boolean(),
        onlyLoopback: z.boolean(),
        readOnlyRoot: z.boolean(),
        readOnlySample: z.boolean(),
        volatileWorkspace: z.boolean(),
        inputsOnly: z.boolean(),
      })
      .strict(),
    inventory: inventoryReport.optional(),
    review: z
      .array(
        z.enum(
          Object.keys(recommendations) as [
            keyof typeof recommendations,
            ...(keyof typeof recommendations)[],
          ],
        ),
      )
      .max(10),
  })
  .strict();
export function labReport(raw: string, mcp = false) {
  try {
    if (raw.length > 4096) return;
    const r = report.parse(JSON.parse(raw));
    const passed = Object.values(r.isolation).every(Boolean);
    if ((mcp && passed) !== !!r.inventory || (mcp && r.review.length)) return;
    return {
      ...(r.inventory ? { inventory: r.inventory } : {}),
      isolation: r.isolation,
      observationsPassed: Object.values(r.isolation).every(Boolean),
      review: r.review.map((code) => ({ code, action: recommendations[code] })),
    };
  } catch {
    return;
  }
}

export async function labWorkspace(projected: string, roots: string[]) {
  const temp = await realpath(tmpdir());
  for (const root of roots)
    if (inside(await realpath(root), temp))
      throw new NotStartedError(
        'LAB_OVERLAP',
        'Select a project outside the parent of temporary storage.',
      );
  const folder = await mkdtemp(join(temp, 'amadeus-lab-'));
  const original = await lstat(folder, { bigint: true });
  const expected = [
    ['facts.json', projected],
    ['lab.cjs', program],
  ];
  async function owner() {
    const st = await lstat(folder, { bigint: true });
    if (
      !st.isDirectory() ||
      st.isSymbolicLink() ||
      st.dev !== original.dev ||
      st.ino !== original.ino ||
      dirname(folder) !== temp ||
      relative(folder, await realpath(folder)) !== ''
    )
      throw new NotStartedError('LAB_STORAGE', 'Temporary workspace identity changed.');
  }
  async function dispose() {
    await owner();
    for (const [name] of expected)
      await unlink(join(folder, name)).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
    await rmdir(folder);
  }
  try {
    await owner();
    if (process.platform !== 'win32' && (original.mode & 0o077n) !== 0n) throw Error();
    for (const [name, body] of expected)
      await writeFile(join(folder, name), body, { flag: 'wx', mode: 0o600 });
    return {
      folder,
      dispose,
      async verify(snapshot: string | undefined) {
        if (
          !snapshot ||
          snapshot === folder ||
          relative(snapshot, await realpath(snapshot)) ||
          (await readdir(snapshot)).sort().join(',') !== 'facts.json,lab.cjs'
        )
          throw new NotStartedError('LAB_SNAPSHOT', 'Unexpected or missing disposable copy.');
        for (const [name, body] of expected) {
          const p = join(snapshot, name),
            st = await lstat(p);
          if (
            !st.isFile() ||
            st.nlink !== 1 ||
            st.isSymbolicLink() ||
            st.size !== Buffer.byteLength(body) ||
            (await readFile(p, 'utf8')) !== body
          )
            throw new NotStartedError('LAB_SNAPSHOT', 'The approved diagnostic copy changed.');
        }
      },
    };
  } catch {
    await dispose().catch(() => {});
    throw new NotStartedError('LAB_STORAGE', 'Cannot stage private temporary lab files.');
  }
}
