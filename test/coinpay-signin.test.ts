import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Auth, type Mail } from '../src/auth.ts'
import { coinpayOAuthFromEnv, placeholderEmail } from '../src/coinpay-signin.ts'
import { Store } from '../src/db.ts'
import { Media } from '../src/media.ts'
import { createApp } from '../src/server.ts'
import { BuiltIndie } from '../src/service.ts'

type Person = { sub: string; email?: string; name?: string; /** Tamper with the id_token CoinPay returns. */ idToken?: 'none' | 'wrong-nonce' | 'wrong-aud' | 'wrong-iss' | 'expired' | 'other-sub' }

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: object) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`

/**
 * A fake CoinPay: the token endpoint hands out an access token and an id_token per
 * code (carrying the nonce the authorize request sent), userinfo says who it is.
 */
function fakeCoinPay(people: Record<string, Person>) {
  const seen: { url: string; body: string }[] = []
  /** code -> the nonce of the authorize request it answers (what CoinPay remembers). */
  const nonces: Record<string, string> = {}
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const body = String(init?.body ?? '')
    seen.push({ url, body })
    if (url.endsWith('/api/oauth/token')) {
      const code = new URLSearchParams(body).get('code') ?? ''
      const who = people[code]
      if (!who) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      const now = Math.floor(Date.now() / 1000)
      const claims = {
        iss: who.idToken === 'wrong-iss' ? 'https://evil.example' : 'https://coinpayportal.com',
        aud: who.idToken === 'wrong-aud' ? 'cp_someone_else' : 'cp_test',
        sub: who.idToken === 'other-sub' ? 'did:coinpay:someone-else' : who.sub,
        iat: now,
        exp: who.idToken === 'expired' ? now - 3600 : now + 3600,
        nonce: who.idToken === 'wrong-nonce' ? 'not-the-nonce' : nonces[code],
        email: who.email,
        name: who.name,
      }
      return Response.json({ access_token: `at-${code}`, token_type: 'Bearer', expires_in: 3600, ...(who.idToken === 'none' ? {} : { id_token: jwt(claims) }) })
    }
    if (url.endsWith('/api/oauth/userinfo')) {
      const h = (init?.headers ?? {}) as Record<string, string>
      const who = String(h.authorization ?? h.Authorization ?? '').replace(/^Bearer at-/, '')
      const p = people[who]
      return p ? Response.json({ sub: p.sub, email: p.email, name: p.name, email_verified: false }) : new Response('no', { status: 401 })
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
  return { fetch: f, seen, nonces }
}

function setup(people: Record<string, Person> = {}, on = true) {
  const dir = mkdtempSync(join(tmpdir(), 'builtindie-cp-'))
  const store = new Store(join(dir, 'test.db'), 'x'.repeat(32))
  const service = new BuiltIndie(store, new Media(join(dir, 'media')), { origin: 'https://built.indie.pit.world', coinpay: null, featureUsd: 19, featureDays: 7, screenshots: false })
  const mail: Mail[] = []
  const cp = fakeCoinPay(people)
  const app = createApp({ service, auth: new Auth(store, async (m) => void mail.push(m)), secureCookies: false, mailer: async (m) => void mail.push(m), coinpayOAuth: on ? { clientId: 'cp_test', clientSecret: 'shh', issuer: 'https://coinpayportal.com', fetch: cp.fetch } : null })
  const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`http://localhost${path}`, init), { ip: '1.2.3.4' })
  /** Start the flow; returns the state cookie and the state CoinPay would echo back. */
  const start = async (next = '', cookie = '') => {
    const r = await call(`/api/v1/coinpay/login${next ? `?next=${encodeURIComponent(next)}` : ''}`, cookie ? { headers: { cookie } } : {})
    const to = new URL(r.headers.get('location')!)
    const set = r.headers.get('set-cookie')!
    return { r, to, state: to.searchParams.get('state')!, nonce: to.searchParams.get('nonce')!, cookie: set.split(';')[0]!, set }
  }
  /** CoinPay redirects back with the code, having remembered the nonce of this authorize request. */
  const finish = (s: { state: string; nonce: string; cookie: string }, code: string, session = '') => (cp.nonces[code] = s.nonce, call(`/api/v1/coinpay/callback?code=${code}&state=${s.state}`, { headers: { cookie: [s.cookie, session].filter(Boolean).join('; ') } }))
  const tokenCalls = () => cp.seen.filter((x) => x.url.endsWith('/api/oauth/token')).length
  const users = () => (store.db.query('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n
  const sessionOf = (r: Response) => (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie') ?? '']).map((c) => c.split(';')[0]!).find((c) => c.startsWith('bi_session=') && c.length > 'bi_session='.length) ?? ''
  return { store, call, mail, cp, start, finish, sessionOf, tokenCalls, users }
}

describe('Sign in with CoinPay', () => {
  test('login redirects to CoinPay authorize with PKCE S256 and a nonce; the state cookie is HttpOnly and scoped', async () => {
    const { start, call } = setup()
    const { r, to, set } = await start('/p/x')
    expect(r.status).toBe(302)
    expect(to.origin + to.pathname).toBe('https://coinpayportal.com/api/oauth/authorize')
    expect(to.searchParams.get('client_id')).toBe('cp_test')
    expect(to.searchParams.get('redirect_uri')).toBe('https://built.indie.pit.world/api/v1/coinpay/callback')
    expect(to.searchParams.get('code_challenge_method')).toBe('S256')
    expect(to.searchParams.get('code_challenge')).toBeTruthy()
    expect(to.searchParams.get('nonce')!.length).toBeGreaterThanOrEqual(32)
    expect(to.searchParams.get('scope')).toBe('openid profile email')
    expect(set).toContain('HttpOnly')
    expect(set).toContain('SameSite=Lax')
    // The cookie holds what the callback needs, and a fresh state + nonce each time.
    const again = await start()
    expect(again.state).not.toBe(to.searchParams.get('state'))
    expect(again.nonce).not.toBe(to.searchParams.get('nonce'))
    expect(set).toContain('Path=/api/v1/coinpay')
    // The button shows on /login.
    expect(await (await call('/login')).text()).toContain('Sign in with CoinPay')
  })

  test('a new CoinPay account becomes a member (display name from CoinPay, never its email); returning signs in again', async () => {
    const { start, finish, store, call, sessionOf, cp } = setup({ good: { sub: 'did:coinpay:abc', email: 'cara@example.com', name: 'Cara Coin' }, renamed: { sub: 'did:coinpay:abc', email: 'someone-else@example.com', name: 'Cara' } })
    const s = await start('/leaderboard')
    const r = await finish(s, 'good')
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe('/leaderboard')
    const session = sessionOf(r)
    expect(session).toBeTruthy()
    const u = store.identityUser('coinpay', 'did:coinpay:abc')!
    expect(u.email).toBe(placeholderEmail('did:coinpay:abc'))
    expect(u.displayName).toBe('Cara Coin')
    expect(store.userByEmail('cara@example.com')).toBeNull()
    // The verifier went to the token endpoint.
    expect(cp.seen.find((x) => x.url.endsWith('/token'))!.body).toContain('code_verifier=')
    const me = await (await call('/me', { headers: { cookie: session } })).text()
    expect(me).toContain('Signed in with CoinPay as Cara Coin')
    expect(me).not.toContain('coinpay.invalid')
    // Next time: same member.
    const again = await finish(await start(), 'good')
    expect(store.db.query('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 })
    expect(again.headers.get('location')).toBe('/me')
    // Bound by sub: the same CoinPay account under another email is still the same member.
    const moved = await finish(await start(), 'renamed')
    expect(moved.headers.get('location')).toBe('/me')
    expect(store.identityUser('coinpay', 'did:coinpay:abc')!.id).toBe(u.id)
    expect(store.userByEmail('someone-else@example.com')).toBeNull()
    expect(store.db.query('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 })
  })

  test('never by email: a CoinPay login carrying an existing member\'s email gets a new member of its own, not that account', async () => {
    const { start, finish, store, call, mail, sessionOf } = setup({ dup: { sub: 'did:coinpay:dup', email: 'Ann@Example.com', name: 'Not Ann' }, other: { sub: 'did:coinpay:other' } })
    const ann = store.findOrCreateUser('ann@example.com')
    const r = await finish(await start(), 'dup')
    // Signed in, but as a fresh member: nothing says the address has an account here.
    expect(r.headers.get('location')).toBe('/me?coinpay=welcome')
    const mallory = store.identityUser('coinpay', 'did:coinpay:dup')!
    expect(mallory.id).not.toBe(ann.id)
    expect(mallory.email).toBe(placeholderEmail('did:coinpay:dup'))
    expect(store.userByEmail('ann@example.com')!.id).toBe(ann.id)
    expect(store.identities(ann.id)).toEqual([])
    const me = await (await call('/me', { headers: { cookie: sessionOf(r) } })).text()
    expect(me).not.toContain('ann@example.com')

    // Connecting CoinPay to an existing account happens only while signed in to it.
    await call('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' }, body: 'email=ann%40example.com' })
    const token = mail.at(-1)!.text.match(/token=([\w-]+)/)![1]!
    const annSession = (await call(`/auth/verify?token=${token}`)).headers.get('set-cookie')!.split(';')[0]!
    expect(await (await call('/me', { headers: { cookie: annSession } })).text()).toContain('Connect CoinPay')
    const linked = await finish(await start('', annSession), 'other', annSession)
    expect(linked.headers.get('location')).toBe('/me?coinpay=connected#signin')
    expect(store.identityUser('coinpay', 'did:coinpay:other')!.id).toBe(ann.id)
    expect(sessionOf(linked)).toBe('')
    // A CoinPay account already bound elsewhere cannot be taken by connecting it.
    const taken = await finish(await start('', annSession), 'dup', annSession)
    expect(taken.headers.get('location')).toBe('/me?coinpay=taken#signin')
    expect(store.identityUser('coinpay', 'did:coinpay:dup')!.id).toBe(mallory.id)
  })

  test('a state mismatch never reaches the token endpoint', async () => {
    const { start, call, tokenCalls, users } = setup({ good: { sub: 'did:coinpay:abc' } })
    const s = await start()
    for (const q of [`code=good&state=forged`, `code=good`, `code=good&state=`, `code=good&state=${s.state}x`, `error=access_denied&state=forged`]) {
      const r = await call(`/api/v1/coinpay/callback?${q}`, { headers: { cookie: s.cookie } })
      expect(r.headers.get('location')).toBe('/login?error=coinpay-state')
    }
    // No saved state at all (cookie missing or tampered): refused before any exchange too.
    expect((await call(`/api/v1/coinpay/callback?code=good&state=${s.state}`)).headers.get('location')).toBe('/login?error=coinpay-expired')
    expect((await call(`/api/v1/coinpay/callback?code=good&state=${s.state}`, { headers: { cookie: 'bi_cp=garbage' } })).headers.get('location')).toBe('/login?error=coinpay-expired')
    expect(tokenCalls()).toBe(0)
    expect(users()).toBe(0)
  })

  test('a bad or missing id_token (nonce, audience, issuer, expiry, sub) is a sign-in error, never a 500, and binds nothing', async () => {
    const kinds = ['none', 'wrong-nonce', 'wrong-aud', 'wrong-iss', 'expired', 'other-sub'] as const
    const { start, finish, store, tokenCalls, users } = setup(Object.fromEntries(kinds.map((k) => [k, { sub: `did:coinpay:${k}`, email: 'x@example.com', idToken: k }])))
    for (const k of kinds) {
      const r = await finish(await start(), k)
      expect(r.status).toBe(302)
      expect(r.headers.get('location')).toBe('/login?error=coinpay-failed')
      expect(store.identityUser('coinpay', `did:coinpay:${k}`)).toBeNull()
    }
    expect(tokenCalls()).toBe(kinds.length)
    expect(users()).toBe(0)
    // A nonce from a different authorize request (replayed code) fails the same way.
    const { start: start2, cp, call } = setup({ good: { sub: 'did:coinpay:abc' } })
    const a = await start2()
    const b = await start2()
    cp.nonces.good = a.nonce
    const r = await call(`/api/v1/coinpay/callback?code=good&state=${b.state}`, { headers: { cookie: b.cookie } })
    expect(r.headers.get('location')).toBe('/login?error=coinpay-failed')
  })

  test('forged or stale callbacks are refused; off without a client', async () => {
    const { start, call, store } = setup({ good: { sub: 'did:coinpay:abc' } })
    const s = await start()
    expect((await call(`/api/v1/coinpay/callback?code=good&state=forged`, { headers: { cookie: s.cookie } })).headers.get('location')).toBe('/login?error=coinpay-state')
    expect((await call(`/api/v1/coinpay/callback?code=good&state=${s.state}`)).headers.get('location')).toBe('/login?error=coinpay-expired')
    expect((await call(`/api/v1/coinpay/callback?code=bad&state=${s.state}`, { headers: { cookie: s.cookie } })).headers.get('location')).toBe('/login?error=coinpay-failed')
    expect((await call(`/api/v1/coinpay/callback?error=access_denied&state=${s.state}`, { headers: { cookie: s.cookie } })).headers.get('location')).toBe('/login?error=coinpay-denied')
    expect(store.db.query('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 })
    const off = setup({}, false)
    expect((await off.call('/api/v1/coinpay/login')).headers.get('location')).toBe('/login?error=coinpay-off')
    expect(await (await off.call('/login')).text()).not.toContain('Sign in with CoinPay')
    expect(coinpayOAuthFromEnv({})).toBeNull()
    expect(coinpayOAuthFromEnv({ COINPAY_OAUTH_CLIENT_ID: 'a', COINPAY_OAUTH_CLIENT_SECRET: 'b' })).toMatchObject({ clientId: 'a', issuer: 'https://coinpayportal.com' })
  })
})
