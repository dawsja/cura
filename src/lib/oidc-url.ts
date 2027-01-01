const DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_DISCOVERY_BYTES = 1024 * 1024;

export function parseOidcUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${label}_invalid_url`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${label}_http_or_https_required`);
  }
  if (url.username || url.password) {
    throw new Error(`${label}_credentials_forbidden`);
  }
  return url;
}

async function readBoundedJson(response: Response): Promise<Record<string, unknown>> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_DISCOVERY_BYTES) {
    throw new Error('discovery_doc_too_large');
  }
  if (!response.body) throw new Error('discovery_doc_invalid_json');

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DISCOVERY_BYTES) throw new Error('discovery_doc_too_large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('discovery_doc_invalid_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('discovery_doc_invalid_json');
  }
  return parsed as Record<string, unknown>;
}

/** Fetch an OIDC discovery document using standard OS DNS and validate its endpoint URLs. */
export async function fetchOidcDiscovery(value: string): Promise<Record<string, unknown>> {
  const url = parseOidcUrl(value, 'discovery_url');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`discovery_doc_unreachable_${response.status}`);
    const doc = await readBoundedJson(response);

    const endpointNames = [
      'authorization_endpoint',
      'token_endpoint',
      'userinfo_endpoint',
      'jwks_uri',
    ] as const;
    for (const name of endpointNames) {
      const endpoint = doc[name];
      if (endpoint === undefined && (name === 'authorization_endpoint' || name === 'token_endpoint')) {
        throw new Error('discovery_doc_missing_endpoints');
      }
      if (endpoint !== undefined) {
        if (typeof endpoint !== 'string' || endpoint.length === 0) {
          throw new Error(`discovery_doc_invalid_${name}`);
        }
        parseOidcUrl(endpoint, name);
      }
    }
    return doc;
  } catch (err) {
    if (controller.signal.aborted) throw new Error('discovery_doc_timeout');
    if (err instanceof Error && err.message.startsWith('discovery_')) throw err;
    if (err instanceof Error && /^(authorization_endpoint|token_endpoint|userinfo_endpoint|jwks_uri)_/.test(err.message)) {
      throw err;
    }
    throw new Error(`discovery_doc_unreachable_${err instanceof Error ? err.message : 'network_error'}`);
  } finally {
    clearTimeout(timeout);
  }
}
