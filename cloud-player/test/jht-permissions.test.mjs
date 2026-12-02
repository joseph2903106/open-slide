import assert from 'node:assert/strict';
import test from 'node:test';
import { createJhtAuthorizer } from '../lib/jht-permissions.mjs';
import { PermissionServiceError } from '../lib/permissions.mjs';

const deck = '4a7043ac-8884-4ca3-9b2b-18f67fc9e816';
const otherDeck = 'edd57d4c-97e9-44fb-b088-f99ee30fa900';
const email = 'viewer@example.test';
const verifiedSession = (...features) => ({
  email,
  permissions: JSON.stringify({ v: 1, p: { openslide: features } }),
});

test('JHT create is determined by the collection feature', async () => {
  const authorize = createJhtAuthorizer();
  assert.equal(await authorize({ session: verifiedSession('create'), action: 'create' }), true);
  assert.equal(await authorize({ session: verifiedSession('read'), action: 'create' }), false);
  await assert.rejects(
    authorize({ session: verifiedSession('create'), action: 'create', deckId: deck }),
    TypeError,
  );
  await assert.rejects(
    authorize.many({ session: verifiedSession('create'), action: 'create', deckIds: [deck] }),
    TypeError,
  );
});

test('API mode requires both coarse JHT permissions and matching deck decisions', async () => {
  const checks = [];
  const externalAuthorize = async (query) => {
    checks.push(query);
    return query.deckId === deck;
  };
  externalAuthorize.many = async (query) => {
    checks.push(query);
    return new Set([deck]);
  };
  const authorize = createJhtAuthorizer({ externalAuthorize });
  const session = verifiedSession('read');
  assert.equal(await authorize({ session, action: 'read', deckId: deck }), true);
  assert.equal(await authorize({ session, action: 'read', deckId: otherDeck }), false);
  assert.equal(await authorize({ session, action: 'update', deckId: deck }), false);
  assert.deepEqual(
    await authorize.many({ session, action: 'read', deckIds: [deck, deck, otherDeck] }),
    new Set([deck]),
  );
  assert.deepEqual(
    await authorize.many({ session, action: 'read', deckIds: [otherDeck] }),
    new Set(),
  );
  assert.deepEqual(checks, [
    { email, action: 'read', deckId: deck },
    { email, action: 'read', deckId: otherDeck },
    { email, action: 'read', deckIds: [deck, otherDeck] },
    { email, action: 'read', deckIds: [otherDeck] },
  ]);
});

test('claims mode accepts only an exact JHT feature for the requested deck and action', async () => {
  const authorize = createJhtAuthorizer({ mode: 'claims' });
  const session = verifiedSession('read', `read-${deck}`, `delete-${deck}`, 'read-*');
  assert.equal(await authorize({ session, action: 'read', deckId: deck }), true);
  assert.equal(await authorize({ session, action: 'read', deckId: otherDeck }), false);
  assert.equal(await authorize({ session, action: 'delete', deckId: deck }), false);
  assert.equal(
    await authorize({ session: verifiedSession('update'), action: 'update', deckId: deck }),
    false,
  );
  assert.equal(
    await authorize({
      session: verifiedSession('delete', `delete-${deck}`),
      action: 'delete',
      deckId: deck,
    }),
    true,
  );
  assert.deepEqual(
    await authorize.many({ session, action: 'read', deckIds: [otherDeck, deck, deck] }),
    new Set([deck]),
  );
  await assert.rejects(authorize({ session, action: 'read', deckId: `${deck}\n` }), TypeError);
});

test('missing or malformed signed JHT permission claims do not grant privileges', async () => {
  const authorize = createJhtAuthorizer({ mode: 'claims' });
  for (const permissions of [
    undefined,
    '{',
    JSON.stringify({ v: '1', p: { openslide: ['read', `read-${deck}`] } }),
    JSON.stringify({ v: 1, p: { 'open-slide': ['read', `read-${deck}`] } }),
    JSON.stringify({ v: 1, p: { openslide: ['read', `read-${deck}`, null] } }),
  ]) {
    const session = { email, permissions };
    assert.equal(await authorize({ session, action: 'read', deckId: deck }), false);
    assert.deepEqual(await authorize.many({ session, action: 'read', deckIds: [deck] }), new Set());
  }
});

test('misconfigured or failed deck authority never falls back to signed coarse permissions', async () => {
  const session = verifiedSession('read', `read-${deck}`);
  const request = { session, action: 'read', deckId: deck };
  await assert.rejects(createJhtAuthorizer()(request), PermissionServiceError);
  const unavailable = createJhtAuthorizer({
    externalAuthorize: async () => {
      throw new PermissionServiceError('Service unavailable');
    },
  });
  await assert.rejects(unavailable(request), PermissionServiceError);
  const unexpected = createJhtAuthorizer({ externalAuthorize: async () => 'allowed' });
  assert.equal(await unexpected(request), false);
  await assert.rejects(
    unexpected.many({ session, action: 'read', deckIds: [deck] }),
    PermissionServiceError,
  );
  assert.throws(() => createJhtAuthorizer({ mode: 'unsupported' }), TypeError);
});
