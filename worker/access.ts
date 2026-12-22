/**
 * Cloudflare Access JWT verification.
 *
 * The `Cf-Access-Authenticated-User-Email` header alone is NOT trusted:
 * on routes that do not pass through Access (e.g. workers.dev) anyone can
 * forge it. Instead we verify the Access JWT (`Cf-Access-Jwt-Assertion`
 * header, or the `CF_Authorization` cookie) against the team's public keys.
 */

export interface AccessConfig {
  /** e.g. "yourteam.cloudflareaccess.com" (no scheme). */
  teamDomain: string;
  /** Application Audience (AUD) tag of the Access application. */
  aud: string;
  /** The only email allowed to use the API. */
  allowedEmail: string;
}

export interface AccessClaims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  email?: unknown;
  [key: string]: unknown;
}

const PLACEHOLDER = /^(|you@example\.com|yourteam(\.cloudflareaccess\.com)?|.*\bexample\.com\b.*|REPLACE.*|CHANGE.*)$/i;

export function normalizeTeamDomain(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Returns the config only when every value is present and not a placeholder.
 * In production a null result must fail closed (401 for every API request).
 */
export function accessConfigFromEnv(env: {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ALLOWED_EMAIL?: string;
}): AccessConfig | null {
  const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const aud = (env.ACCESS_AUD ?? '').trim();
  const allowedEmail = (env.ALLOWED_EMAIL ?? '').trim();
  if (!teamDomain.endsWith('.cloudflareaccess.com') || PLACEHOLDER.test(teamDomain)) return null;
  if (!aud || PLACEHOLDER.test(aud)) return null;
  if (!allowedEmail || PLACEHOLDER.test(allowedEmail) || !allowedEmail.includes('@')) return null;
  return { teamDomain, aud, allowedEmail };
}

/** Token from the Access header, falling back to the CF_Authorization cookie. */
export function extractAccessToken(
  headerValue: string | undefined,
  cookieHeader: string | undefined,
): string | null {
  if (headerValue?.trim()) return headerValue.trim();
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === 'CF_Authorization' && rest.length > 0) {
      const value = rest.join('=').trim();
      if (value) return value;
    }
  }
  return null;
}

function base64UrlDecode(segment: string): Uint8Array {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export interface ParsedJwt {
  header: { alg?: unknown; kid?: unknown; [key: string]: unknown };
  claims: AccessClaims;
  signingInput: string;
  signature: Uint8Array;
}

export function parseJwt(token: string): ParsedJwt | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
    return {
      header,
      claims,
      signingInput: `${parts[0]}.${parts[1]}`,
      signature: base64UrlDecode(parts[2]),
    };
  } catch {
    return null;
  }
}

const CLOCK_SKEW_SEC = 60;

/** Pure claim checks (signature is verified separately). */
export function validateAccessClaims(
  claims: AccessClaims,
  config: AccessConfig,
  nowSec: number,
): boolean {
  return validateAccessClaimsDetailed(claims, config, nowSec) === null;
}

/**
 * Same checks, returning a machine-readable reason for the first failure
 * (null when valid). Reasons name the failing check only; they never carry
 * configured or claimed values, so they are safe to return to the client
 * for diagnosing a misconfigured deployment.
 */
export function validateAccessClaimsDetailed(
  claims: AccessClaims,
  config: AccessConfig,
  nowSec: number,
): string | null {
  if (claims.iss !== `https://${config.teamDomain}`) return 'issuer_mismatch';
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(config.aud)) return 'audience_mismatch';
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec - CLOCK_SKEW_SEC) return 'token_expired';
  if (claims.nbf !== undefined
    && (typeof claims.nbf !== 'number' || claims.nbf > nowSec + CLOCK_SKEW_SEC)) return 'token_not_yet_valid';
  if (typeof claims.email !== 'string'
    || claims.email.toLowerCase() !== config.allowedEmail.toLowerCase()) return 'email_mismatch';
  return null;
}

interface JwksCacheEntry { keys: JsonWebKey[]; fetchedAtMs: number }
const jwksCache = new Map<string, JwksCacheEntry>();
const JWKS_CACHE_MS = 60 * 60 * 1000;

async function fetchJwks(
  teamDomain: string,
  fetchFn: typeof fetch,
  forceRefresh: boolean,
): Promise<JsonWebKey[]> {
  const cached = jwksCache.get(teamDomain);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < JWKS_CACHE_MS) {
    return cached.keys;
  }
  const res = await fetchFn(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`certs fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: JsonWebKey[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(teamDomain, { keys, fetchedAtMs: Date.now() });
  return keys;
}

/**
 * Full verification: RS256 signature against the team JWKS (selected by kid,
 * cached, refetched once on an unknown kid for key rotation) plus claims.
 */
export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  fetchFn: typeof fetch = fetch,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  return (await verifyAccessJwtDetailed(token, config, fetchFn, nowSec)) === null;
}

/** Same verification, returning the failure reason (null when valid). */
export async function verifyAccessJwtDetailed(
  token: string,
  config: AccessConfig,
  fetchFn: typeof fetch = fetch,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string | null> {
  const parsed = parseJwt(token);
  if (!parsed || parsed.header.alg !== 'RS256' || typeof parsed.header.kid !== 'string') {
    return 'malformed_token';
  }
  const claimReason = validateAccessClaimsDetailed(parsed.claims, config, nowSec);
  if (claimReason) return claimReason;
  try {
    for (const forceRefresh of [false, true]) {
      const keys = await fetchJwks(config.teamDomain, fetchFn, forceRefresh);
      const jwk = keys.find((k) => (k as { kid?: string }).kid === parsed.header.kid);
      if (!jwk) continue; // unknown kid: maybe rotated, refetch once
      const key = await crypto.subtle.importKey(
        'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
      );
      const ok = await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5', key,
        parsed.signature as BufferSource,
        new TextEncoder().encode(parsed.signingInput),
      );
      return ok ? null : 'signature_invalid';
    }
    return 'unknown_signing_key';
  } catch {
    return 'certs_unavailable';
  }
}
