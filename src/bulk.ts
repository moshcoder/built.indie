/**
 * Bulk launch: paste a list of domains, each one is validated, scanned, described and
 * launched with no human step (@profullstack/bulk-submit, the Unraid CA submit flow
 * without the person clicking through it).
 *
 * The split: bulk-submit owns intake, the checks (DNS, SSRF, HTTPS, parked pages,
 * duplicates, ThreatCrush reputation, adult, noindex), the one AI call (c0mpute
 * first, then OpenAI/Anthropic: short + long description, a category from our own
 * list, tags, quality, spam), batching, progress over SSE, and its own tables
 * (bulk_submit_batches, bulk_submit_items) in our SQLite file. built.indie owns the
 * listing: `service.bulkLaunch` reads the site the way every launch does (logo,
 * card, llms.txt, OpenSite, OpenProfile, OpenStack), takes the screenshot bulk
 * submit already made with our own headless Chrome, and lays the model's words and
 * category over it.
 *
 * Caps per 24 h: 50 domains per address without an account, 1,000 per account
 * (session or bi_ key), none for the admin bearer.
 */
import { createHash } from 'node:crypto'
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context, Hono } from 'hono'
import { createBulkSubmit, createScreenshotter, sqliteStore, type BulkSubmit, type BulkSubmitOptions, type ListingRecord, type Screenshotter, type SiteAdapter, type Who } from '@profullstack/bulk-submit'
import { createHandler, mountHono } from '@profullstack/bulk-submit/hono'
import { renderGuidedWidget } from '@profullstack/bulk-submit/guided'
import { SHARE_SCRIPT } from '@profullstack/bulk-submit/share'
import { renderWidget, SCRIPT } from '@profullstack/bulk-submit/ui'
import { categoryKey, categoryLabels } from './browse.js'
import { screenshot as chromeShot, usableShot } from './media.js'
import type { BuiltIndie } from './service.js'

export const BULK_BASE = '/api/submit/bulk'
export const BULK_SCRIPT_PATH = '/bulk-submit.js'
export const GUIDED_SCRIPT_PATH = '/guided-submit.js'
export const SHARE_SCRIPT_PATH = '/share.js'
/** The name share text and the guided page use: "<name>, found on built.indie". */
export const SITE_NAME = 'built.indie'
/** sessionStorage key: the homepage's one-box form hands its URL to the guided page (public/app.js). */
export const HANDOFF_KEY = 'bi-launch-url'
export const BULK_LIMITS = { anonymousPerIpPerDay: 50, memberPerDay: 1000, maxPerSubmit: 1000 }

/** Where a screenshot waits between bulk submit's enrich step and the launch: a media folder of its own, swept after a day. */
const STAGING = 'bulkshot'
export const stagingId = (origin: string) => `${STAGING}${createHash('sha256').update(origin).digest('hex').slice(0, 24)}`

export type BulkDeps = {
  service: BuiltIndie
  /** Tests pass their own; production uses our headless Chrome (media.ts). */
  screenshot?: BulkSubmitOptions['screenshot']
  /** Everything else createBulkSubmit takes (ai, fetcher, reputation, indexNow, timings): tests and env. */
  options?: Partial<BulkSubmitOptions>
}

const attr = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/**
 * The badge a launcher is handed before the listing has an address: the by-site badge the shared
 * footer uses (/for.svg?site=, /for?site=). It reads "Launch yours free" until the site is listed,
 * then shows the listing's live upvotes and links to it.
 */
export function siteBadgeSnippet(origin: string, homepage?: string | null): string {
  const q = homepage ? attr(`?site=${encodeURIComponent(homepage)}`) : ''
  return `<a href="${origin}/for${q}"><img src="${origin}/for.svg${q}" alt="Launched on built.indie" width="200" height="44"></a>`
}

export type AdapterOptions = {
  /** Was this batch a guided one-site launch (submitted with review: true)? Then the reviewed name is used and a signed-in submitter keeps the listing. */
  guided?: (batchId: string) => Promise<boolean>
}

