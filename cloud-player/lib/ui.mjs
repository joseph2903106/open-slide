const BRAND = 'Open Slide';
const CLASSIFICATIONS = { company: '公司內部', confidential: '機密' };

function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, (character) => entities[character]);
}

function deckPath(deck) {
  return `/decks/${encodeURIComponent(deck.id)}`;
}

function classificationLabel(deck) {
  return `<span class="tag${deck.classification === 'confidential' ? ' tag-confidential' : ''}">${escapeHtml(CLASSIFICATIONS[deck.classification])}</span>`;
}

function classificationField(selected) {
  const options = Object.entries(CLASSIFICATIONS)
    .filter(([value]) => selected !== 'confidential' || value === 'confidential')
    .map(
      ([value, label]) =>
        `<option value="${value}"${value === selected ? ' selected' : ''}>${label}</option>`,
    )
    .join('');
  return `<label>機密等級<select name="classification">${options}</select></label>`;
}

function statusLine() {
  return '<p class="form-status" role="status" aria-live="polite"></p>';
}

function header(email, homeAvailable) {
  const brand = `<span class="brand-mark" aria-hidden="true"></span>${BRAND}`;
  return `<header class="site-header"><div class="header-inner">
    ${homeAvailable ? `<a class="brand" href="/" aria-label="Open Slide 簡報庫">${brand}</a>` : `<span class="brand">${brand}</span>`}
    ${email ? `<div class="account"><span>${escapeHtml(email)}</span><form method="post" action="/auth/logout"><button class="button button-quiet" type="submit">登出</button></form></div>` : ''}
  </div></header>`;
}

function signIn({ next, accessPending, edgeLoginOrigin }) {
  if (accessPending) {
    return `<section class="auth-panel"><h1>登入簡報庫</h1><p class="lede">公司登入尚未開放。</p></section>`;
  }
  const signInHref = edgeLoginOrigin
    ? new URL('/', edgeLoginOrigin).href
    : `/auth/sso?next=${encodeURIComponent(next || '/')}`;
  return `<section class="auth-panel">
    <h1>登入簡報庫</h1>
    <p class="lede">使用公司帳號登入後，即可查看你有權限存取的簡報。</p>
    <p class="lede"><a class="button button-primary" href="${escapeHtml(signInHref)}">使用 JHT SSO 登入</a></p>
  </section>`;
}

function newDeckForm() {
  return `<details class="panel create-panel"><summary>新增簡報</summary>
    <form method="post" action="/api/decks" data-action="create" class="stack details-body">
      <label>簡報標題<input name="title" maxlength="120" required></label>
      ${classificationField('company')}
      <button class="button button-primary" type="submit">建立簡報</button>
      ${statusLine()}
      <div data-created class="stack" hidden>
        <label>簡報 ID<input type="text" data-created-id readonly></label>
        <button data-copy-id class="button button-quiet" type="button">複製簡報 ID</button>
      </div>
    </form>
  </details>`;
}

function deckRow(deck) {
  const path = deckPath(deck);
  const available = deck.published && deck.canRead && deck.classification === 'company';
  return `<li class="deck-row">
    <div class="deck-info">
      <a class="deck-title" href="${escapeHtml(path)}">${escapeHtml(deck.title)}</a>
      <div class="deck-meta">${classificationLabel(deck)}<span>${deck.published ? '已發布' : '尚未發布'}</span></div>
    </div>
    <div class="deck-actions">${available ? `<a class="button button-quiet" href="${escapeHtml(path)}/play">播放<span aria-hidden="true"> →</span></a>` : ''}
    ${deck.canUpdate || deck.canDelete ? `<a class="button button-outline" href="${escapeHtml(path)}">${deck.canUpdate ? '編輯' : '管理'}</a>` : ''}</div>
  </li>`;
}

function demoCard({ slug, title }) {
  return `<li><a class="demo-card" href="/demos/${encodeURIComponent(slug)}">
    <span class="demo-title" lang="en">${escapeHtml(title)}</span>
    <span class="demo-action">播放示範 <span aria-hidden="true">→</span></span>
  </a></li>`;
}

function officialDemos(demos) {
  if (!demos.length) return '';
  return `<section id="official-demos" class="library-section" aria-labelledby="official-demos-title">
    <h2 id="official-demos-title">Open Slide 官方示範</h2>
    <ul class="demo-grid">${demos.map(demoCard).join('')}</ul>
  </section>`;
}

function companyLibrary({ decks, canCreate, companyPending }) {
  const body = companyPending
    ? '<p class="empty-state">公司簡報的逐份授權尚未開放。</p>'
    : `${canCreate ? newDeckForm() : ''}
    ${decks.length ? `<ul class="deck-list" aria-label="簡報">${decks.map(deckRow).join('')}</ul>` : '<div class="empty-state">目前沒有可存取的簡報。</div>'}`;
  return `<section class="library-section" aria-labelledby="company-decks-title">
    <h2 id="company-decks-title">公司簡報</h2>
    ${body}
  </section>`;
}

function library({ demos = [], decks = [], canCreate, companyPending }) {
  return `<section class="page-heading"><h1>簡報庫</h1></section>
    ${officialDemos(demos)}
    ${companyLibrary({ decks, canCreate, companyPending })}`;
}

