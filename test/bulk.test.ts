import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Auth } from '../src/auth.ts'
import { categorize, categoryKey, categoryLabels, CATEGORIES } from '../src/browse.ts'
import { BULK_LIMITS, bulkAdapter, bulkWidget, chromeScreenshots, createBulk, guidedScript, guidedWidget, siteBadgeSnippet, stagingId, sweepStaged, type Bulk } from '../src/bulk.ts'
import { share } from '../src/html.ts'
import { createMcpServer } from '../src/mcp.ts'
import { BuiltIndieClient } from '../src/client.ts'
import { bulkLine, main } from '../src/cli.ts'
import { Store } from '../src/db.ts'
import { Media, MIN_SHOT_BYTES, usableShot } from '../src/media.ts'
import { createApp } from '../src/server.ts'
import { BuiltIndie, tagline } from '../src/service.ts'

const PNG = (w: number, h: number) => {
  const b = new Uint8Array(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, w)
  new DataView(b.buffer).setUint32(20, h)
  return b
}

const page = (title: string, desc: string, body: string) =>
  `<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="${desc}"><meta property="og:image" content="/og.png"></head><body><h1>${title}</h1><p>${body}</p></body></html>`

const PAGES: Record<string, string> = {
  'https://ledgerly.dev/': page('Ledgerly: invoices for freelancers', 'Send invoices and get paid.', 'Ledgerly sends invoices, chases late payers and reconciles payments for freelancers and small studios. '.repeat(8)),
  'https://bandly.io/': page('Bandly', 'Find bands near you.', 'Bandly lists concerts and local bands, with playlists for every gig in your city. '.repeat(8)),
  // Carries our badge, as the Badge step hands it out.
  'https://gigmap.fm/': page('Gigmap', 'Every gig on a map.', `Gigmap puts concerts and local bands on a map, with a playlist for every gig in your city. ${'Find a show tonight and listen before you go. '.repeat(8)}<a href="https://built.indie.pit.world/for?site=https%3A%2F%2Fgigmap.fm%2F"><img src="https://built.indie.pit.world/for.svg?site=https%3A%2F%2Fgigmap.fm%2F" alt="Launched on built.indie"></a>`),
  'https://parkedsite.com/': page('parkedsite.com is for sale', 'This domain is for sale', 'This domain may be for sale. Buy this domain today. Domain parking by a registrar.'),
}

/** One fake web for both sides: bulk-submit's fetcher and built.indie's own reader. */
function fakeWeb() {
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input)
    if (PAGES[url]) return new Response(PAGES[url], { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (url.endsWith('/og.png')) return new Response(PNG(1200, 630))
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
  const fetcher = {
    check: async (u: string) => new URL(u),
    page: async (u: string) => {
      const text = PAGES[u]
      if (!text) throw Object.assign(new Error(`HTTP 404 for ${u}`), { code: 'status', status: 404 })
      return { url: u, status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, text, via: 'fake' }
    },
    json: async () => {
      throw new Error('no manifest')
    },
  }
  return { fetch: fetchImpl, resolve: async () => ['93.184.216.34'], fetcher }
}

/** The model, faked: Ledgerly is finance, anything else music. */
const fakeAi = {
  calls: 0,
  async generateObject(req: any) {
    fakeAi.calls++
    const text = JSON.stringify(req)
    const finance = text.includes('Ledgerly')
    return {
      object: {
        short: finance ? 'Ledgerly sends invoices and chases late payers for freelancers.' : 'Bandly lists local concerts and bands with playlists.',
        long: finance ? 'Ledgerly sends invoices for freelancers and small studios. It chases late payers by email and reconciles payments when they land.' : 'Bandly lists concerts and local bands in your city. Every gig comes with a playlist of the bands playing.',
        category: finance ? 'Finance & payments' : 'Music & audio',
        tags: finance ? ['invoicing', 'freelancers'] : ['concerts', 'music'],
        quality: 80,
        spam: false,
        reason: 'A real product with a clear purpose.',
      },
      provider: 'fake',
      model: 'fake-1',
    }
  },
}

const ADMIN = 'admin-key-0123456789'
let open: Bulk[] = []
afterEach(async () => {
  for (const b of open) await Promise.all([b.bulk.stop(), b.admin.stop()])
  open = []
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'builtindie-bulk-'))
  const web = fakeWeb()
  const store = new Store(join(dir, 'test.db'), 'x'.repeat(32))
  const media = new Media(join(dir, 'media'))
  const service = new BuiltIndie(store, media, { origin: 'https://built.indie.pit.world', coinpay: null, featureUsd: 19, featureDays: 7, screenshots: false, fetch: { fetch: web.fetch, resolve: web.resolve } })
  const shots: string[] = []
  const bulk = createBulk({
    service,
    screenshot: {
      async capture(url: string) {
        shots.push(url)
        return { desktop: { bytes: PNG(1280, 800), mime: 'image/png', width: 1280, height: 800, via: 'fake' }, errors: [] }
      },
    },
    options: { fetcher: web.fetcher as never, ai: fakeAi, reputation: false, indexNow: false, pollMs: 10, backoffMs: 10, maxAttempts: 2 },
  })
  open.push(bulk)
  const app = createApp({ service, auth: new Auth(store, async () => {}), adminKey: ADMIN, secureCookies: false, bulk })
  const call = (path: string, init: RequestInit = {}, ip = '1.2.3.4') => app.fetch(new Request(`http://localhost${path}`, init), { ip })
  const post = (domains: unknown, headers: Record<string, string> = {}, ip = '1.2.3.4') =>
    call('/api/submit/bulk', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify({ domains }) }, ip)
  return { dir, store, media, service, bulk, app, call, post, shots }
}

