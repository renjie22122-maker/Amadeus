let csrf = '';
export function localLabOrigin() {
  return (
    typeof window !== 'undefined' &&
    window === window.top &&
    ['http:', 'https:'].includes(window.location.protocol) &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname)
  );
}
const labExportPath = /^\/api\/lab\/exports\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export function canDownloadLabExport(path: string) {
  return localLabOrigin() && labExportPath.test(path);
}
export async function downloadLabExport(
  path: string,
  source: { runId: string; conversationId: string },
) {
  if (!csrf || !canDownloadLabExport(path)) throw new Error('Unavailable');
  const response = await fetch(path, {
    method: 'POST',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(source),
    signal: AbortSignal.timeout(20000),
  });
  const name = response.headers
    .get('Content-Disposition')
    ?.match(/^attachment; filename="(lab-W[1-9]\d{0,3}-v\d+\.(?:json|md|csv))"$/)?.[1];
  if (
    !response.ok ||
    !name ||
    response.headers.get('Content-Type')?.split(';')[0] !== 'application/octet-stream'
  )
    throw new Error('Invalid export');
  const link = document.createElement('a');
  const url = URL.createObjectURL(await response.blob());
  try {
    link.href = url;
    link.download = name;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
const stateResponses = new Map<string, { etag: string; value: unknown }>();
export function streamReadAloud(
  conversationId: string,
  serviceId: string,
  text: string,
  signal: AbortSignal,
) {
  return fetch('/api/conversations/' + encodeURIComponent(conversationId) + '/read-aloud', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify({ serviceId, text }),
    signal,
  });
}
async function requestApi<T = any>(
  path: string,
  body?: unknown,
  method?: string,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<T> {
  const stateKey =
    body === undefined && (!method || method === 'GET') && /^\/state\?view=(shell|full)$/.test(path)
      ? path
      : undefined;
  const cached = stateKey ? stateResponses.get(stateKey) : undefined;
  const headers = { ...(cached ? { 'If-None-Match': cached.etag } : {}), ...extraHeaders };
  const response = await fetch('/api' + path, {
    signal:
      body instanceof FormData && path.startsWith('/upload?')
        ? signal
        : AbortSignal.any([
            AbortSignal.timeout(
              path === '/media/local-voice/preview'
                ? 170000
                : (path.startsWith('/knowledge/index-status?') ||
                      /^\/attachments\/[^?]+\?view=office&/.test(path)) &&
                    body === undefined
                  ? 125000 // Read-only worker has its own 120s deadline; other UI requests stay short.
                  : body === undefined
                    ? 20000
                    : 120000,
            ),
            ...(signal ? [signal] : []),
          ]),
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers:
      body === undefined || body instanceof FormData
        ? { 'X-CSRF-Token': csrf, ...headers }
        : { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, ...headers },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  if (response.status === 304 && cached) return cached.value as T;
  const value = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(value.error || 'Request failed'), { status: response.status });
  const etag = response.headers.get('etag');
  if (stateKey && etag) stateResponses.set(stateKey, { etag, value });
  return value;
}
export async function api<T = any>(
  path: string,
  body?: unknown,
  method?: string,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await requestApi<T>(path, body, method, extraHeaders, signal);
  } catch (error) {
    if (!signal?.aborted && error instanceof Error && error.name === 'TimeoutError') {
      const verb = method || (body === undefined ? 'GET' : 'POST');
      throw new Error(
        `API request timed out: ${verb} /api${path.split('?')[0]}. ${verb === 'GET' ? 'Refresh to retry this read.' : 'The result is unknown; inspect current state before retrying.'}`,
      );
    }
    throw error;
  }
}
let bootstrapping: Promise<any> | undefined;
export function bootstrap() {
  if (!bootstrapping) {
    bootstrapping = api('/bootstrap')
      .then((value) => {
        if (csrf !== value.csrf) stateResponses.clear();
        csrf = value.csrf;
        return value;
      })
      .finally(() => {
        bootstrapping = undefined;
      });
  }
  return bootstrapping;
}
