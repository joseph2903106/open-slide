import assert from 'node:assert/strict';
import test from 'node:test';
import { renderPage } from '../lib/ui.mjs';

test('company sign-in links to SSO and preserves the requested presentation', () => {
  const next = '/decks/54bcbd35-4c70-4c18-92e4-a54a2cc26840/play';
  const page = renderPage({ screen: 'login', next });
  assert.ok(page.includes(`href="/auth/sso?next=${encodeURIComponent(next)}"`));
  assert.match(page, /使用 JHT SSO 登入/);
  assert.doesNotMatch(page, /\/api\/auth\/request|\/auth\/verify|type="email"/);
});

test('company sign-in shows a pending message before SSO configuration is ready', () => {
  const page = renderPage({ screen: 'login', accessPending: true });
  assert.match(page, /公司登入尚未開放。/);
  assert.doesNotMatch(page, /\/auth\/sso/);
});

test('presentation list shows only the available playback and editing actions', () => {
  const viewer = {
    id: '54bcbd35-4c70-4c18-92e4-a54a2cc26840',
    title: '觀看用簡報',
    classification: 'company',
    published: {},
    canRead: true,
  };
  const editor = {
    id: 'c0d9392c-acd0-4453-a270-b19ff7f0e8af',
    title: '編輯用簡報',
    classification: 'company',
    published: {},
    canUpdate: true,
  };
  const page = renderPage({ screen: 'index', decks: [viewer, editor] });
  assert.match(page, new RegExp(`href="/decks/${viewer.id}/play">播放`));
  assert.doesNotMatch(page, new RegExp(`href="/decks/${viewer.id}">編輯`));
  assert.match(page, new RegExp(`href="/decks/${editor.id}">編輯`));
  assert.doesNotMatch(page, new RegExp(`href="/decks/${editor.id}/play"`));
});
