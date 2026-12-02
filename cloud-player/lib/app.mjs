import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { createAuth, normalizeNext } from './auth.mjs';
import { createDecks } from './decks.mjs';
import { check, HttpError, html, json, readForm, readJson, redirect, UUID } from './http.mjs';
import { normalizeAssetPath } from './package.mjs';
import { PermissionServiceError } from './permissions.mjs';
import { renderPage } from './ui.mjs';

const deckPath = new RegExp(`^/decks/(${UUID})(/play)?$`);
const apiDeck = new RegExp(
  `^/api/decks/(${UUID})(?:/(versions)(?:/(${UUID})/(upload|publish))?)?$`,
);
const assetPath = new RegExp(`^/content/(${UUID})/(${UUID})/(.+)$`);
const assets = {
  '/portal.js': [
    'text/javascript; charset=utf-8',
    readFileSync(new URL('../public/portal.js', import.meta.url)),
  ],
  '/portal.css': [
    'text/css; charset=utf-8',
    readFileSync(new URL('../public/portal.css', import.meta.url)),
  ],
};
const readOnly = (request) => request.method === 'GET' || request.method === 'HEAD';

function portalHeaders(response, config) {
  const uploads = config.uploadOrigin ? ` ${config.uploadOrigin}` : '';
  response.setHeader('Referrer-Policy', 'strict-origin');
  response.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      `connect-src 'self'${uploads}`,
      `form-action 'self' ${config.playerOrigin}`,
      `frame-src ${config.playerOrigin}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join('; '),
  );
}

function playerHeaders(response, config, base) {
  const source = config.playerOrigin + base;
  response.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      'sandbox allow-scripts allow-same-origin',
      `script-src ${source} 'unsafe-inline'`,
      `style-src ${source} 'unsafe-inline'`,
      `img-src ${source} data: blob:`,
      `media-src ${source} data: blob:`,
      `font-src ${source} data:`,
      `connect-src ${source}`,
      `frame-ancestors ${config.portalOrigin}`,
      "form-action 'none'",
      "base-uri 'none'",
    ].join('; '),
  );
}

const notFound = () => new HttpError(404, '找不到這份簡報，或你的帳號沒有權限。');
function decodeAssetPath(path) {
  try {
    return normalizeAssetPath(path.split('/').map(decodeURIComponent));
  } catch {
    return null;
  }
}

const privateDeck = ({ id, title, classification, published }) => ({
  id,
  title,
  classification,
  published: published ? { versionId: published.versionId, entry: published.entry } : null,
});

export function createApp(options) {
  return createServer(createRequestHandler(options));
}

export function createRequestHandler({ config, store, authorize, sendEmail, clock }) {
  const decks = createDecks(store, clock);
  const auth = createAuth({ config, store, sendEmail, clock });
  const page = (response, screen, props, status = 200) =>
    html(response, status, renderPage({ ...config, ...props, screen }));
  const has = (email, action, deckId) => authorize({ email, action, deckId });

  async function isPlayable({ email, deckId, versionId }) {
    if (!(await has(email, 'read', deckId))) return null;
    const state = await decks.load(deckId);
    const deck = state?.value;
    if (deck?.classification === 'company' && deck.published?.versionId === versionId) return deck;
    return null;
  }

  async function player(request, response, path) {
    if (request.method === 'POST' && path === '/launch') {
      check(request.headers.origin === config.portalOrigin, 403, '無法啟動播放器。');
      const { token } = await readForm(request);
      const result = await auth.redeemLaunch(token, isPlayable);
      if (!result) throw notFound();
      response.setHeader('Set-Cookie', result.cookie);
      redirect(
        response,
        `/content/${result.deckId}/${result.versionId}/${result.deck.published.entry}`,
      );
      return;
    }
    const match = readOnly(request) && assetPath.exec(path);
    if (!match) throw notFound();
    const [, deckId, versionId, asset] = match;
    const name = decodeAssetPath(asset);
    const grant = name && (await auth.playback(request, deckId, versionId));
    const deck = grant && (await isPlayable(grant));
    if (!deck) throw notFound();
    const result = await decks.asset(deck, name, request.headers.range);
    if (!result) throw notFound();
    check(!result.unsatisfiable, 416, '無效的分段範圍。');
    playerHeaders(response, config, `/content/${deckId}/${versionId}/`);
    response.writeHead(result.ContentRange ? 206 : 200, {
      'Content-Type': result.contentType,
      'Content-Length': result.ContentLength,
      'Accept-Ranges': 'bytes',
      'Cross-Origin-Resource-Policy': 'same-origin',
      ...(result.ContentRange ? { 'Content-Range': result.ContentRange } : {}),
    });
    if (request.method === 'HEAD') {
      result.Body.destroy();
      response.end();
    } else {
      await pipeline(result.Body, response);
    }
  }

  async function index(response, email) {
    const all = await decks.list();
    const deckIds = all.map(({ id }) => id);
    const [read, update, remove, canCreate] = await Promise.all([
      authorize.many({ email, action: 'read', deckIds }),
      authorize.many({ email, action: 'update', deckIds }),
      authorize.many({ email, action: 'delete', deckIds }),
      has(email, 'create'),
    ]);
    const visible = all
      .filter(({ id }) => read.has(id) || update.has(id) || remove.has(id))
      .map((deck) => ({
        ...privateDeck(deck),
        canRead: read.has(deck.id),
        canUpdate: update.has(deck.id),
        canDelete: remove.has(deck.id),
      }));
    page(response, 'index', { email, decks: visible, canCreate });
  }

  async function deckPage(response, email, session, match) {
    const [, id, play] = match;
    const [canRead, canUpdate, canDelete] = await Promise.all([
      has(email, 'read', id),
      has(email, 'update', id),
      has(email, 'delete', id),
    ]);
    if (play ? !canRead : !(canRead || canUpdate || canDelete)) throw notFound();
    const deck = (await decks.load(id))?.value;
    if (!deck) throw notFound();
    if (!play)
      return page(response, 'deck', {
        email,
        deck: privateDeck(deck),
        canRead,
        canUpdate,
        canDelete,
      });
    check(
      deck.classification !== 'confidential',
      403,
      '機密簡報須透過公司 SSO 與多因素驗證。試行期間尚未開放。',
    );
    check(deck.published, 404, '這份簡報尚未發布。');
    const launchToken = await auth.launch(session, id, deck.published.versionId);
    return page(response, 'play', { email, deck: privateDeck(deck), launchToken });
  }

  async function deckApi(request, response, email, id, versions, versionId, step) {
    const action = request.method === 'DELETE' ? 'delete' : 'update';
    const allowed = () => has(email, action, id);
    if (!(await allowed())) throw notFound();
    const state = await decks.load(id);
    if (!state) throw notFound();
    if (request.method === 'DELETE' && !versions) {
      await decks.remove(state);
      return json(response, 200, { deleted: true });
    }
    if (request.method === 'PATCH' && !versions) {
      return json(response, 200, privateDeck(await decks.update(state, await readJson(request))));
    }
    if (request.method !== 'POST' || !versions) throw notFound();
    const body = await readJson(request);
    if (!versionId) return json(response, 201, await decks.reserve(state, body));
    if (step === 'upload')
      return json(response, 200, await decks.upload(state, versionId, body.size));
    const updated = await decks.publish(state, versionId, async () => {
      if (!(await allowed())) throw notFound();
    });
    return json(response, 200, privateDeck(updated));
  }

  async function portal(request, response, url) {
    const path = url.pathname;
    portalHeaders(response, config);
    if (path === '/launch' || path.startsWith('/content/')) throw notFound();
    if (readOnly(request) && Object.hasOwn(assets, path)) {
      const [type, data] = assets[path];
      response.writeHead(200, { 'Content-Type': type });
      response.end(request.method === 'HEAD' ? undefined : data);
      return;
    }
    if (!readOnly(request))
      check(request.headers.origin === config.portalOrigin, 403, '這項操作必須從簡報入口送出。');
    if (path === '/api/auth/request' && request.method === 'POST') {
      check(!config.accessPending, 503, '公司登入尚未開放。');
      const { email, next } = await readJson(request);
      await auth.request(email, next).catch((error) => {
        console.error(
          JSON.stringify({
            requestId: response.getHeader('X-Request-Id'),
            area: 'login-mail',
            error: error.name,
          }),
        );
      });
      return json(response, 202, { sent: true });
    }
    if (path === '/auth/verify' && request.method === 'GET') return page(response, 'verify', {});
    if (path === '/auth/verify' && request.method === 'POST') {
      const verified = await auth.verify((await readForm(request)).token);
      check(verified, 400, '登入連結已失效。請回首頁重新申請。');
      const old = await auth.session(request);
      if (old) await auth.logout(request);
      response.setHeader('Set-Cookie', verified.cookie);
      return redirect(response, verified.next);
    }
    if (path === '/auth/logout' && request.method === 'POST') {
      response.setHeader('Set-Cookie', await auth.logout(request));
      return redirect(response, '/');
    }
    const session = await auth.session(request);
    if (!session) {
      if (path.startsWith('/api/')) throw new HttpError(401, '請先登入。');
      if (request.method === 'GET') return page(response, 'login', { next: normalizeNext(path) });
      throw new HttpError(401, '請先登入。');
    }
    const { email } = session;
    if (request.method === 'GET' && path === '/') return index(response, email);
    if (request.method === 'GET' && deckPath.test(path))
      return deckPage(response, email, session, deckPath.exec(path));
    if (request.method === 'POST' && path === '/api/decks') {
      check(await has(email, 'create'), 403, '你的帳號沒有建立簡報的權限。');
      return json(response, 201, privateDeck(await decks.create(await readJson(request))));
    }
    const match = apiDeck.exec(path);
    if (match) return deckApi(request, response, email, ...match.slice(1));
    throw notFound();
  }

  return async (request, response) => {
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=()',
    );
    const target = request.url ?? '/';
    const asJson = target.startsWith('/api/');
    try {
      check(target.startsWith('/') && !target.startsWith('//'), 400, '無效的請求路徑。');
      const url = new URL(target, config.portalOrigin);
      if (request.method === 'GET' && url.pathname === '/health')
        return json(response, 200, { ok: true });
      if (request.headers.host === new URL(config.portalOrigin).host)
        return await portal(request, response, url);
      if (request.headers.host === new URL(config.playerOrigin).host)
        return await player(request, response, url.pathname);
      throw notFound();
    } catch (error) {
      if (response.headersSent) return response.destroy();
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof PermissionServiceError
            ? 503
            : 500;
      if (status >= 500) console.error(JSON.stringify({ requestId, error: error.name }));
      const message = status < 500 ? error.message : '服務暫時無法使用。請稍後重試。';
      if (asJson) return json(response, status, { message, requestId });
      if (request.headers.host !== new URL(config.portalOrigin).host) {
        response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        return response.end(message);
      }
      return page(response, 'error', { message, requestId }, status);
    }
  };
}
