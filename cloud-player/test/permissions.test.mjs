import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthorizer, PermissionServiceError } from '../lib/permissions.mjs';

const endpoint = 'https://permissions.example.test/adapter/check';
const token = 'test-service-token';
const ceoDeck = '4a7043ac-8884-4ca3-9b2b-18f67fc9e816';
const sharedDeck = 'edd57d4c-97e9-44fb-b088-f99ee30fa900';
const ceo = 'ceo@example.test';
const viewer = 'viewer@example.test';

function mockAuthorizer(decide) {
  return createAuthorizer({
    url: endpoint,
    token,
    async fetchImpl(url, options) {
      assert.equal(url.href, endpoint);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.authorization, `Bearer ${token}`);
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.ok(options.signal instanceof AbortSignal);
      const body = JSON.parse(options.body);
      return Response.json({ decisions: decide(body) });
    },
  });
}

test('only explicit grants authorize an exact user, action and deck', async () => {
  const authorize = mockAuthorizer(({ email, checks }) =>
    checks
      .filter(
        (check) =>
          email === ceo && check.permission === 'openslide.read' && check.resourceId === ceoDeck,
      )
      .map((check) => ({ ...check, allowed: true })),
  );
  assert.equal(
    await authorize({ email: ' CEO@example.test ', action: 'read', deckId: ceoDeck }),
    true,
  );
  assert.equal(await authorize({ email: viewer, action: 'read', deckId: ceoDeck }), false);
  assert.equal(await authorize({ email: ceo, action: 'read', deckId: sharedDeck }), false);
  assert.equal(await authorize({ email: ceo, action: 'update', deckId: ceoDeck }), false);
  assert.equal(await authorize({ email: ceo, action: 'delete', deckId: ceoDeck }), false);
});

test('create is explicitly granted at collection scope', async () => {
  const authorize = mockAuthorizer(({ checks }) => {
    assert.deepEqual(checks, [
      { permission: 'openslide.create', resourceType: 'openslide.collection', resourceId: null },
    ]);
    return checks.map((check) => ({ ...check, allowed: true }));
  });
  assert.equal(await authorize({ email: ceo, action: 'create' }), true);
  await assert.rejects(authorize({ email: ceo, action: 'create', deckId: ceoDeck }), TypeError);
  await assert.rejects(authorize({ email: ceo, action: 'read' }), TypeError);
});

test('the catalog batches unique deck IDs and omits ungranted decks', async () => {
  const deckIds = Array.from(
    { length: 101 },
    (_, index) => `3a7043ac-8884-4ca3-9b2b-${String(index).padStart(12, '0')}`,
  );
  const batches = [];
  const granted = [deckIds[0], deckIds[100]];
  const authorize = mockAuthorizer(({ email, checks }) => {
    assert.equal(email, viewer);
    assert.ok(
      checks.every(
        (check) => check.permission === 'openslide.read' && check.resourceType === 'openslide.deck',
      ),
    );
    batches.push(checks.length);
    return checks.map((check) => ({ ...check, allowed: granted.includes(check.resourceId) }));
  });
  const allowed = await authorize.many({
    email: viewer,
    action: 'read',
    deckIds: [deckIds[0], ...deckIds],
  });
  assert.deepEqual(allowed, new Set(granted));
  assert.deepEqual(batches, [100, 1]);
});

test('account-wide, wrong-deck, wrong-action and duplicate decisions fail closed', async () => {
  const scenarios = [
    (check) => [
      { ...check, allowed: true, resourceType: 'openslide.collection', resourceId: null },
    ],
    (check) => [{ ...check, allowed: true, resourceId: sharedDeck }],
    (check) => [{ ...check, allowed: true, permission: 'openslide.update' }],
    (check) => [{ ...check, allowed: 'true' }],
    (check) => [
      { ...check, allowed: true },
      { ...check, allowed: false },
    ],
  ];
  for (const scenario of scenarios) {
    const authorize = mockAuthorizer(({ checks }) => scenario(checks[0]));
    await assert.rejects(
      authorize({ email: ceo, action: 'read', deckId: ceoDeck }),
      PermissionServiceError,
    );
  }
});

test('configuration, transport and protocol errors cannot authorize access', async () => {
  const request = { email: ceo, action: 'read', deckId: ceoDeck };
  const networkError = async () => {
    throw new Error('offline');
  };
  const configurations = [
    {},
    { url: 'http://permissions.example.test/adapter', token, fetchImpl: networkError },
    { url: endpoint, token, fetchImpl: networkError },
    { url: endpoint, token, fetchImpl: async () => new Response('unauthorized', { status: 401 }) },
    { url: endpoint, token, fetchImpl: async () => new Response('invalid JSON') },
    { url: endpoint, token, fetchImpl: async () => Response.json({ allowed: true }) },
  ];
  for (const configuration of configurations) {
    await assert.rejects(createAuthorizer(configuration)(request), PermissionServiceError);
  }
});
