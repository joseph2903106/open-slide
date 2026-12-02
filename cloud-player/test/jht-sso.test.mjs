import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { createJhtSso, JhtSignInError } from '../lib/jht-sso.mjs';

const config = {
  portalUrl: 'https://portal.example.test/',
  tokenApiUrl: 'https://token.example.test/dev/',
  userPoolId: 'us-east-1_abc123',
  clientId: 'client123',
};
const callbackUrl = 'https://viewer.example.test/sso/callback';
const code = 'ab'.repeat(32);
const state = 'stateIdentifier-WXYZ-123456';
const kid = 'test-key';
const companyEmail = 'viewer@johnsonfitness.com';
const permissions = JSON.stringify({ v: 1, p: { openslide: ['read'] } });
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encoded = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function claims(overrides = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return {
    iss: `https://cognito-idp.us-east-1.amazonaws.com/${config.userPoolId}`,
    aud: config.clientId,
    token_use: 'id',
    sub: 'test-sub-456',
    jti: 'test-jti-123',
    iat,
    exp: iat + 300,
    email: companyEmail,
    email_verified: true,
    'custom:perms': permissions,
    ...overrides,
  };
}

function issue(payload) {
  const unsigned = `${encoded({ kid, alg: 'RS256' })}.${encoded(payload)}`;
  const signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

function build(fetchImpl) {
  const verifier = CognitoJwtVerifier.create({
    userPoolId: config.userPoolId,
    clientId: config.clientId,
    tokenUse: 'id',
  });
  verifier.cacheJwks({
    keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }],
  });
  return createJhtSso({ config, fetchImpl, verifier });
}

const tokenResponse = (idToken) => Response.json({ id_token: idToken, access_token: 'unused' });

test('JHT login preserves state and uses the exact callback', () => {
  const sso = build();
  const login = new URL(sso.loginUrl({ state, callbackUrl }));
  assert.equal(login.origin, 'https://portal.example.test');
  assert.equal(login.pathname, '/login');
  assert.deepEqual(
    [...login.searchParams],
    [
      ['redirect_uri', callbackUrl],
      ['state', state],
    ],
  );
  assert.throws(() => sso.loginUrl({ state: '', callbackUrl }), { status: 400 });
  assert.throws(() => createJhtSso({ config: { ...config, clientId: null } }), TypeError);
});

test('exchanges the one-time code and returns only verified identity context', async () => {
  const payload = claims({ email: 'Viewer@JohnsonFitness.com' });
  const sso = build(async (url, options) => {
    assert.equal(url.href, 'https://token.example.test/dev/token');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(options.body), { code });
    return tokenResponse(issue(payload));
  });
  await assert.rejects(sso.exchange({ code: 'bad' }), { status: 401 });
  assert.deepEqual(await sso.exchange({ code }), {
    email: companyEmail,
    sub: payload.sub,
    jti: payload.jti,
    iat: payload.iat,
    expiresAt: payload.exp * 1000,
    permissions,
  });
});

test('rejects altered, expired, foreign-audience, foreign-issuer and access tokens', async () => {
  const [head, , signature] = issue(claims()).split('.');
  const invalidTokens = [
    `${head}.${encoded(claims({ 'custom:perms': 'escalated' }))}.${signature}`,
    issue(claims({ exp: 1 })),
    issue(claims({ aud: 'wrong-client' })),
    issue(claims({ iss: 'https://issuer.example.test' })),
    issue(claims({ token_use: 'access' })),
  ];
  for (const token of invalidTokens) {
    await assert.rejects(build(() => tokenResponse(token)).exchange({ code }), { status: 401 });
  }
});

test('requires a verified company address', async () => {
  for (const overrides of [
    { email_verified: false },
    { email_verified: undefined },
    { email: 'viewer@johnsonfitness.com.example.test' },
  ]) {
    const sso = build(() => tokenResponse(issue(claims(overrides))));
    await assert.rejects(
      sso.exchange({ code }),
      (error) => error instanceof JhtSignInError && error.status === 403,
    );
  }
});

test('fails closed on invalid callback response and token API outages', async () => {
  const invalid = build(() => new Response(null, { status: 400 }));
  await assert.rejects(invalid.exchange({ code }), { status: 401 });
  for (const fetchImpl of [
    () => new Response(null, { status: 500 }),
    () => new Response('invalid JSON'),
    () => Response.json({ unrelated: true }),
    () => {
      throw new Error('offline');
    },
  ]) {
    await assert.rejects(build(fetchImpl).exchange({ code }), { status: 503 });
  }
});

test('checks JHT revocation and denies expired identities or invalid service responses', async () => {
  const { jti, sub, iat, exp } = claims();
  const identity = { jti, sub, iat, expiresAt: exp * 1000 };
  for (const revoked of [true, false, null]) {
    const sso = build(async (url, options) => {
      assert.equal(url.href, 'https://token.example.test/dev/check-revoked');
      assert.deepEqual(JSON.parse(options.body), { jti, sub, iat });
      return Response.json({ revoked });
    });
    assert.equal(await sso.isCurrent({ ...identity, expiresAt: 1 }), false);
    if (revoked === null) await assert.rejects(sso.isCurrent(identity), { status: 503 });
    else assert.equal(await sso.isCurrent(identity), !revoked);
  }
});