/** The site contract: our categories, our duplicate check, our launch, our picture storage. */
export function bulkAdapter(service: BuiltIndie, o: AdapterOptions = {}): SiteAdapter {
  const { store, media, config } = service
  return {
    name: 'built.indie',
    categories: () => categoryLabels(),
    // Any listing of the homepage counts, taken down ones too: a bulk paste never brings one back.
    exists: (origin) => store.hasHomepage(origin),
    async saveImage(img) {
      if (img.kind !== 'screenshot') return null
      const id = stagingId(img.origin)
      await media.write(id, 'home.png', img.bytes, { width: img.width, height: img.height })
      return `${config.origin}/m/${id}/home.png`
    },
    async upsert(r: ListingRecord) {
      const id = stagingId(r.origin)
      const shot = r.screenshots.desktop ? await media.read(id, 'home.png') : null
      const key = categoryKey(r.category)
      const guided = o.guided ? await o.guided(r.batchId).catch(() => false) : false
      // A signed-in member's guided launch is theirs to edit, as a launch from the one-URL form is.
      const member = guided ? /^user:(.+)$/.exec(r.submittedBy.account ?? '')?.[1] : null
      const { product, existing } = await service.bulkLaunch({
        url: r.url,
        short: r.shortDescription,
        long: r.longDescription,
        category: key && key !== 'other' ? key : null,
        tags: r.tags,
        screenshot: shot,
        submitter: `bulk:${r.submittedBy.account ?? r.submittedBy.ip ?? 'anonymous'}`,
        ...(guided ? { name: r.name, source: 'guided' as const, user: member ? store.user(member) : null } : {}),
      })
      await media.remove(id)
      // The badge was found in the Badge step: recorded the way every badge is (the followed link and the ✓).
      if (r.badgeVerified && !existing) await service.verify(product).catch(() => false)
      return { url: `${config.origin}/p/${product.slug}` }
    },
    // The badge went up after the listing was live (Verify pressed later, or the MCP tool).
    async badgeVerified({ record }) {
      const p = store.byUrl(record.url) ?? store.bySite(record.origin)
      if (p?.status === 'live') await service.verify(p).catch(() => false)
    },
    // Adult sites go through the one-URL launch, signed in, where the Adult (18+) category is picked on purpose.
    policy: { adult: 'reject', noindex: 'reject', minQuality: 35 },
  }
}

/**
 * Bulk submit's screenshotter: our headless Chrome first (one at a time, as nobody when we run as
 * root), then bulk submit's own chain (c0mpute crawl.screenshot, the TronBrowser relay) for sites
 * that turn headless Chrome away (home.omg.lol answers it with an HTTP/2 protocol error).
 */
export function chromeScreenshots(o: { chrome?: (url: string) => Promise<Uint8Array | null>; fallback?: { capture: Screenshotter['capture'] } | null } = {}): Screenshotter {
  const chrome = o.chrome ?? ((url: string) => chromeShot(url))
  const fallback = o.fallback === undefined ? createScreenshotter({ sizes: ['desktop'] }) : o.fallback
  return {
    providers: [],
    async capture(url: string) {
      const png = await chrome(url).catch(() => null)
      if (png) return { desktop: { bytes: png, mime: 'image/png', width: 1280, height: 800, via: 'chrome' }, errors: [] }
      const errors = ['headless Chrome took no screenshot']
      const r = fallback ? await fallback.capture(url).catch((e: Error) => ({ desktop: undefined, errors: [e.message] })) : { desktop: undefined, errors: [] as string[] }
      // The fallbacks are headless browsers too: a site that answers them "Not found" gives a blank picture.
      const bytes = r.desktop?.bytes.length ?? 0
      if (r.desktop && !usableShot(r.desktop.bytes)) return { errors: [...errors, `${r.desktop.via}: blank page (${bytes} bytes)`] }
      return r.desktop ? { desktop: r.desktop, errors: [] } : { errors: [...errors, ...r.errors] }
    },
    async close() {},
  }
}

export type Bulk = { bulk: BulkSubmit; admin: BulkSubmit }

/**
 * Two engines over one store: `bulk` carries the caps and runs the worker; `admin` only queues
 * (no worker, no caps), so the admin bearer is unlimited without a second worker.
 */
