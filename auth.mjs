// Who may use the mirror, for the relay and for the front door (front.mjs).
import crypto from 'node:crypto';

// Input reaches Templater, i.e. shell commands, so every request needs this token's cookie.
export const TOKEN = process.env.MIRROR_TOKEN || crypto.randomBytes(18).toString('base64url');
// Behind Traefik: its route logs the user in (SSO) and adds this header, which nothing else on the LAN has.
const PROXY_SECRET = process.env.MIRROR_PROXY_SECRET || '';

export const cookie = (req, name) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie || '')?.[1];
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const authorized = req => {
  const c = cookie(req, 'mt'), h = req.headers['x-mirror-proxy'];
  const viaProxy = PROXY_SECRET && typeof h === 'string' && same(h, PROXY_SECRET);
  return viaProxy || (c && same(c, TOKEN));
};

// Answers a login (`/?token=…`) and any request that is not logged in; true if it did.
export function turnedAway(req, res) {
  const url = new URL(req.url, 'http://x'), t = url.searchParams.get('token');
  if (url.pathname === '/' && t && same(t, TOKEN)) {
    // SameSite=Strict keeps other sites from riding the cookie into /input.
    res.writeHead(303, { location: '/', 'set-cookie': `mt=${TOKEN}; HttpOnly; SameSite=Strict; Path=/` });
    res.end();
    return true;
  }
  if (authorized(req)) return false;
  res.writeHead(401, { 'content-type': 'text/plain' });
  res.end('Open the URL with ?token=… that the relay printed at startup.');
  return true;
}
