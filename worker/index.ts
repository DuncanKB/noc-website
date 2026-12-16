// The site's Worker. Static files (dist/) are served by Cloudflare's asset
// handling; this script only adds:
//  - nevermadeoutdoorclub.com → www.nevermadeoutdoorclub.com (one address for Google and shares),
//    and http → https
//  - POST /api/waitlist: stores an email address for the app-launch email, and
//    (when the DISCORD_WEBHOOK secret is set) posts "new sign-up, N on the list"
//    to a private Discord channel. The address itself never goes to Discord.
//    At most 5 tries a minute per visitor (WAITLIST_LIMIT).
//  - A welcome email to each NEW address (worker/welcome-email.ts), sent
//    through Resend when the RESEND_API_KEY secret is set; without it, none.
//    At most WELCOMES_PER_DAY, so a bot can't use up Resend's free emails.
//  - GET /api/waitlist/count: how many are on the list, a number only (for the
//    counter at the waitlist), cached for 5 minutes.
// Export or delete the list: npm run waitlist:export / npm run waitlist:delete (scripts/waitlist.mjs).

import { CONTACT_EMAIL } from '../src/links';
import { welcomeEmail } from './welcome-email';

// Just the bits of Cloudflare's D1 API this file uses.
interface D1Database {
  prepare(sql: string): {
    bind(...values: unknown[]): { run(): Promise<{ meta?: { changes?: number } }>; first<T>(): Promise<T | null> };
    first<T>(): Promise<T | null>;
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface Env {
  ASSETS: { fetch: (req: Request) => Promise<Response> };
  DB: D1Database;
  WAITLIST_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  DISCORD_WEBHOOK?: string; // set with: npx wrangler secret put DISCORD_WEBHOOK
  RESEND_API_KEY?: string; // set with: npx wrangler secret put RESEND_API_KEY (a Resend key with sending access)
}

const APEX = 'nevermadeoutdoorclub.com';
// Resend's free plan sends 100 a day, and the app's own emails (confirm your
// account, reset your password) need them too.
const WELCOMES_PER_DAY = 50;
const EMAIL = /^[^\s@<>()[\]\,;:"]{1,64}@[^\s@<>()[\]\,;:"]+\.[a-z]{2,63}$/i;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    const live = url.hostname === APEX || url.hostname === `www.${APEX}`;
    if (url.hostname === APEX || (live && url.protocol === 'http:')) {
      url.hostname = `www.${APEX}`;
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    if (url.pathname === '/api/waitlist/count') {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET' } });
      return count(env);
    }

    if (url.pathname === '/api/waitlist') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
      return waitlist(request, env, url, ctx);
    }

    return secure(await env.ASSETS.fetch(request), url.pathname);
  },
};

// Standard browser safety headers on every page and file: HTTPS only, no
// framing by other sites, no MIME sniffing, and only the origin sent along
// when someone follows a link away.
const SECURITY_HEADERS: Record<string, string> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

function secure(res: Response, path = ''): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  if (res.status === 200) {
    // Files in /_astro/ have a content hash in their name: they never change,
    // so browsers may keep them for a year. Images in public/ keep their name
    // when replaced, so a day. Pages stay fresh (the default).
    if (path.startsWith('/_astro/')) out.headers.set('cache-control', 'public, max-age=31536000, immutable');
    else if (/\.(webp|png|svg|ico)$/.test(path)) out.headers.set('cache-control', 'public, max-age=86400');
  }
  return out;
}

