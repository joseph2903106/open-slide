import { createServer } from 'node:http';
import { createRequestHandler } from './lib/app.mjs';
import { createMailer, createStore, loadConfig } from './lib/aws.mjs';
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
  config.accessPending = !config.senderEmail || !config.permissionsUrl || !config.permissionsToken;

  return createRequestHandler({
    config,
    store: createStore(config.bucket),
    authorize: createAuthorizer({ url: config.permissionsUrl, token: config.permissionsToken }),
    sendEmail: createMailer(config.senderEmail),
  });
}

const ready = initialise().catch((error) => {
  console.error(
    JSON.stringify({ area: 'startup', error: error.name, status: error.$metadata?.httpStatusCode }),
  );
  return null;
});

createServer(async (request, response) => {
  const handle = await ready;
  if (handle) return handle(request, response);
  response.writeHead(503, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify({ ok: false }));
}).listen(Number(process.env.OPEN_SLIDE_PORT || 3000), '0.0.0.0');