export function createBulk(deps: BulkDeps): Bulk {
  const store = sqliteStore(deps.service.store.db as never)
  const env = process.env
  const indexNow = env.INDEXNOW_KEY ? { key: env.INDEXNOW_KEY, keyLocation: `${deps.service.config.origin}/${env.INDEXNOW_KEY}.txt` } : false
  const origin = deps.service.config.origin
  const base: BulkSubmitOptions = {
    adapter: bulkAdapter(deps.service, { guided: async (id) => Boolean(((await store.getBatch(id)) as { meta?: { review?: boolean } } | null)?.meta?.review) }),
    store,
    // Optional: a link back marks the listing verified (a followed link and the ✓); nobody is turned away without it.
    badge: { url: `${origin}/`, html: (record: { url?: string } | null) => siteBadgeSnippet(origin, record?.url), required: false, dofollow: false },
    screenshot: deps.screenshot ?? chromeScreenshots(),
    indexNow,
    concurrency: 3,
    onEvent: (e) => {
      if (e.type === 'error') console.error(`[bulk] ${(e.error as Error)?.message ?? e.error}`)
    },
    ...deps.options,
  }
  const bulk = createBulkSubmit({ ...base, limits: { maxPerSubmit: BULK_LIMITS.maxPerSubmit, perIpPerDay: BULK_LIMITS.anonymousPerIpPerDay, perAccountPerDay: BULK_LIMITS.memberPerDay, anonymous: true } })
  const admin = createBulkSubmit({ ...base, limits: { maxPerSubmit: 100_000, perAccountPerDay: Infinity, perIpPerDay: Infinity, anonymous: true } })
  return { bulk, admin }
}

/** Staged screenshots whose domain never launched (rejected later, or failed): gone after a day. */
export async function sweepStaged(dir: string, olderThanMs = 86_400_000, now = Date.now()): Promise<number> {
  let n = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith(STAGING)) continue
    const s = await stat(join(dir, name)).catch(() => null)
    if (s && now - s.mtimeMs > olderThanMs) {
      await rm(join(dir, name), { recursive: true, force: true }).catch(() => {})
      n++
    }
  }
  return n
}

/** The paste widget for our own layout: the inline script moves to BULK_SCRIPT_PATH (our CSP allows scripts from 'self' only). */
export function bulkWidget(): string {
  const html = renderWidget({
    action: BULK_BASE,
    title: 'Launch in bulk',
    intro: 'Paste one domain or a thousand: one per line, or separated by commas or spaces (CSV, JSON and OPML work too). Each one is validated (DNS, HTTPS, not parked, not already here), scanned (reputation, adult, noindex), read and described, screenshotted and launched on its own. Nothing waits for a person, and every pass or fail says why.',
    placeholder: 'yourproduct.com\nhttps://another.app\nthird.dev',
    button: 'Validate, scan and launch',
  })
  const out = html.replace(/<script>[\s\S]*?<\/script>/, `<script src="${BULK_SCRIPT_PATH}" defer></script>`)
  if (out === html) throw new Error('bulk-submit widget changed shape: its inline script was not found')
  return out
}

export const bulkScript = () => SCRIPT

/**
 * The guided launch (Website, Screenshot, Review, Badge, Live) for our own layout. Our CSP takes
 * scripts from 'self' only, so the widget's inline script is served at GUIDED_SCRIPT_PATH, and the
 * share row's script (which the widget would inject inline on the Live step) is run from there too.
 */
function guidedParts(): { markup: string; script: string } {
  const html = renderGuidedWidget({
    action: BULK_BASE,
    site: SITE_NAME,
    badge: true,
    title: 'Launch your product',
    intro: 'Paste your URL. We check it, take a screenshot and write the listing. You review it, add the badge if you like, and it goes live.',
    placeholder: 'yourproduct.com',
    rules: 'Free, no account. Real, working sites only: parked, spam and unsafe sites are turned away. Adult sites launch from "More options" below.',
  })
  const inline = /<script>([\s\S]*?)<\/script>/.exec(html)
  const emptied = html.replace(/<template class="gs-share-js">[\s\S]*?<\/template>/, '<template class="gs-share-js"></template>')
  if (!inline || emptied === html) throw new Error('bulk-submit guided widget changed shape: its inline script or share template was not found')
  return { markup: emptied.replace(inline[0], () => `<script src="${GUIDED_SCRIPT_PATH}" defer></script>`), script: inline[1]! }
}

