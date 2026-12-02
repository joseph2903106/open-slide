import { idPattern } from './http.mjs';
import { PermissionServiceError } from './permissions.mjs';

const deckActions = new Set(['read', 'update', 'delete']);
const isDeckId = (id) => typeof id === 'string' && idPattern.exec(id)?.[0] === id;

function featuresFor(session, action) {
  if (
    typeof session?.email !== 'string' ||
    !session.email ||
    typeof session.permissions !== 'string'
  ) {
    return null;
  }
  try {
    const claims = JSON.parse(session.permissions);
    if (
      claims?.v !== 1 ||
      !Object.hasOwn(claims, 'p') ||
      !Object.hasOwn(claims.p ?? {}, 'openslide')
    ) {
      return null;
    }
    const { openslide } = claims.p;
    if (
      !Array.isArray(openslide) ||
      !openslide.every((feature) => typeof feature === 'string') ||
      !openslide.includes(action)
    ) {
      return null;
    }
    return openslide;
  } catch {
    return null;
  }
}

export function createJhtAuthorizer({ externalAuthorize, mode = 'api' } = {}) {
  if (mode !== 'api' && mode !== 'claims') throw new TypeError('Unknown JHT authorization mode');

  async function authorize({ session, action, deckId = null }) {
    if (action === 'create') {
      if (deckId !== null) throw new TypeError('Create requires collection scope');
      return featuresFor(session, action) !== null;
    }
    if (!deckActions.has(action) || !isDeckId(deckId)) {
      throw new TypeError('A valid deck action and ID are required');
    }
    const features = featuresFor(session, action);
    if (!features) return false;
    if (mode === 'claims') return features.includes(`${action}-${deckId}`);
    if (typeof externalAuthorize !== 'function') {
      throw new PermissionServiceError('JHT deck authorization service is not configured');
    }
    return (await externalAuthorize({ email: session.email, action, deckId })) === true;
  }

  authorize.many = async ({ session, action, deckIds }) => {
    if (!deckActions.has(action) || !Array.isArray(deckIds) || !deckIds.every(isDeckId)) {
      throw new TypeError('A valid deck action and IDs are required');
    }
    const features = featuresFor(session, action);
    if (!features || deckIds.length === 0) return new Set();
    if (mode === 'claims') {
      const scopedFeatures = new Set(features);
      return new Set(deckIds.filter((id) => scopedFeatures.has(`${action}-${id}`)));
    }
    if (typeof externalAuthorize?.many !== 'function') {
      throw new PermissionServiceError('JHT deck authorization service is not configured');
    }
    const distinctIds = [...new Set(deckIds)];
    const allowed = await externalAuthorize.many({
      email: session.email,
      action,
      deckIds: distinctIds,
    });
    if (!(allowed instanceof Set)) throw new PermissionServiceError('Invalid JHT deck decisions');
    return new Set(distinctIds.filter((id) => allowed.has(id)));
  };

  return authorize;
}
