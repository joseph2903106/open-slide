const actions = new Set(['create', 'read', 'update', 'delete']);
const deckIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const emailPattern = /^[^\s\p{Cc}@]+@[^\s\p{Cc}@]+$/u;
const checksPerRequest = 100;
const timeoutMillis = 5_000;

export class PermissionServiceError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'PermissionServiceError';
  }
}

export function createAuthorizer({ url, token, fetchImpl = fetch } = {}) {
  const requestDecisions = createDecisionClient(url, token, fetchImpl);

  async function authorize({ email, action, deckId = null }) {
    validateAction(action, deckId);
    const normalizedEmail = normalizeEmail(email);
    const allowed = await requestDecisions(normalizedEmail, [makeCheck(action, deckId)]);
    return allowed.has(deckId);
  }

  authorize.many = async ({ email, action, deckIds }) => {
    const normalizedEmail = normalizeEmail(email);
    if (!Array.isArray(deckIds) || !actions.has(action) || action === 'create') {
      throw new TypeError('Bulk checks require deck IDs and a deck action');
    }

    const distinctIds = [...new Set(deckIds)];
    const checks = distinctIds.map((deckId) => {
      validateAction(action, deckId);
      return makeCheck(action, deckId);
    });
    const allowed = new Set();
    for (let start = 0; start < checks.length; start += checksPerRequest) {
      const batch = await requestDecisions(
        normalizedEmail,
        checks.slice(start, start + checksPerRequest),
      );
      for (const deckId of batch) allowed.add(deckId);
    }
    return allowed;
  };

  return authorize;
}

function createDecisionClient(url, token, fetchImpl) {
  return async (email, checks) => {
    const endpoint = validateEndpoint(url, token);
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email, checks }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMillis),
      });
    } catch (cause) {
      throw new PermissionServiceError('Permission service request failed', { cause });
    }
    if (!response.ok) {
      throw new PermissionServiceError(`Permission service returned HTTP ${response.status}`);
    }
    try {
      return parseDecisions(await response.json(), checks);
    } catch (cause) {
      throw new PermissionServiceError('Permission service returned invalid decisions', { cause });
    }
  };
}

function validateEndpoint(url, token) {
  const endpoint = typeof url === 'string' && URL.canParse(url) ? new URL(url) : null;
  const loopback =
    endpoint?.hostname === 'localhost' ||
    endpoint?.hostname === '127.0.0.1' ||
    endpoint?.hostname === '[::1]';
  const https = endpoint?.protocol === 'https:';
  const localHttp = loopback && endpoint?.protocol === 'http:';
  if (
    (!https && !localHttp) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    typeof token !== 'string' ||
    !token.trim() ||
    /\s/.test(token)
  ) {
    throw new PermissionServiceError('Permission service configuration is missing or invalid');
  }
  return endpoint;
}

function normalizeEmail(email) {
  if (typeof email !== 'string') throw new TypeError('An authenticated email is required');
  const normalized = email.trim().toLowerCase();
  if (normalized.length > 254 || !emailPattern.test(normalized)) {
    throw new TypeError('An authenticated email is required');
  }
  return normalized;
}

function validateAction(action, deckId) {
  if (!actions.has(action)) throw new TypeError('Unknown slide permission');
  if (action === 'create') {
    if (deckId !== null) throw new TypeError('Create requires collection scope');
  } else if (typeof deckId !== 'string' || !deckIdPattern.test(deckId)) {
    throw new TypeError('A valid deck ID is required');
  }
}

function makeCheck(action, deckId) {
  return {
    permission: `openslide.${action}`,
    resourceType: deckId === null ? 'openslide.collection' : 'openslide.deck',
    resourceId: deckId,
  };
}

function parseDecisions(body, checks) {
  if (!Array.isArray(body?.decisions)) throw new TypeError('Expected a decisions array');
  const pending = new Map(checks.map((check) => [check.resourceId, check]));
  const allowed = new Set();
  for (const decision of body.decisions) {
    const check = pending.get(decision?.resourceId);
    if (
      !check ||
      decision.permission !== check.permission ||
      decision.resourceType !== check.resourceType ||
      typeof decision.allowed !== 'boolean'
    ) {
      throw new TypeError('Unexpected authorization decision');
    }
    pending.delete(decision.resourceId);
    if (decision.allowed) allowed.add(decision.resourceId);
  }
  return allowed;
}