async function waitlist(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const wantsJson = (request.headers.get('accept') ?? '').includes('application/json');
  let back = '/';
  const reply = (status: number, result: 'ok' | 'invalid' | 'error') =>
    wantsJson
      ? Response.json(result === 'ok' ? { ok: true } : { ok: false, error: result }, { status })
      : Response.redirect(`${url.origin}${back}?waitlist=${result}#waitlist`, 303);

  // Only accept form posts from this site. Browsers always say where a form
  // post comes from; 'null' (a sandboxed page) is not this site either.
  if (request.headers.get('origin') !== url.origin) return reply(403, 'error');

  // A person signs up once; a bot keeps going. The visitor's address is only
  // the key of a one-minute counter at Cloudflare, never stored here.
  if (env.WAITLIST_LIMIT) {
    const { success } = await env.WAITLIST_LIMIT.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' });
    if (!success) return reply(429, 'error');
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply(400, 'invalid');
  }
  if (form.get('from') === '/nl') back = '/nl';

  // Honeypot: a field hidden from people. Pretend it worked so bots move on.
  if (String(form.get('company') ?? '').trim()) return reply(200, 'ok');

  const email = String(form.get('email') ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) return reply(400, 'invalid');

  try {
    // Signing up twice is fine: the address is stored once.
    const result = await env.DB.prepare('INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?, ?)')
      .bind(email, new Date().toISOString())
      .run();
    // Only new addresses ping Discord; the answer doesn't wait for it.
    const isNew = Boolean(result.meta?.changes);
    if (isNew && env.DISCORD_WEBHOOK) ctx.waitUntil(ping(env));
    // Only a new address gets the welcome; signing up again sends nothing.
    if (isNew && env.RESEND_API_KEY) ctx.waitUntil(welcome(env, email, back === '/nl' ? 'nl' : 'en'));
    if (!isNew || !env.DISCORD_WEBHOOK) console.log('waitlist: no ping', { isNew, webhookSet: Boolean(env.DISCORD_WEBHOOK) });
  } catch (err) {
    console.error('waitlist insert failed', err);
    return reply(500, 'error');
  }
  return reply(200, 'ok');
}

// The number on the list, nothing else. Cached briefly so a busy page doesn't
// ask the database on every visit.
async function count(env: Env): Promise<Response> {
  try {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM waitlist').first<{ n: number }>();
    return secure(
      Response.json({ count: row?.n ?? 0 }, { headers: { 'cache-control': 'public, max-age=300' } }),
      '/api/waitlist/count',
    );
  } catch (err) {
    console.error('waitlist count failed', err);
    return secure(Response.json({ count: null }, { status: 503 }), '/api/waitlist/count');
  }
}

// The welcome email, through Resend's API. Failures are logged without the
// address; the sign-up itself already succeeded.
async function welcome(env: Env, to: string, lang: 'en' | 'nl'): Promise<void> {
  try {
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM waitlist WHERE created_at > ?').bind(since).first<{ n: number }>();
    if ((row?.n ?? 0) > WELCOMES_PER_DAY) {
      console.warn('welcome email skipped: more sign-ups today than WELCOMES_PER_DAY');
      return;
    }
    const mail = welcomeEmail(lang, CONTACT_EMAIL);
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: 'NEVERMADE OUTDOOR CLUB <hello@nevermadeoutdoorclub.com>',
        to: [to],
        reply_to: CONTACT_EMAIL,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      }),
    });
    if (res.ok) console.log('welcome email sent', { lang });
    else console.error('welcome email failed', { status: res.status, body: (await res.text()).slice(0, 200) });
  } catch (err) {
    console.error('welcome email failed', err);
  }
}

// "New waitlist sign-up: 23 on the list." No address, nothing else.
async function ping(env: Env): Promise<void> {
  try {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM waitlist').first<{ n: number }>();
    const n = row?.n ?? 0;
    const res = await fetch(env.DISCORD_WEBHOOK!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: `New waitlist sign-up: **${n}** on the list.`,
        allowed_mentions: { parse: [] },
      }),
    });
    // Log the outcome with the webhook's id only (never its token).
    const id = env.DISCORD_WEBHOOK!.match(/webhooks\/(\d+)/)?.[1] ?? 'not a webhook URL';
    if (res.ok) console.log('discord ping sent', { status: res.status, webhook: id });
    else console.error('discord ping failed', { status: res.status, webhook: id, body: (await res.text()).slice(0, 200) });
  } catch (err) {
    console.error('discord ping failed', err);
  }
}