/** The guided widget's markup. `url` fills the first step (a link to /submit?url=…); it never starts it. */
export function guidedWidget(url = ''): string {
  const { markup } = guidedParts()
  if (!url) return markup
  const filled = markup.replace('name="url" required', () => `name="url" required value="${attr(url.slice(0, 300))}"`)
  if (filled === markup) throw new Error('bulk-submit guided widget changed shape: its URL field was not found')
  return filled
}

/**
 * The guided page's script: the widget's own, then two things of ours. The share row drawn on the
 * Live step is wired up here (copy link, native share, the Mastodon server prompt), and a URL typed
 * into the homepage's one-box form (same origin, through sessionStorage) starts the first step.
 */
export function guidedScript(): string {
  const key = JSON.stringify(HANDOFF_KEY)
  return `${guidedParts().script}
;(()=>{const root=document.querySelector('.guided-submit');if(!root)return;
const box=root.querySelector('.gs-share');
if(box)new MutationObserver(()=>{${SHARE_SCRIPT}}).observe(box,{childList:true});
try{const u=sessionStorage.getItem(${key});if(u){sessionStorage.removeItem(${key});
if(!/s=/.test(location.hash)){const f=root.querySelector('.gs-form');f.querySelector('[name=url]').value=u;f.requestSubmit()}}}catch{}
})();`
}

/** The share row's script for listing pages: native share and the Mastodon server prompt (copy link is app.js's). */
export const shareScript = () => SHARE_SCRIPT

/**
 * Mount the API (POST {base}, GET {base}/:batchId, ?stream=1 for SSE) with mountHono, under our
 * own auth: `identify` turns the request into who is submitting, `isAdmin` lifts every cap.
 */
export function mountBulk(
  app: Hono<any>,
  b: Bulk,
  o: { identify: (c: Context) => { account: string | null; ip: string }; isAdmin: (c: Context) => boolean; worker?: boolean; /** The public origin, for the statusUrl and streamUrl handed back (we sit behind nginx and the relay). */ origin?: string },
): void {
  const who = new WeakMap<Request, Who>()
  /** The request as the public saw it: bulk submit builds statusUrl from the request's own origin. */
  const outside = (req: Request) => {
    if (!o.origin) return req
    const u = new URL(req.url)
    return new Request(`${o.origin}${u.pathname}${u.search}`, req)
  }
  const identify = (req: Request) => who.get(req) ?? null
  const worker = o.worker ?? true
  const handle = createHandler(b.bulk, { basePath: BULK_BASE, identify, page: false, worker, maxBodyBytes: 1_000_000, publicOrigin: o.origin })
  const adminHandle = createHandler(b.admin, { basePath: BULK_BASE, identify, page: false, worker: false, maxBodyBytes: 1_000_000, publicOrigin: o.origin })
  app.use(BULK_BASE, async (c, next) => {
    // The page is /launch/bulk; the bare API address sends people there.
    if (c.req.method === 'GET') return c.redirect('/launch/bulk')
    if (c.req.method === 'POST') {
      const req = outside(c.req.raw)
      if (o.isAdmin(c)) {
        who.set(req, { account: 'admin', ip: o.identify(c).ip })
        // Queued through the uncapped engine; the capped one's worker does the work.
        if (worker) b.bulk.start()
        return (await adminHandle(req)) ?? c.notFound()
      }
      who.set(req, o.identify(c))
      return (await handle(req)) ?? c.notFound()
    }
    await next()
  })
  // The guided flow's per-submission actions (POST {base}/:batchId/review|badge): the batch id is the
  // capability, but the package still asks who is calling, so they go through our identify too.
  app.use(`${BULK_BASE}/*`, async (c, next) => {
    if (c.req.method !== 'POST' || !/^\/[\w-]{3,64}\/(review|badge)\/?$/.test(c.req.path.slice(BULK_BASE.length))) return next()
    const req = outside(c.req.raw)
    who.set(req, o.isAdmin(c) ? { account: 'admin', ip: o.identify(c).ip } : o.identify(c))
    return (await handle(req)) ?? c.notFound()
  })
  // Status and the SSE stream (GET {base}/:batchId); POST {base} is answered above, with the public origin.
  mountHono(app, b.bulk, { basePath: BULK_BASE, identify, page: false, worker, maxBodyBytes: 1_000_000, publicOrigin: o.origin })
}
