// Optional local-only distribution endpoint for the single preview APK, not a file browser.
import { createServer } from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const config = readFileSync(new URL('android/app/build.gradle', import.meta.url), 'utf8');
const version = config.match(/versionName\s+'([\d.]+)-preview'/)?.[1];
if (!version) throw new Error('Missing Android preview version');
const variant = process.argv.includes('--parallel') ? 'parallel' : 'update';
const name = `Amadeus-Mobile-${version}-${variant}.apk`;
const file = fileURLToPath(new URL(`../release/${name}`, import.meta.url));
createServer((req, res) => {
  if (!['GET', 'HEAD'].includes(req.method) || req.url !== '/Amadeus.apk') {
    res.writeHead(404);
    res.end();
    return;
  }
  try {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': statSync(file).size,
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') res.end();
    else
      createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res);
  } catch {
    res.writeHead(404);
    res.end();
  }
}).listen(8822, '127.0.0.1');
