import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { check, HttpError } from './http.mjs';

const timeoutMillis = 2_000;
const codePattern = /^[a-f0-9]{64}$/;
const statePattern = /^[A-Za-z0-9_-]{16,128}$/;
const credentialError = '公司登入連結已失效，請重新登入。';
const serviceError = '公司登入服務暫時無法使用，請稍後再試。';
const domainPattern = /^[^\s\p{Cc}@]+@johnsonfitness\.com$/u;
const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 255;

export class JhtSignInError extends HttpError {}

function readHttps(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) {
    throw new TypeError('JHT SSO requires a valid HTTPS URL');
  }
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('JHT SSO requires a plain HTTPS URL');
  }
  return url;
}

function endpoint(base, path) {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`;
  return url;
}

function verifiedIdentity(claims, now) {
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!domainPattern.test(email)) throw new JhtSignInError(403, '請使用公司帳號登入。');
  if (claims.email_verified !== true) {
    throw new JhtSignInError(403, '公司信箱尚未驗證。完成驗證後，請登出並重新登入。');
  }
  check(
    validId(claims.sub) &&
      validId(claims.jti) &&
      Number.isSafeInteger(claims.iat) &&
      claims.iat > 0 &&
      Number.isSafeInteger(claims.exp) &&
      claims.exp * 1000 > now,
    401,
    credentialError,
  );
  return {
    email,
    sub: claims.sub,
    jti: claims.jti,
    iat: claims.iat,
    expiresAt: claims.exp * 1000,
    permissions: typeof claims['custom:perms'] === 'string' ? claims['custom:perms'] : null,
  };
}

export function createJhtSso({ config, fetchImpl = fetch, verifier, clock = Date.now }) {
  const portal = readHttps(config.portalUrl);
  const tokenApi = readHttps(config.tokenApiUrl);
  if (!validId(config.userPoolId) || !validId(config.clientId)) {
    throw new TypeError('JHT SSO requires a trusted Cognito user pool and app client');
  }
  const jwtVerifier =
    verifier ??
    CognitoJwtVerifier.create({
      userPoolId: config.userPoolId,
      clientId: config.clientId,
      tokenUse: 'id',
    });

  async function post(path, body) {
    try {
      return await fetchImpl(endpoint(tokenApi, path), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMillis),
      });
    } catch {
      throw new HttpError(503, serviceError);
    }
  }

  async function readResponse(response) {
    check(response.ok, 503, serviceError);
    try {
      return await response.json();
    } catch {
      throw new HttpError(503, serviceError);
    }
  }

  async function verifyIdToken(token) {
    let claims;
    try {
      claims = await jwtVerifier.verify(token);
    } catch {
      throw new JhtSignInError(401, credentialError);
    }
    return verifiedIdentity(claims, clock());
  }

  return {
    verifyIdToken,
    loginUrl({ state, callbackUrl }) {
      check(typeof state === 'string' && statePattern.test(state), 400, credentialError);
      const login = endpoint(portal, '/login');
      login.searchParams.set('redirect_uri', readHttps(callbackUrl).href);
      login.searchParams.set('state', state);
      return login.href;
    },

    async exchange({ code }) {
      check(typeof code === 'string' && codePattern.test(code), 401, credentialError);
      const response = await post('/token', { code });
      check(response.status !== 400 && response.status !== 401, 401, credentialError);
      const result = await readResponse(response);
      check(typeof result?.id_token === 'string' && result.id_token.length > 0, 503, serviceError);
      return verifyIdToken(result.id_token);
    },

    async isCurrent(identity) {
      if (
        !validId(identity?.jti) ||
        !validId(identity.sub) ||
        !Number.isSafeInteger(identity.iat) ||
        !Number.isSafeInteger(identity.expiresAt) ||
        identity.expiresAt <= clock()
      ) {
        return false;
      }
      const { jti, sub, iat } = identity;
      const result = await readResponse(await post('/check-revoked', { jti, sub, iat }));
      check(typeof result?.revoked === 'boolean', 503, serviceError);
      return !result.revoked;
    },
  };
}
