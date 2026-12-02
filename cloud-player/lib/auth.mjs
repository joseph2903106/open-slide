import {
  check,
  cookieValue,
  digest,
  newToken,
  secureCookie,
  sessionCookie,
  tokenPattern,
  UUID,
} from './http.mjs';
import { JhtSignInError } from './jht-sso.mjs';

const minute = 60_000;
const stateLifetime = 10 * minute;
const sessionLifetime = 8 * 60 * minute;
const launchLifetime = 2 * minute;
const playbackLifetime = 60 * minute;
const safeNext = new RegExp(`^/decks/${UUID}(?:/play)?$`);
const stateCookie = '__Host-openslide-sso';
const edgeTokenPattern = /^[A-Za-z0-9._%~-]{10,16384}$/;
const tokenKey = (kind, token) => `auth/${kind}/${digest(token)}.json`;

const normalizeEmail = (input) => (typeof input === 'string' ? input.trim().toLowerCase() : '');
export const normalizeNext = (input) =>
  typeof input === 'string' && safeNext.test(input) ? input : '/';
export const playbackCookie = (deckId, versionId) => `__Host-openslide-${deckId}-${versionId}`;

export function createAuth({ store, sso, config, clock = Date.now }) {
  const allowedEmails = new Set(config.allowedEmails.map(normalizeEmail));

  async function issue(kind, payload, lifetime) {
    const token = newToken();
    const saved = await store.put(tokenKey(kind, token), {
      ...payload,
      expires: clock() + lifetime,
    });
    check(saved, 503, '登入服務暫時無法使用。');
    return token;
  }

  async function lookup(key) {
    const item = await store.read(key);
    if (!item || item.value.used || item.value.expires <= clock()) return null;
    return { ...item, key };
  }

  function record(kind, token) {
    if (typeof token !== 'string' || !tokenPattern.test(token)) return null;
    return lookup(tokenKey(kind, token));
  }

  async function consume(kind, token) {
    const item = await record(kind, token);
    if (!item || !(await store.put(item.key, { ...item.value, used: true }, item.etag))) {
      return null;
    }
    return item.value;
  }

  async function activeSession(item) {
    const identity = item?.value.identity;
    if (
      config.accessPending ||
      !sso ||
      !identity ||
      !allowedEmails.has(identity.email) ||
      !(await sso.isCurrent(identity))
    ) {
      return null;
    }
    return { ...identity, key: item.key };
  }

  async function removeSession(request) {
    const token = cookieValue(request, sessionCookie);
    if (token) await store.remove(tokenKey('session', token));
  }

  async function edgeSession(request) {
    const encoded = cookieValue(request, 'sso_token', edgeTokenPattern);
    if (!encoded || config.accessPending || !sso) return null;
    let jwt;
    try {
      jwt = decodeURIComponent(encoded);
    } catch {
      return null;
    }
    const identity = await sso.verifyIdToken(jwt);
    if (!allowedEmails.has(identity.email)) {
      throw new JhtSignInError(403, '此公司帳號尚未加入簡報庫。');
    }
    if (!(await sso.isCurrent(identity))) {
      throw new JhtSignInError(401, '登入憑證已失效，請重新登入。');
    }
    return identity;
  }

  return {
    clearState: () => secureCookie(stateCookie, '', 0, 'Lax'),
    async begin(next) {
      check(sso && !config.accessPending, 503, '公司登入尚未開放。');
      const state = await issue('sso', { next: normalizeNext(next) }, stateLifetime);
      return {
        location: sso.loginUrl({ state, callbackUrl: `${config.portalOrigin}/sso/callback` }),
        cookie: secureCookie(stateCookie, state, stateLifetime / 1000, 'Lax'),
      };
    },
    async callback(request, { code, state }) {
      check(sso && !config.accessPending, 503, '公司登入尚未開放。');
      check(
        state && state === cookieValue(request, stateCookie),
        400,
        '登入狀態已失效，請重新登入。',
      );
      const attempt = await consume('sso', state);
      check(attempt, 400, '登入狀態已失效，請重新登入。');
      const identity = await sso.exchange({ code });
      check(allowedEmails.has(identity.email), 403, '此公司帳號尚未加入簡報庫。');
      check(await sso.isCurrent(identity), 401, '登入憑證已失效，請重新登入。');
      const lifetime = Math.min(sessionLifetime, identity.expiresAt - clock());
      check(lifetime >= 1000, 401, '登入憑證已過期，請重新登入。');
      await removeSession(request);
      const session = await issue('session', { identity }, lifetime);
      return {
        cookie: secureCookie(sessionCookie, session, Math.floor(lifetime / 1000)),
        next: attempt.next,
      };
    },
    async session(request) {
      if (config.authMode === 'edge') return edgeSession(request);
      return activeSession(await record('session', cookieValue(request, sessionCookie)));
    },
    async logout(request) {
      await removeSession(request);
      return secureCookie(sessionCookie, '', 0);
    },
    async launch(session, deckId, versionId, demoEntry) {
      let sessionKey = session.key;
      if (config.authMode === 'edge') {
        const lifetime = Math.min(playbackLifetime, session.expiresAt - clock());
        check(lifetime >= 1000, 401, '登入憑證已過期，請重新登入。');
        const token = await issue('session', { identity: session }, lifetime);
        sessionKey = tokenKey('session', token);
      }
      return issue('launch', { sessionKey, deckId, versionId, demoEntry }, launchLifetime);
    },
    async redeemLaunch(token, canPlay) {
      const grant = await consume('launch', token);
      if (!grant) return null;
      const session = await activeSession(await lookup(grant.sessionKey));
      if (!session) return null;
      const deck = await canPlay({ ...grant, session });
      if (!deck) return null;
      const lifetime = Math.min(playbackLifetime, session.expiresAt - clock());
      if (lifetime < 1000) return null;
      const playing = await issue('playback', grant, lifetime);
      return {
        ...grant,
        deck,
        cookie: secureCookie(
          playbackCookie(grant.deckId, grant.versionId),
          playing,
          Math.floor(lifetime / 1000),
        ),
      };
    },
    async playback(request, deckId, versionId) {
      const token = cookieValue(request, playbackCookie(deckId, versionId));
      const item = await record('playback', token);
      const grant = item?.value;
      if (!grant || grant.deckId !== deckId || grant.versionId !== versionId) return null;
      const session = await activeSession(await lookup(grant.sessionKey));
      return session ? { ...grant, session } : null;
    },
  };
}
