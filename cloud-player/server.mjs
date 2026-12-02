import { createApp } from './lib/app.mjs';
import { createMailer, createStore, loadConfig } from './lib/aws.mjs';
import { createAuthorizer } from './lib/permissions.mjs';

const config = await loadConfig();
for (const key of ['portalOrigin', 'playerOrigin']) {
  const url = new URL(config[key]);
  if (url.protocol !== 'https:' || url.origin !== config[key]) throw new Error(`Invalid ${key}`);
}
const portalHost = new URL(config.portalOrigin).hostname;
const playerHost = new URL(config.playerOrigin).hostname;
const parentDomain = (host) => host.split('.').slice(1).join('.');
if (portalHost === playerHost || parentDomain(portalHost) !== parentDomain(playerHost)) {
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

const store = createStore(config.bucket);
const authorize = createAuthorizer({ url: config.permissionsUrl, token: config.permissionsToken });
const sendEmail = createMailer(config.senderEmail);
const port = Number(process.env.PORT || 3000);
createApp({ config, store, authorize, sendEmail }).listen(port, '0.0.0.0');
