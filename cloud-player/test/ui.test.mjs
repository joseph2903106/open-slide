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

test('edge sign-in returns to the registered JHT entry host', () => {
  const page = renderPage({
    screen: 'login',
    next: '/demos/papercut-zine-fest',
    edgeLoginOrigin: 'https://slide.dev.jhtfitness.com',
  });
  assert.match(page, /href="https:\/\/slide\.dev\.jhtfitness\.com\/">使用 JHT SSO 登入/);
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

test('official demos are separate links from the pending company library, without autoplay', () => {
  const page = renderPage({
    screen: 'index',
    demos: [
      { slug: 'papercut-zine-fest', title: 'Papercut Zine Fest 2027' },
      { slug: 'stackyard-cli-launch', title: 'Stackyard CLI 2.0 — Launch' },
    ],
    companyPending: true,
    canCreate: true,
    decks: [{ id: 'private', title: '私有簡報' }],
  });
  assert.match(page, /Open Slide 官方示範/);
  assert.match(page, /href="\/demos\/papercut-zine-fest"/);
  assert.match(page, /href="\/demos\/stackyard-cli-launch"/);
  assert.match(page, /公司簡報的逐份授權尚未開放/);
  assert.doesNotMatch(page, /<iframe|\/api\/decks|私有簡報/);
});

test('a demo opens the isolated player and can return to the official gallery', () => {
  const page = renderPage({
    screen: 'play',
    demo: true,
    deck: { slug: 'papercut-zine-fest', title: 'Papercut Zine Fest 2027' },
    playerOrigin: 'https://slide-play.dev.jhtfitness.com',
    launchToken: 'test-token',
  });
  assert.match(page, /href="\/#official-demos">← 官方示範/);
  assert.match(page, /action="https:\/\/slide-play\.dev\.jhtfitness\.com\/launch"/);
  assert.match(page, /sandbox="allow-scripts allow-same-origin"/);
  assert.match(page, /data-fullscreen>全螢幕/);
});
