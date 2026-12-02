import { createHash, randomBytes } from 'node:crypto';

export const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
export const idPattern = new RegExp(`^${UUID}$`);
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
export const sessionCookie = '__Host-openslide-session';
export const newToken = () => randomBytes(32).toString('base64url');
export const digest = (value) => createHash('sha256').update(value).digest('hex');

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function check(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
}

export async function readBody(request, type) {
  const mediaType = request.headers['content-type']?.split(';')[0];
  check(mediaType === type, 415, '不支援的請求格式。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) {
      request.resume();
      throw new HttpError(413, '請求內容過大。');
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString();
  if (type === 'application/x-www-form-urlencoded') {
    return Object.fromEntries(new URLSearchParams(body));
  }
  try {
    const value = JSON.parse(body);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    throw new HttpError(400, '無法解析請求。');
  }
  throw new HttpError(400, '無法解析請求。');
}

export const readJson = (request) => readBody(request, 'application/json');
export const readForm = (request) => readBody(request, 'application/x-www-form-urlencoded');

export function cookieValue(request, name, pattern = tokenPattern) {
  const matches = (request.headers.cookie ?? '')
    .split(/;\s*/)
    .filter((part) => part.startsWith(`${name}=`));
  if (matches.length !== 1) return '';
  const value = matches[0].slice(name.length + 1);
  return pattern.test(value) ? value : '';
}

export function secureCookie(name, value, seconds, sameSite = 'Strict') {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${seconds}`;
}

export function redirect(response, location) {
  response.writeHead(303, { Location: location });
  response.end();
}

export function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

export function html(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(value);
}
