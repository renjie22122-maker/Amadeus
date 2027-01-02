import { cp, readdir } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { build } from 'vite';

// Standalone Node needs real worker paths and its own native dependencies.
// Bundle only first-party ESM. Leave the development and shared server trees intact.
export async function bundleServer(source, destination) {
  const entries = [
    'server/main',
    'server/interactive-mcp',
    'server/services/desktop-native',
    'server/services/document-worker',
    'server/services/office-worker',
    'server/services/terminal-worker',
  ];
  if ((await readdir(destination)).length)
    throw Error('Expected an empty server staging directory');
  const result = await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    root: source,
    logLevel: 'warn',
    build: {
      ssr: true,
      target: 'node24',
      minify: false,
      reportCompressedSize: false,
      outDir: destination,
      emptyOutDir: false,
      rollupOptions: {
        input: Object.fromEntries(entries.map((name) => [name, join(source, name + '.js')])),
        external: (id) => !id.startsWith('.') && !isAbsolute(id) && !id.startsWith('\0'),
        output: {
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: 'server/chunks/[name]-[hash].js',
        },
        plugins: [
          {
            name: 'amadeus-server-asset-locations',
            // Preserve the original module's base for new URL(..., import.meta.url)
            // even when a shared chunk ends up in a different directory.
            resolveImportMeta(property, { moduleId, chunkId }) {
              if (property !== 'url') return null;
              const file = relative(source, moduleId).split(sep).join('/');
              if (file.startsWith('../') || isAbsolute(file))
                throw Error('Unexpected server module');
              const fromChunk = posix.relative(posix.dirname(chunkId), file);
              return 'new URL(' + JSON.stringify(fromChunk) + ', import.meta.url).href';
            },
          },
        ],
      },
    },
  });
  const files = new Set(result.output.map((item) => item.fileName));
  for (const name of entries) {
    if (!files.has(name + '.js')) throw Error('Missing server entry: ' + name);
  }
  await cp(source, destination, {
    recursive: true,
    filter: (path) => !/\.(?:js|map|csproj)$/i.test(path),
    force: false,
  });
  console.log('Desktop server built with', files.size, 'ES modules.');
}
