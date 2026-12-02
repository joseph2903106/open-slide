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

const minute = 60_000;
const sessionLifetime = 8 * 60 * minute;
const launchLifetime = 2 * minute;
const playbackLifetime = 60 * minute;
const loginLifetime = 10 * minute;
const safeNext = new RegExp(`^/decks/${UUID}(?:/play)?$`);
const loginDelay = 2 * minute;
const tokenKey = (kind, token) => `auth/${kind}/${digest(token)}.json`;

export const normalizeEmail = (input) =>
  typeof input === 'string' ? input.trim().toLowerCase() : '';
export const normalizeNext = (input) =>
  typeof input === 'string' && safeNext.test(input) ? input : '/';
export const playbackCookie = (deckId, versionId) => `__Host-openslide-${deckId}-${versionId}`;

export function createAuth({ store, sendEmail, config, clock = Date.now }) {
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
    if (
      !item ||
      item.value.used ||
      item.value.expires <= clock() ||
      !allowedEmails.has(item.value.email)
    )
      return null;
    return { ...item, key };
  }

  function record(kind, token) {
    if (typeof token !== 'string' || !tokenPattern.test(token)) return null;
    return lookup(tokenKey(kind, token));
  }

  async function consume(kind, token) {
    const item = await record(kind, token);
    if (!item || !(await store.put(item.key, { ...item.value, used: true }, item.etag)))
      return null;
    return item.value;
  }

  return {
    async request(emailInput, next) {
      const email = normalizeEmail(emailInput);
      if (!allowedEmails.has(email)) return;
      const rateKey = `auth/rate/${digest(email)}.json`;
      const recent = await store.read(rateKey);
      const now = clock();
      if (
        recent?.value.until > now ||
        !(await store.put(rateKey, { until: now + loginDelay }, recent?.etag))
      )
        return;
      const token = await issue('login', { email, next: normalizeNext(next) }, loginLifetime);
      await sendEmail(email, `${config.portalOrigin}/auth/verify#token=${token}`);
    },
    async verify(token) {
      const login = await consume('login', token);
      if (!login) return null;
      const session = await issue('session', { email: login.email }, sessionLifetime);
      return {
        cookie: secureCookie(sessionCookie, session, sessionLifetime / 1000),
        next: login.next,
      };
    },
    async session(request) {
      const token = cookieValue(request, sessionCookie);
      const item = await record('session', token);
      return item ? { ...item.value, key: item.key } : null;
    },
    async logout(request) {
      const token = cookieValue(request, sessionCookie);
      if (token) await store.remove(tokenKey('session', token));
      return secureCookie(sessionCookie, '', 0);
    },
    launch(session, deckId, versionId) {
      return issue(
        'launch',
        { email: session.email, sessionKey: session.key, deckId, versionId },
        launchLifetime,
      );
    },
    async redeemLaunch(token, canPlay) {
      const grant = await consume('launch', token);
      if (!grant || !(await lookup(grant.sessionKey))) return null;
      const deck = await canPlay(grant);
      if (!deck) return null;
      const playing = await issue('playback', grant, playbackLifetime);
      return {
        ...grant,
        deck,
        cookie: secureCookie(
          playbackCookie(grant.deckId, grant.versionId),
          playing,
          playbackLifetime / 1000,
        ),
      };
    },
    async playback(request, deckId, versionId) {
      const token = cookieValue(request, playbackCookie(deckId, versionId));
      const item = await record('playback', token);
      const grant = item?.value;
      if (!grant || grant.deckId !== deckId || grant.versionId !== versionId) return null;
      return (await lookup(grant.sessionKey)) ? grant : null;
    },
  };
}
