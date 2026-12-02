import { createServer } from 'node:http';
import { createRequestHandler } from './lib/app.mjs';
import { createStore, loadConfig } from './lib/aws.mjs';
import { createJhtAuthorizer } from './lib/jht-permissions.mjs';
import { createJhtSso } from './lib/jht-sso.mjs';
import { createAuthorizer } from './lib/permissions.mjs';

function readOrigin(value, key) {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error(`Invalid ${key}`);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value) throw new Error(`Invalid ${key}`);
  return url;
}

async function initialise() {
  const config = await loadConfig();
  const portal = readOrigin(config.portalOrigin, 'portalOrigin');
  const player = readOrigin(config.playerOrigin, 'playerOrigin');
  const parentDomain = (host) => host.split('.').slice(1).join('.');
  if (
    portal.hostname === player.hostname ||
    parentDomain(portal.hostname) !== parentDomain(player.hostname)
  ) {
    throw new Error('Portal and player must use sibling hostnames');
  }
  if (
    !/^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(config.bucket ?? '') ||
    !Array.isArray(config.allowedEmails) ||
    config.allowedEmails.some(
      (email) => typeof email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email),
    )
  ) {
    throw new Error('Invalid bucket or login allowlist');
  }
  const region = process.env.AWS_REGION || 'ap-northeast-1';
  config.uploadOrigin = `https://${config.bucket}.s3.${region}.amazonaws.com`;
  if (
    config.authMode === 'edge' &&
    (typeof config.portalProxyHost !== 'string' ||
      !/^[a-z0-9-]+\.[a-z0-9]+\.amplifyapp\.com$/.test(config.portalProxyHost))
  ) {
    throw new Error('JHT edge auth requires the exact Amplify origin hostname');
  }
  const mode = config.permissionsMode;
  const apiReady = mode === 'api' && config.permissionsUrl && config.permissionsToken;
  config.companyAccessReady = mode === 'claims' || Boolean(apiReady);
  config.accessPending =
    !config.jhtSso || (config.authMode !== 'edge' && !config.companyAccessReady);

  return createRequestHandler({
    config,
    store: createStore(config.bucket),
    authorize: createJhtAuthorizer({
      mode: mode === 'claims' ? 'claims' : 'api',
      externalAuthorize: apiReady
        ? createAuthorizer({ url: config.permissionsUrl, token: config.permissionsToken })
        : undefined,
    }),
    sso: config.accessPending ? undefined : createJhtSso({ config: config.jhtSso }),
  });
}

const retryDelay = 2_000;
const credentialSignals = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SESSION_TOKEN',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_PROFILE',
  'AWS_EXECUTION_ENV',
];
let pending;
let retryAfter = 0;

function getHandler() {
  if (pending) return pending;
  if (Date.now() < retryAfter) return null;
  pending = initialise().catch((error) => {
    retryAfter = Date.now() + retryDelay;
    pending = undefined;
    console.error(
      JSON.stringify({
        area: 'startup',
        error: error.name,
        status: error.$metadata?.httpStatusCode,
        credentialSignals: credentialSignals.filter((key) => Boolean(process.env[key])),
      }),
    );
    return null;
  });
  return pending;
}

createServer(async (request, response) => {
  const handle = await getHandler();
  if (handle) return handle(request, response);
  response.writeHead(503, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify({ ok: false }));
}).listen(Number(process.env.OPEN_SLIDE_PORT || 3000), '0.0.0.0');
