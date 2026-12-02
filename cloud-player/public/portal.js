function showStatus(form, message, error = false) {
  const status = form.querySelector('.form-status');
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('is-error', error);
}

async function api(path, method, body) {
  const response = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const message = result?.message ?? result?.error?.message ?? result?.error;
    throw new Error(typeof message === 'string' ? message : `無法完成請求（${response.status}）。`);
  }
  return result?.data ?? result;
}

async function run(form, button, pending, action) {
  if (button.disabled) return;
  button.disabled = true;
  showStatus(form, pending);
  try {
    await action();
  } catch (error) {
    showStatus(form, error.message || '無法完成操作，請稍後再試。', true);
  } finally {
    button.disabled = false;
  }
}

function installVerify() {
  const form = document.querySelector('[data-verify]');
  if (!form) return;
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (token) {
    form.elements.token.value = token;
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  if (form.elements.token.value) {
    form.querySelector('button[type="submit"]').disabled = false;
  } else {
    showStatus(form, '登入連結缺少驗證資料。請重新寄送連結。', true);
  }
}

const resourcePath = (form) => `/api/decks/${encodeURIComponent(form.dataset.deck)}`;

const simpleActions = {
  login: {
    pending: '正在處理登入請求…',
    async submit(form) {
      const { email, next } = Object.fromEntries(new FormData(form));
      await api('/api/auth/request', 'POST', { email, next });
      showStatus(form, '如果你的帳號可以登入，請至公司信箱開啟登入連結。');
    },
  },
  create: {
    pending: '正在建立簡報…',
    async submit(form) {
      const deck = await api('/api/decks', 'POST', Object.fromEntries(new FormData(form)));
      const id = deck?.id ?? deck?.deck?.id;
      if (!id) throw new Error('簡報已建立。請重新整理簡報庫。');
      form.reset();
      form.querySelector('[data-created]').hidden = false;
      form.querySelector('[data-created-id]').value = id;
      showStatus(form, '簡報已建立。請將簡報 ID 提供給權限管理者設定存取人員。');
    },
  },
  update: {
    pending: '正在儲存設定…',
    async submit(form) {
      await api(resourcePath(form), 'PATCH', Object.fromEntries(new FormData(form)));
      window.location.reload();
    },
  },
  delete: {
    pending: '正在刪除簡報…',
    confirm: '要刪除這份簡報嗎？',
    async submit(form) {
      await api(resourcePath(form), 'DELETE');
      window.location.assign('/');
    },
  },
};

function installSimpleActions() {
  for (const form of document.querySelectorAll('form[data-action]')) {
    const action = simpleActions[form.dataset.action];
    if (!action) continue;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (action.confirm && !window.confirm(action.confirm)) return;
      const button = event.submitter ?? form.querySelector('button[type="submit"]');
      run(form, button, action.pending, () => action.submit(form));
    });
  }

  const copyId = document.querySelector('[data-copy-id]');
  copyId?.addEventListener('click', async () => {
    const form = copyId.closest('form');
    const input = form.querySelector('[data-created-id]');
    try {
      await navigator.clipboard.writeText(input.value);
      showStatus(form, '已複製簡報 ID。');
    } catch {
      input.select();
      showStatus(form, '請手動複製已選取的簡報 ID。', true);
    }
  });
}

const RESERVED_BASE = /^\/content\/[a-f\d-]{36}\/[a-f\d-]{36}\/$/;

function showUploadControls(form, version, format) {
  form.querySelector('[data-upload]').hidden = false;
  form.elements.format.disabled = true;
  form.elements.package.accept = format === 'html' ? '.html,text/html' : '.zip,application/zip';
  const guide = form.querySelector('[data-native]');
  guide.hidden = format !== 'zip' || !RESERVED_BASE.test(version.base);
  if (!guide.hidden) {
    guide.querySelector('[data-package-command]').textContent =
      `node /path/to/open-slide/cloud-player/scripts/pack-native.mjs --base '${version.base}'`;
  }
}

async function uploadVersion(form, version) {
  const file = form.elements.package.files[0];
  if (!file || !version) throw new Error('請先取得上傳路徑並選擇檔案。');
  const target = `${resourcePath(form)}/versions/${encodeURIComponent(version.versionId)}`;
  const upload = await api(`${target}/upload`, 'POST', { size: file.size });
  if (!upload?.url || !upload.fields) throw new Error('無法取得上傳資料。');

  const multipart = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) multipart.append(name, value);
  multipart.append('file', file);
  const response = await fetch(upload.url, {
    method: 'POST',
    body: multipart,
    credentials: 'omit',
  });
  if (!response.ok) throw new Error(`檔案上傳失敗（${response.status}）。請重試。`);

  showStatus(form, '正在驗證檔案與發布簡報…');
  await api(`${target}/publish`, 'POST', {});
  window.location.reload();
}

function installPublishing() {
  const form = document.querySelector('form[data-action="publish"]');
  if (!form) return;
  let version;
  const reserve = form.querySelector('[data-reserve]');
  reserve.addEventListener('click', () => {
    run(form, reserve, '正在建立上傳版本…', async () => {
      const format = form.elements.format.value;
      version = await api(`${resourcePath(form)}/versions`, 'POST', { format });
      if (!version?.versionId) throw new Error('無法取得上傳版本，請重新整理後再試。');
      showUploadControls(form, version, format);
      reserve.hidden = true;
      showStatus(form, '可選擇已匯出的檔案。');
    });
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const button = event.submitter ?? form.querySelector('button[type="submit"]');
    run(form, button, '正在上傳檔案…', () => uploadVersion(form, version));
  });
  const copy = form.querySelector('[data-copy-command]');
  copy.addEventListener('click', async () => {
    try {
      const command = form.querySelector('[data-package-command]').textContent;
      await navigator.clipboard.writeText(command);
      showStatus(form, '已複製打包指令。');
    } catch {
      showStatus(form, '請選取上方指令並手動複製。', true);
    }
  });
}

function installPlayer() {
  const launch = document.querySelector('[data-launch]');
  const frame = document.querySelector('[data-player]');
  if (!launch || !frame) return;
  launch.requestSubmit();
  const fullscreen = document.querySelector('[data-fullscreen]');
  fullscreen.hidden = !document.fullscreenEnabled;
  fullscreen.addEventListener('click', () => {
    frame.requestFullscreen().catch(() => {});
  });
}

installVerify();
installSimpleActions();
installPublishing();
installPlayer();