function editPanel(deck) {
  return `<section class="panel">
    <h2>簡報設定</h2>
    <form method="post" data-action="update" data-deck="${escapeHtml(deck.id)}" class="stack">
      <label>簡報標題<input name="title" maxlength="120" value="${escapeHtml(deck.title)}" required></label>
      ${classificationField(deck.classification)}
      <button class="button button-outline" type="submit">儲存設定</button>
      ${statusLine()}
    </form>
  </section>`;
}

function publishPanel(deck) {
  return `<section class="panel">
    <h2>發布新版</h2>
    <form method="post" data-action="publish" data-deck="${escapeHtml(deck.id)}" class="stack">
      <label>匯出格式<select name="format"><option value="zip">ZIP（HTML 匯出含素材）</option><option value="html">HTML（單檔匯出）</option></select></label>
      <button data-reserve class="button button-outline" type="button">開始上傳</button>
      <div data-upload class="stack" hidden>
        <details data-native class="native-guide"><summary>原生播放器 ZIP（進階）</summary>
          <p>將指令中的腳本路徑換成 fork 在本機的位置。到已安裝依賴、只含這份簡報的工作區執行，再選取產生的 ZIP 檔。</p>
          <code data-package-command></code>
          <button data-copy-command class="button button-quiet" type="button">複製指令</button>
        </details>
        <label>上傳檔案<input type="file" name="package" required></label>
        <button class="button button-primary" type="submit">上傳並發布</button>
      </div>
      ${statusLine()}
    </form>
  </section>`;
}

function deckDetail({ deck, canRead, canUpdate, canDelete }) {
  const path = deckPath(deck);
  const confidential = deck.classification === 'confidential';
  return `<a class="text-link back-link" href="/">← 簡報庫</a>
    <section class="page-heading deck-heading">
      <div><h1>${escapeHtml(deck.title)}</h1><div class="deck-meta">${classificationLabel(deck)}<span>${deck.published ? '已發布' : '尚未發布'}</span></div></div>
      ${canRead && deck.published && !confidential ? `<a href="${escapeHtml(path)}/play" class="button button-primary">播放簡報 <span aria-hidden="true">→</span></a>` : ''}
    </section>
    ${confidential ? '<p class="notice">機密簡報暫未開放播放。</p>' : ''}
    ${canUpdate ? `<div class="panel-grid">${publishPanel(deck)}${editPanel(deck)}</div>` : ''}
    ${canDelete ? `<form method="post" data-action="delete" data-deck="${escapeHtml(deck.id)}" class="delete-form"><button type="submit" class="button button-danger">刪除簡報</button>${statusLine()}</form>` : ''}`;
}

function player({ deck, playerOrigin, launchToken, demo }) {
  const backLink = demo ? '/#official-demos' : deckPath(deck);
  const backLabel = demo ? '官方示範' : '簡報資訊';
  return `<div class="play-heading">
    <div><a class="text-link back-link" href="${escapeHtml(backLink)}">← ${backLabel}</a><h1>${escapeHtml(deck.title)}</h1></div>
    <button class="button button-outline" type="button" data-fullscreen>全螢幕</button>
  </div>
  <div class="player-stage">
    <iframe data-player name="slide-player" title="${escapeHtml(deck.title)}" sandbox="allow-scripts allow-same-origin" allow="fullscreen" allowfullscreen referrerpolicy="no-referrer"></iframe>
    <form data-launch method="post" action="${escapeHtml(playerOrigin)}/launch" target="slide-player">
      <input type="hidden" name="token" value="${escapeHtml(launchToken)}">
      <noscript><button class="button button-primary" type="submit">開啟播放器</button></noscript>
    </form>
  </div>`;
}

function errorPage({ message, requestId, jhtSignInFailed, edgeLoginOrigin }) {
  const nextAction = jhtSignInFailed
    ? `<a class="text-link" href="${escapeHtml(new URL('/sso/logout', edgeLoginOrigin).href)}">登出並重新登入</a>`
    : '<a class="text-link" href="/">返回簡報庫</a>';
  return `<section class="auth-panel"><h1>無法開啟頁面</h1>
    <p class="lede">${escapeHtml(message || '請稍後再試。')}</p>
    ${requestId ? `<p class="request-id">追蹤編號 ${escapeHtml(requestId)}</p>` : ''}
    ${nextAction}
  </section>`;
}

const SCREENS = {
  login: { title: '登入', body: signIn, layout: 'auth' },
  index: { title: '簡報庫', body: library, layout: 'library' },
  deck: { title: '簡報資訊', body: deckDetail, layout: 'library' },
  play: { title: '播放簡報', body: player, layout: 'play' },
  error: { title: '無法開啟頁面', body: errorPage, layout: 'auth' },
};

export function renderPage(options) {
  const screen = SCREENS[options.screen] ?? SCREENS.error;
  return `<!doctype html>
<html lang="zh-Hant-TW"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(screen.title)} | ${BRAND}</title>
  <link rel="stylesheet" href="/portal.css"><script defer src="/portal.js"></script>
</head><body class="screen-${screen.layout}">
  ${header(options.email, !options.jhtSignInFailed)}
  <main class="page page-${screen.layout}">${screen.body(options)}</main>
</body></html>`;
}
