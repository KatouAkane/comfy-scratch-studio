import {
  COMFY_SCRATCH_CLIENT_CSRF_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_VALUE,
} from '../../shared/types.js';

function extractSingleHeaderToken(
  header: string | readonly string[] | undefined,
): string | null {
  if (header === undefined) return null;
  const rawList = Array.isArray(header) ? header : [header];
  if (rawList.length !== 1) return null;
  const single = rawList[0];
  if (typeof single !== 'string') return null;
  const parts = single.split(',').map((part) => part.trim());
  if (parts.length !== 1 || parts[0] === '') return null;
  return parts[0]!;
}

/**
 * Enforces strict single-value `Sec-Fetch-Site` validation when the header is present:
 * - Header MUST NOT be multi-valued (neither repeated array headers nor comma-separated values)
 * - Single trimmed lowercase value MUST be `'same-origin'` or `'none'`
 */
export function isAllowedWriteSecFetchSite(
  header: string | readonly string[] | undefined,
): boolean {
  const token = extractSingleHeaderToken(header);
  if (token === null) return false;
  const val = token.toLowerCase();
  return val === 'same-origin' || val === 'none';
}

/**
 * Verifies that a single-valued `Origin` header matches the request's `Host` authority
 * (and, when `expectedProtocol` is provided, strictly matches the server's actual transport
 * scheme `http:` or `https:` per PROJECT_RULES.md §6.3).
 */
export function isSameAuthorityWriteOrigin(
  originHeader: string | readonly string[] | undefined,
  hostHeader: string | readonly string[] | undefined,
  expectedProtocol?: 'http:' | 'https:',
): boolean {
  const origin = extractSingleHeaderToken(originHeader);
  const host = extractSingleHeaderToken(hostHeader);
  if (origin === null || host === null) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const originScheme =
    originUrl.protocol === 'https:'
      ? 'https:'
      : originUrl.protocol === 'http:'
        ? 'http:'
        : null;
  if (originScheme === null) return false;
  const authoritativeScheme = expectedProtocol ?? originScheme;
  if (originScheme !== authoritativeScheme) return false;
  let hostUrl: URL;
  try {
    hostUrl = new URL(`${authoritativeScheme}//${host}`);
  } catch {
    return false;
  }
  return hostUrl.hostname !== '' && originUrl.origin === hostUrl.origin;
}

/**
 * Enforces CSRF write fence across modern browsers (`Sec-Fetch-Site`), official/older DSH Desktop
 * Electron shells (`forwardWebRequest` stripping `Sec-Fetch-Site` & `Origin`), and plain-HTTP LAN
 * `dsh web` sessions (`window.isSecureContext === false` omitting `Sec-Fetch-Site`):
 * 1. If `Origin` is present, it MUST be single-valued and strictly same-origin with the trusted
 *    listener protocol (`http:` / `https:`) + `Host` authority.
 * 2. If `Sec-Fetch-Site` is present, it MUST pass `isAllowedWriteSecFetchSite` (`'same-origin'` or `'none'`).
 * 3. If `Sec-Fetch-Site` is absent (`undefined`), the request MUST carry single-valued
 *    `X-Comfy-Scratch-Client: 1` (non-CORS-safelisted custom header).
 */
export function isAllowedWriteRequestHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  options?: { readonly protocol?: 'http:' | 'https:' },
): boolean {
  if (headers['origin'] !== undefined) {
    const expectedProtocol = options?.protocol ?? 'http:';
    if (!isSameAuthorityWriteOrigin(headers['origin'], headers['host'], expectedProtocol)) {
      return false;
    }
  }
  const secFetchSite = headers['sec-fetch-site'];
  if (secFetchSite !== undefined) {
    return isAllowedWriteSecFetchSite(secFetchSite);
  }
  const csrfToken = extractSingleHeaderToken(headers[COMFY_SCRATCH_CLIENT_CSRF_HEADER]);
  return csrfToken === COMFY_SCRATCH_CLIENT_CSRF_VALUE;
}
