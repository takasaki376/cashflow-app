import { beforeAll, describe, expect, it } from 'vitest';
import {
  accessConfigFromEnv, extractAccessToken, validateAccessClaims, verifyAccessJwt,
  type AccessClaims, type AccessConfig,
} from './access';

const config: AccessConfig = {
  teamDomain: 'myteam.cloudflareaccess.com',
  aud: 'aud-tag-123',
  allowedEmail: 'owner@example.jp',
};
const NOW = 1_800_000_000;
const validClaims = (): AccessClaims => ({
  iss: 'https://myteam.cloudflareaccess.com',
  aud: 'aud-tag-123',
  exp: NOW + 3600,
  nbf: NOW - 60,
  email: 'owner@example.jp',
});

describe('accessConfigFromEnv (fail closed)', () => {
  it('rejects placeholders and missing values', () => {
    expect(accessConfigFromEnv({})).toBeNull();
    expect(accessConfigFromEnv({
      ACCESS_TEAM_DOMAIN: 'yourteam.cloudflareaccess.com',
      ACCESS_AUD: 'REPLACE_WITH_ACCESS_AUD_TAG',
      ALLOWED_EMAIL: 'you@example.com',
    })).toBeNull();
    expect(accessConfigFromEnv({
      ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      ACCESS_AUD: 'aud-tag-123',
    })).toBeNull();
    expect(accessConfigFromEnv({
      ACCESS_TEAM_DOMAIN: 'evil.example.com',
      ACCESS_AUD: 'aud-tag-123',
      ALLOWED_EMAIL: 'owner@example.jp',
    })).toBeNull();
  });
  it('accepts real values and normalizes the team domain', () => {
    expect(accessConfigFromEnv({
      ACCESS_TEAM_DOMAIN: 'https://MyTeam.cloudflareaccess.com/',
      ACCESS_AUD: 'aud-tag-123',
      ALLOWED_EMAIL: 'owner@example.jp',
    })).toEqual(config);
  });
});

describe('extractAccessToken', () => {
  it('prefers the header, falls back to the cookie', () => {
    expect(extractAccessToken('header-token', 'CF_Authorization=cookie-token'))
      .toBe('header-token');
    expect(extractAccessToken(undefined, 'other=1; CF_Authorization=cookie-token; x=2'))
      .toBe('cookie-token');
    expect(extractAccessToken(undefined, 'other=1')).toBeNull();
    expect(extractAccessToken(undefined, undefined)).toBeNull();
  });
});

describe('validateAccessClaims', () => {
  it('accepts valid claims (aud as array, email case-insensitive)', () => {
    expect(validateAccessClaims(validClaims(), config, NOW)).toBe(true);
    expect(validateAccessClaims(
      { ...validClaims(), aud: ['other', 'aud-tag-123'], email: 'Owner@Example.jp' },
      config, NOW,
    )).toBe(true);
  });
  it('rejects wrong issuer, audience, expiry, nbf and email', () => {
    const cases: AccessClaims[] = [
      { ...validClaims(), iss: 'https://other.cloudflareaccess.com' },
      { ...validClaims(), aud: 'different-aud' },
      { ...validClaims(), exp: NOW - 3600 },
      { ...validClaims(), exp: undefined },
      { ...validClaims(), nbf: NOW + 3600 },
      { ...validClaims(), email: 'someone-else@example.jp' },
      { ...validClaims(), email: undefined },
    ];
    for (const claims of cases) {
      expect(validateAccessClaims(claims, config, NOW)).toBe(false);
    }
  });
});

describe('verifyAccessJwt (RS256 signature)', () => {
  let privateKey: CryptoKey;
  let publicJwk: JsonWebKey;
  const KID = 'test-kid-1';

  const b64url = (data: Uint8Array | string): string => {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const sign = async (claims: AccessClaims, kid = KID): Promise<string> => {
    const input = `${b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }))}`
      + `.${b64url(JSON.stringify(claims))}`;
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(input),
    );
    return `${input}.${b64url(new Uint8Array(signature))}`;
  };
  const certsFetch = (async () => new Response(
    JSON.stringify({ keys: [{ ...publicJwk, kid: KID }] }),
    { headers: { 'content-type': 'application/json' } },
  )) as typeof fetch;

  beforeAll(async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
      },
      true, ['sign', 'verify'],
    );
    privateKey = pair.privateKey;
    publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  });

  it('accepts a correctly signed token', async () => {
    const token = await sign(validClaims());
    expect(await verifyAccessJwt(token, config, certsFetch, NOW)).toBe(true);
  });
  it('rejects a tampered payload', async () => {
    const token = await sign(validClaims());
    const [head, , signature] = token.split('.');
    const forged = `${head}.${b64url(JSON.stringify(
      { ...validClaims(), email: 'owner@example.jp', exp: NOW + 999999 },
    ))}.${signature}`;
    expect(await verifyAccessJwt(forged, config, certsFetch, NOW)).toBe(false);
  });
  it('rejects expired / wrong-audience tokens even when signed', async () => {
    expect(await verifyAccessJwt(
      await sign({ ...validClaims(), exp: NOW - 3600 }), config, certsFetch, NOW,
    )).toBe(false);
    expect(await verifyAccessJwt(
      await sign({ ...validClaims(), aud: 'nope' }), config, certsFetch, NOW,
    )).toBe(false);
  });
  it('rejects unknown kid and malformed tokens', async () => {
    expect(await verifyAccessJwt(
      await sign(validClaims(), 'unknown-kid'), config, certsFetch, NOW,
    )).toBe(false);
    expect(await verifyAccessJwt('not-a-jwt', config, certsFetch, NOW)).toBe(false);
  });
});