describe('bulk launch', () => {
  test('categories: the model picks from our own labels, and its pick files the listing first', () => {
    expect(categoryLabels()).toHaveLength(CATEGORIES.length + 1)
    expect(categoryLabels()).toContain('Finance & payments')
    expect(categoryKey('Finance & payments')).toBe('finance')
    expect(categoryKey('music')).toBe('music')
    expect(categoryKey('Other')).toBe('other')
    expect(categoryKey('Nonsense')).toBeNull()
    const p = { tags: ['music'], name: 'Bandly', tagline: 'Find bands', description: '', extras: { category: 'education' } }
    expect(categorize(p)[0]).toBe('education')
    expect(categorize(p)).toContain('music')
    expect(categorize({ ...p, extras: { category: 'made-up' } })).toEqual(['music'])
  })

  test('paste, validate, scan, describe, screenshot and launch, no human step', async () => {
    const t = setup()
    // As nginx hands it over from the relay: forwarded headers name the Moshpit host, not the public origin.
    const r = await t.post('ledgerly.dev\nhttps://bandly.io\nparkedsite.com\nnope.invalid\nledgerly.dev', { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'built.indie' })
    expect(r.status).toBe(202)
    const q = (await r.json()) as any
    expect(q.accepted).toBe(3)
    expect(q.duplicates).toBe(1)
    expect(q.rejected.map((x: any) => x.input)).toEqual(['nope.invalid'])
    // Handed back as the public sees us, not as nginx called us.
    expect(q.statusUrl).toBe(`https://built.indie.pit.world/api/submit/bulk/${q.batchId}`)
    await t.bulk.bulk.drain({ timeoutMs: 20_000 })

    const s = (await (await t.call(`/api/submit/bulk/${q.batchId}`)).json()) as any
    expect(s.finished).toBe(true)
    const by = Object.fromEntries(s.items.map((i: any) => [i.origin, i]))
    expect(by['https://parkedsite.com'].state).toBe('rejected')
    expect(by['https://parkedsite.com'].reason).toMatch(/parked|for-sale/)
    expect(by['https://ledgerly.dev'].state).toBe('done')
    expect(by['https://ledgerly.dev'].url).toMatch(/^https:\/\/built\.indie\.pit\.world\/p\//)
    expect(by['https://ledgerly.dev'].category).toBe('Finance & payments')

    const ledger = t.store.byUrl('https://ledgerly.dev/')!
    expect(ledger.status).toBe('live')
    expect(ledger.tagline).toBe('Ledgerly sends invoices and chases late payers for freelancers.')
    expect(ledger.description).toMatch(/reconciles payments/)
    expect(ledger.tags).toEqual(expect.arrayContaining(['invoicing']))
    expect(ledger.extras.category).toBe('finance')
    expect(ledger.extras.source).toBe('bulk')
    expect(ledger.submitterUser).toBeNull()
    expect(t.store.submissionsFrom('bulk:1.2.3.4', 0)).toBe(2)
    expect(categorize(ledger)[0]).toBe('finance')
    // Bulk submit's screenshot became the listing's; nothing left staged.
    expect(ledger.screenshot).toBe('home.png')
    expect(await t.media.read(ledger.id, 'home.png')).not.toBeNull()
    expect(existsSync(join(t.media.dir, stagingId('https://ledgerly.dev')))).toBe(false)
    expect(t.shots).toEqual(['https://ledgerly.dev/', 'https://bandly.io/'])

    const band = t.store.byUrl('https://bandly.io/')!
    expect(band.extras.category).toBe('music')

    // The listing page is live, with the description.
    const html = await (await t.call(`/p/${ledger.slug}`)).text()
    expect(html).toContain('reconciles payments')

    // Pasted again: already listed.
    const again = (await (await t.post('ledgerly.dev')).json()) as any
    await t.bulk.bulk.drain({ timeoutMs: 10_000 })
    const s2 = (await (await t.call(`/api/submit/bulk/${again.batchId}`)).json()) as any
    expect(s2.items[0].state).toBe('rejected')
    expect(s2.items[0].reason).toMatch(/already listed/)
  })

  test(`caps: ${BULK_LIMITS.anonymousPerIpPerDay} a day per address, ${BULK_LIMITS.memberPerDay} with a key, none for the admin`, async () => {
    const t = setup()
    const many = (n: number, tld = 'com') => Array.from({ length: n }, (_, i) => `site${i}-${tld}.${tld}`)
    const anon = (await (await t.post(many(60))).json()) as any
    expect(anon.accepted).toBe(50)
    expect(anon.truncated).toBe(10)
    const full = await t.post(['one-more.com'])
    expect(full.status).toBe(429)
    expect(((await full.json()) as any).detail).toMatch(/daily limit of 50/)
    // Another address has its own allowance.
    expect(((await (await t.post(['other-ip.com'], {}, '5.6.7.8')).json()) as any).accepted).toBe(1)

    const user = t.store.findOrCreateUser('maker@example.com')
    const key = t.store.newApiKey(user.id)
    const member = (await (await t.post(many(60, 'net'), { authorization: `Bearer ${key}` })).json()) as any
    expect(member.accepted).toBe(60)
    expect(member.truncated).toBe(0)

    const admin = await t.post(many(1500, 'org'), { authorization: `Bearer ${ADMIN}` })
    expect(admin.status).toBe(202)
    expect(((await admin.json()) as any).accepted).toBe(1500)
  })

  test('a form on another site cannot submit with a visitor\'s session', async () => {
    const t = setup()
    const r = await t.post(['ledgerly.dev'], { 'sec-fetch-site': 'cross-site' })
    expect(r.status).toBe(403)
  })

  test('/launch/bulk: the widget in our layout, its script from our origin, linked from /submit', async () => {
    const t = setup()
    const html = await (await t.call('/launch/bulk')).text()
    expect(html).toContain('class="bulk-submit"')
    expect(html).toContain('data-action="/api/submit/bulk"')
    expect(html).toContain('<script src="/bulk-submit.js" defer></script>')
    expect(html).not.toMatch(/<script>\(\(\)=>/)
    expect(html).toContain('pit.world')
    expect(bulkWidget()).not.toContain('<script>')
    const js = await t.call('/bulk-submit.js')
    expect(js.headers.get('content-type')).toContain('javascript')
    expect(await js.text()).toContain('EventSource')
    expect(await (await t.call('/submit')).text()).toContain('href="/launch/bulk"')
    const bare = await t.call('/api/submit/bulk')
    expect(bare.status).toBe(302)
    expect(bare.headers.get('location')).toBe('/launch/bulk')
  })

  test('adapter: taken-down listings count as listed; stale staged screenshots are swept', async () => {
    const t = setup()
    const a = bulkAdapter(t.service)
    expect(await a.exists('https://ledgerly.dev')).toBe(false)
    const { product } = await t.service.submit({ url: 'https://ledgerly.dev' }, 'x', null, true)
    t.store.update(product.id, { status: 'hidden' })
    expect(await a.exists('https://ledgerly.dev')).toBe(true)
    expect(await a.exists('https://www.ledgerly.dev')).toBe(true)
    const url = await a.saveImage!({ origin: 'https://gone.dev', kind: 'screenshot', bytes: PNG(10, 10), mime: 'image/png', width: 10, height: 10 })
    expect(url).toBe(`https://built.indie.pit.world/m/${stagingId('https://gone.dev')}/home.png`)
    expect(await (await t.call(new URL(url!).pathname)).arrayBuffer()).toHaveProperty('byteLength', 33)
    expect(await sweepStaged(t.media.dir, 86_400_000)).toBe(0)
    expect(await sweepStaged(t.media.dir, 86_400_000, Date.now() + 2 * 86_400_000)).toBe(1)
  })

  test('CLI: launch --bulk reads stdin, follows each domain to its listing', async () => {
    const t = setup()
    const client = new BuiltIndieClient('http://localhost', undefined, ((input: string | URL, init?: RequestInit) => t.app.fetch(new Request(String(input), init), { ip: '9.9.9.9' })) as typeof fetch)
    const lines: string[] = []
    const errs: string[] = []
    const run = main(['launch', '--bulk'], { log: (s) => lines.push(s), error: (s) => errs.push(s) }, client, async () => 'ledgerly.dev\nparkedsite.com\n')
    const code = await run
    expect(code).toBe(0)
    expect(errs[0]).toMatch(/Queued 2 domains\. Batch b_/)
    expect(lines.some((l) => l.startsWith('✓ ledgerly.dev  https://built.indie.pit.world/p/'))).toBe(true)
    expect(lines.some((l) => l.startsWith('✗ parkedsite.com  rejected: '))).toBe(true)
    expect(errs.at(-1)).toMatch(/Done: 1 launched, 1 rejected, 0 failed of 2/)
    expect(bulkLine({ origin: 'https://x.dev', state: 'failed', reason: 'timeout' } as never)).toBe('✗ x.dev  failed: timeout')
  }, 30_000)

  test('screenshots: Chrome first, then bulk submit\'s own chain for sites that turn Chrome away', async () => {
    const shot = { bytes: PNG(1280, 900), mime: 'image/png', width: 1280, height: 900, via: 'tronbrowser' }
    const viaChrome = await chromeScreenshots({ chrome: async () => PNG(1280, 800), fallback: { capture: async () => ({ desktop: shot, errors: [] }) } }).capture('https://x.dev/')
    expect(viaChrome.desktop?.via).toBe('chrome')
    const big = new Uint8Array(MIN_SHOT_BYTES)
    big.set(PNG(1280, 900))
    const bigShot = { ...shot, bytes: big }
    expect((await chromeScreenshots({ chrome: async () => null, fallback: { capture: async () => ({ desktop: bigShot, errors: [] }) } }).capture('https://x.dev/')).desktop?.via).toBe('tronbrowser')
    // A blank "Not found" picture from the fallback is no screenshot.
    const blank = await chromeScreenshots({ chrome: async () => null, fallback: { capture: async () => ({ desktop: shot, errors: [] }) } }).capture('https://x.dev/')
    expect(blank.desktop).toBeUndefined()
    expect(blank.errors[1]).toMatch(/blank page/)
    expect(usableShot(PNG(1280, 800))).toBe(false)
    expect(usableShot(big)).toBe(true)
    expect(usableShot(null)).toBe(false)
    const none = await chromeScreenshots({ chrome: async () => null, fallback: { capture: async () => ({ errors: ['relay busy'] }) } }).capture('https://x.dev/')
    expect(none.desktop).toBeUndefined()
    expect(none.errors).toEqual(['headless Chrome took no screenshot', 'relay busy'])
  })

  test('tagline: the model\'s sentence, whole or cut at a clause, never mid-word when avoidable', () => {
    expect(tagline('Short and sweet.')).toBe('Short and sweet.')
    expect(tagline('Bear Blog is a free, minimal blogging platform that serves plain pages with no trackers, ads or scripts.')).toBe('Bear Blog is a free, minimal blogging platform that serves plain pages with no trackers')
    const long = tagline('A'.repeat(30) + ' ' + 'word '.repeat(30))
    expect(long.length).toBeLessThanOrEqual(90)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('guided launch: Website, Screenshot, Review, Badge, Live', () => {
  const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body) })
  /** Submit one URL for review and wait until it is held for its submitter. */
  async function held(t: ReturnType<typeof setup>, url: string, headers: Record<string, string> = {}) {
    const r = await t.call('/api/submit/bulk', json({ url, review: true }, headers))
    expect(r.status).toBe(202)
    const { batchId } = (await r.json()) as any
    for (let i = 0; i < 400; i++) {
      await t.bulk.bulk.tick()
      const s = (await (await t.call(`/api/submit/bulk/${batchId}`)).json()) as any
      if (s.items[0].awaiting === 'review') return { batchId, status: s }
      if (['rejected', 'failed', 'done'].includes(s.items[0].state)) throw new Error(`not held: ${s.items[0].state} ${s.items[0].reason}`)
      await new Promise((ok) => setTimeout(ok, 10))
    }
    throw new Error('never reached review')
  }
  const finish = async (t: ReturnType<typeof setup>, batchId: string) => {
    for (let i = 0; i < 400; i++) {
      await t.bulk.bulk.tick()
      const s = (await (await t.call(`/api/submit/bulk/${batchId}`)).json()) as any
      if (s.finished) return s.items[0]
      await new Promise((ok) => setTimeout(ok, 10))
    }
    throw new Error('never finished')
  }

  test('/submit: the five steps in our layout, scripts from our origin, the one-URL form kept under More options', async () => {
    const t = setup()
    const html = await (await t.call('/submit')).text()
    expect(html).toContain('class="guided-submit"')
    expect(html).toContain('data-action="/api/submit/bulk"')
    expect(html).toContain('data-site="built.indie"')
    expect([...html.matchAll(/<li data-step="(\w+)"/g)].map((m) => m[1])).toEqual(['website', 'screenshot', 'review', 'badge', 'live'])
    expect(html).toContain('<script src="/guided-submit.js" defer></script>')
    // Our CSP takes no inline script: none from the widget, and nothing left for it to inject.
    const section = /<section class="guided-submit"[\s\S]*?<\/section>/.exec(html)![0]
    expect(section).not.toMatch(/<script>/)
    expect(html).toContain('<template class="gs-share-js"></template>')
    expect(guidedWidget()).not.toContain('<script>')
    // The form it grew from still posts to /submit.
    expect(html).toContain('class="card launch-more"')
    expect(html).toMatch(/<form class="submit-form" method="post" action="\/submit"/)
    expect(html).toContain('href="/launch/bulk"')
    expect(html).not.toContain('—')

    const js = await t.call('/guided-submit.js')
    expect(js.headers.get('content-type')).toContain('javascript')
    const src = await js.text()
    expect(src).toContain('review:true')
    expect(src).toContain('social.w3bs.org/intent/compose')
    expect(src).toContain('bi-launch-url')
    expect(() => new Function(src)).not.toThrow()
    expect(() => new Function(guidedScript())).not.toThrow()
    expect((await t.call('/share.js')).headers.get('content-type')).toContain('javascript')

    // A link may fill the first step; it is escaped and never starts it.
    const filled = await (await t.call('/submit?url=' + encodeURIComponent('acme.dev"><b>'))).text()
    expect(filled).toContain('name="url" required value="acme.dev&quot;&gt;&lt;b&gt;"')
    // The package's own page is ours.
    const own = await t.call('/api/submit/bulk/guided')
    expect(own.status).toBe(302)
    expect(own.headers.get('location')).toBe('/submit')
  })

  test('review: held before publish, edits win, then live with the share row', async () => {
    const t = setup()
    const { batchId, status } = await held(t, 'ledgerly.dev')
    expect(status.items[0].review.shortDescription).toMatch(/Ledgerly sends invoices/)
    expect(status.guided.categories).toContain('Finance & payments')
    expect(status.guided.badge.required).toBe(false)
    // The badge handed out before the listing has an address: the by-site one.
    expect(status.guided.badge.html).toBe('<a href="https://built.indie.pit.world/for?site=https%3A%2F%2Fledgerly.dev%2F"><img src="https://built.indie.pit.world/for.svg?site=https%3A%2F%2Fledgerly.dev%2F" alt="Launched on built.indie" width="200" height="44"></a>')
    expect(siteBadgeSnippet('https://built.indie.pit.world')).toContain('href="https://built.indie.pit.world/for"')
    // Nothing is listed while it waits.
    expect(t.store.byUrl('https://ledgerly.dev/')).toBeNull()

    // Another site cannot publish it or run its badge check.
    expect((await t.call(`/api/submit/bulk/${batchId}/review`, json({}, { 'sec-fetch-site': 'cross-site' }))).status).toBe(403)
    expect((await t.call(`/api/submit/bulk/${batchId}/badge`, json({}, { 'sec-fetch-site': 'cross-site' }))).status).toBe(403)

    // No badge on ledgerly.dev: said so, and the listing still publishes (the badge is optional).
    const badge = (await (await t.call(`/api/submit/bulk/${batchId}/badge`, json({}))).json()) as any
    expect(badge.verified).toBe(false)

    const pub = await t.call(`/api/submit/bulk/${batchId}/review`, json({ name: 'Ledgerly Pro', shortDescription: 'Invoices that chase themselves.' }))
    expect(pub.status).toBe(200)
    const item = await finish(t, batchId)
    expect(item.state).toBe('done')
    const p = t.store.byUrl('https://ledgerly.dev/')!
    expect(item.url).toBe(`https://built.indie.pit.world/p/${p.slug}`)
    expect(p.status).toBe('live')
    expect(p.name).toBe('Ledgerly Pro')
    expect(p.tagline).toBe('Invoices that chase themselves.')
    expect(p.extras.source).toBe('guided')
    expect(p.extras.category).toBe('finance')
    expect(p.submitterUser).toBeNull()
    expect(p.verifiedAt).toBeNull()
    expect(p.screenshot).toBe('home.png')

    // The listing page: the package's networks in our chips, "<name>, found on built.indie".
    const html = await (await t.call(`/p/${p.slug}`)).text()
    const page = encodeURIComponent(`https://built.indie.pit.world/p/${p.slug}`)
    const words = encodeURIComponent('Ledgerly Pro, found on built.indie')
    expect(html).toContain(`https://social.w3bs.org/intent/compose?text=${words}%20${page}`)
    expect(html).toContain(`https://x.com/intent/post?text=${words}&amp;url=${page}`)
    expect(html).toContain(`https://bsky.app/intent/compose?text=${words}%20${page}`)
    for (const net of ['x', 'bluesky', 'w3bs', 'mastodon', 'linkedin', 'reddit', 'hn', 'threads', 'facebook', 'telegram', 'whatsapp', 'email', 'copy']) {
      expect(html).toContain(`data-share="${net}"`)
      // Every network on the row is one the share beacon counts.
      expect((await t.call(`/p/${p.slug}/share?net=${net}`, { method: 'POST' })).status).toBe(200)
    }
    expect(html).toContain(`data-copy="https://built.indie.pit.world/p/${p.slug}"`)
    expect(html).toContain('<script src="/share.js" defer></script>')
    expect(share('https://built.indie.pit.world', { slug: 'a-b', name: 'A & "B"' })).toContain('data-text="A &amp; &quot;B&quot;, found on built.indie"')
  })

  test('badge: found in the Badge step, the listing is verified the way every badge is', async () => {
    const t = setup()
    const { batchId } = await held(t, 'gigmap.fm')
    const badge = (await (await t.call(`/api/submit/bulk/${batchId}/badge`, json({}))).json()) as any
    expect(badge.verified).toBe(true)
    expect(badge.href).toContain('built.indie.pit.world/for')
    await t.call(`/api/submit/bulk/${batchId}/review`, json({}))
    expect((await finish(t, batchId)).state).toBe('done')
    const p = t.store.byUrl('https://gigmap.fm/')!
    expect(p.status).toBe('live')
    expect(p.verifiedAt).not.toBeNull()
    expect(await (await t.call(`/p/${p.slug}`)).text()).toContain('✓ Verified')
  })

  test('badge added after the listing is live: Verify again marks it', async () => {
    const t = setup()
    const was = PAGES['https://bandly.io/']!
    try {
      const { batchId } = await held(t, 'bandly.io')
      await t.call(`/api/submit/bulk/${batchId}/review`, json({}))
      await finish(t, batchId)
      expect(t.store.byUrl('https://bandly.io/')!.verifiedAt).toBeNull()
      PAGES['https://bandly.io/'] = was.replace('</body>', `${siteBadgeSnippet('https://built.indie.pit.world', 'https://bandly.io/')}</body>`)
      const badge = (await (await t.call(`/api/submit/bulk/${batchId}/badge`, json({}))).json()) as any
      expect(badge.verified).toBe(true)
      expect(t.store.byUrl('https://bandly.io/')!.verifiedAt).not.toBeNull()
    } finally {
      PAGES['https://bandly.io/'] = was
    }
  })

  test('a signed-in member keeps the listing they launched; a pasted list stays unowned', async () => {
    const t = setup()
    const user = t.store.findOrCreateUser('maker@example.com')
    const key = t.store.newApiKey(user.id)
    const launched: string[] = []
    t.service.onLaunched = (id, p) => void launched.push(`${id}:${p.slug}`)
    const { batchId } = await held(t, 'ledgerly.dev', { authorization: `Bearer ${key}` })
    await t.call(`/api/submit/bulk/${batchId}/review`, json({}))
    await finish(t, batchId)
    const p = t.store.byUrl('https://ledgerly.dev/')!
    expect(p.status).toBe('live')
    expect(p.submitterUser).toBe(user.id)
    expect(t.store.canEdit(p, user)).toBe(true)
    expect(launched).toEqual([`${user.id}:${p.slug}`])

    const q = (await (await t.post(['bandly.io'], { authorization: `Bearer ${key}` })).json()) as any
    await finish(t, q.batchId)
    expect(t.store.byUrl('https://bandly.io/')!.submitterUser).toBeNull()
    expect(t.store.byUrl('https://bandly.io/')!.extras.source).toBe('bulk')
  })

  test('MCP and client: review, badge and share links', async () => {
    const t = setup()
    const client = new BuiltIndieClient('http://localhost', undefined, ((input: string | URL, init?: RequestInit) => t.app.fetch(new Request(String(input), init), { ip: '9.9.9.9' })) as unknown as typeof fetch)
    const q = await client.bulkSubmit('ledgerly.dev', { review: true })
    for (let i = 0; i < 400 && (await client.bulkStatus(q.batchId)).items[0]!.stages.publish.status !== 'review'; i++) {
      await t.bulk.bulk.tick()
      await new Promise((ok) => setTimeout(ok, 10))
    }
    expect((await client.bulkBadge(q.batchId)).verified).toBe(false)
    await client.bulkReview(q.batchId, { tags: ['billing'] })
    await finish(t, q.batchId)
    const p = t.store.byUrl('https://ledgerly.dev/')!
    expect(p.tags).toContain('billing')

    const server = createMcpServer(client) as any
    const tools = Object.keys(server._registeredTools)
    for (const name of ['submit_domains', 'batch_status', 'review_listing', 'verify_badge', 'share_links']) expect(tools).toContain(name)
    const out = await server._registeredTools.share_links.handler({ slug: p.slug }, {})
    const links = JSON.parse(out.content[0].text)
    expect(links.text).toBe(`${p.name}, found on built.indie`)
    expect(links.links.map((l: any) => l.id)).toEqual(['x', 'bluesky', 'w3bs', 'mastodon', 'linkedin', 'reddit', 'hackernews', 'threads', 'facebook', 'telegram', 'whatsapp', 'email'])
    expect(links.links.find((l: any) => l.id === 'w3bs').href).toContain('https://social.w3bs.org/intent/compose?text=')
  })
})
