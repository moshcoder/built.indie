/**
 * What built.indie does, once, for every surface: the web pages, the JSON API,
 * the CLI and the MCP server all end up here.
 *
 *   submit   URL in, a listing out: everything fetched, pictures saved. Free.
 *            Anonymous launches go live at once; a signed-in submitter checks a draft first.
 *   publish  the draft goes live on today's board
 *   claim    the domain's owner proves it (a DNS TXT record, or the badge with their token) and takes the listing
 *   refetch  read the homepage again (the maker changed their logo)
 *   verify   the maker put our badge on their site: a followed link back
 *   feature  pay on CoinPay's hosted checkout (any coin or PayPal) to sit on top for a week
 *   vote, comment, review, share   what members do on a listing; each pays karma (karma.ts)
 *   redeem   a credit code (@profullstack/redeem-credits) adds Featured days to a member's balance
 *   invites  3 single-use invite codes each (@profullstack/affiliates); a new member who
 *            joins through one gives both of them INVITE_BONUS_DAYS Featured days
 *
 * Products are described in the LogicSRC open specs: each one is an OpenSite
 * record (logicsrc.com/docs/opensite) and an OpenProfile.md with Kind
 * organization (logicsrc.com/docs/openprofile); a maker is an OpenProfile.md
 * of their own, which we read and link to.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { keyedSection, listSection, makeOpenProfile, renderOpenProfile } from '@profullstack/openprofile'
import { autofetch, clip, FetchError, normalizeUrl, readProfile, safeFetch, SOCIAL_KINDS, videoFrom, type FetchOptions, type SiteInfo, type Video } from './fetch.js'
import { dimensions, Media, screenshot } from './media.js'
import { ADULT, dayOf, makerIdFor, newId, Store, type Comment, type Product, type Review, type User } from './db.js'
import { Karma, ownerOf, SHARE_NETWORKS } from './karma.js'
import { cleanTags } from './tags.js'
import { validEmail } from './auth.js'
import { CoinPay, CoinPayError, readWebhook, verifyWebhook } from '@profullstack/coinpay-onboard'
import { Credits, sqliteStore as creditStore } from '@profullstack/redeem-credits'
import { Affiliates, sqliteStore as affiliateStore } from '@profullstack/affiliates'
import { Webhooks, sqliteStore as webhookStore, type GuardOptions } from '@profullstack/webhooks'

/** The unit a credit code grants: days a listing sits in the Featured slot. */
export const FEATURED_DAYS = 'featured_days'
/** Single-use invite codes each member can hand out. Scarce on purpose: an invite should mean something. */
export const INVITES_PER_PERSON = 3
/** Featured days both people get when an invite code is used by someone new. */
export const INVITE_BONUS_DAYS = 2
/** What a refused credit code means, in words. */
const REDEEM_REASONS: Record<string, string> = {
  invalid: 'That code is not valid.',
  expired: 'That code has expired.',
  used_up: 'That code has been used.',
  already_redeemed: 'You already redeemed that code.',
  revoked: 'That code was withdrawn.',
}

/** What built.indie tells a maker's webhooks about: things that happen to the listings they own. */
export const WEBHOOK_EVENTS = ['product.launched', 'product.claimed', 'product.verified', 'product.featured', 'product.upvoted', 'comment.created', 'review.created', 'invite.earned']

/** What an anonymous visitor is told wherever the Adult (18+) category is asked for. */
export const ADULT_NEEDS_ACCOUNT = 'The Adult (18+) category needs a signed-in account. Sign in, or send your API key (from /me) as authorization: Bearer bi_…'

export class InputError extends Error {
  constructor(message: string, readonly field?: string) {
    super(message)
  }
}

export type CoinPayConfig = { baseUrl: string; apiKey: string; businessId: string; webhookSecret: string; /** Tests pass their own. */ fetch?: typeof fetch }
export type Config = {
  origin: string
  coinpay: CoinPayConfig | null
  featureUsd: number
  featureDays: number
  fetch?: FetchOptions
  screenshots?: boolean
  /** Secret behind each person's claim token. */
  claimSecret?: string
  /** TXT lookups; tests pass their own. */
  resolveTxt?: (name: string) => Promise<string[][]>
  /** Karma per free Featured week (KARMA_PER_CREDIT, default 500). */
  karmaPerCredit?: number
  /** Checks on customer webhook URLs; tests allow private addresses. */
  webhookGuard?: GuardOptions
  /** How webhooks are delivered; tests pass their own. */
  webhookFetch?: typeof fetch
}

/** The record an owner adds: `_built-indie.<domain> TXT "built-indie-verify=<token>"` (or the same on the domain itself). */
export const CLAIM_LABEL = '_built-indie'
export const CLAIM_PREFIX = 'built-indie-verify='

/**
 * TXT records as public resolvers see them: every answer from 1.1.1.1 and 9.9.9.9, merged.
 * One Resolver per server on purpose: Bun 1.4's node:dns Resolver given two servers
 * answers ENOTFOUND for a record each of them serves alone, so no claim could succeed.
 * And fresh Resolvers per lookup: a long-lived one caches NXDOMAIN for the zone's SOA
 * minimum (often 30 min), so a maker who checks before adding the record stays refused.
 */
const publicDns = () =>
  ['1.1.1.1', '9.9.9.9'].map((server) => {
    const r = new Resolver({ timeout: 4000, tries: 2 })
    r.setServers([server])
    return r
  })
export async function publicTxt(name: string, resolvers: Pick<Resolver, 'resolveTxt'>[] = publicDns()): Promise<string[][]> {
  const answers = await Promise.all(resolvers.map((r) => r.resolveTxt(name).catch(() => [] as string[][])))
  return answers.flat()
}

/** Who is paying for a Featured slot: the email is required by CoinPay; the account is the member id, or the email for a guest. */
export type Buyer = { email: string; accountId?: string | null }

export type Edit = Partial<{ name: string; tagline: string; description: string; tags: string[] | string; makerName: string; makerProfile: string; videos: string[] | string; socials: Record<string, string>; remove: string[] | string }>

const list = (v: string[] | string | undefined) => (Array.isArray(v) ? v : String(v ?? '').split(/[\n,]+/)).map((s) => s.trim()).filter(Boolean)

/**
 * A one-line tagline (90, the edit form's limit) from the model's sentence: whole when it fits,
 * else cut at the last clause break (a comma or semicolon) that keeps it meaningful, else clipped.
 */
export function tagline(sentence: string, max = 90): string {
  const t = sentence.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const head = t.slice(0, max)
  const cut = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': '))
  return cut >= 40 ? head.slice(0, cut) : clip(t, max)
}

export class BuiltIndie {
  readonly karma: Karma
  /** Redeemable credit codes: Featured days, in the app's own database (credit_* tables). */
  readonly credits: Credits
  /** Scarce invite codes (aff_* tables). The open per-member link stays the app's own invite program. */
  readonly affiliates: Affiliates
  /** Customer webhooks (@profullstack/webhooks): endpoints per member, durable delivery (webhook_* tables). */
  readonly hooks: Webhooks
  constructor(readonly store: Store, readonly media: Media, readonly config: Config) {
    this.karma = new Karma(store, config.karmaPerCredit ?? 500)
    this.credits = new Credits(creditStore(store.db as never))
    this.affiliates = new Affiliates(affiliateStore(store.db as never), { defaultQuota: INVITES_PER_PERSON })
    this.hooks = new Webhooks({
      store: webhookStore(store.db as never),
      source: config.origin || 'https://built.indie.pit.world',
      eventTypes: WEBHOOK_EVENTS,
      ...(config.webhookFetch ? { fetchImpl: config.webhookFetch } : {}),
      ...(config.webhookGuard ? { guard: config.webhookGuard } : {}),
      log: (m) => console.log(m),
    })
  }

  /** The listing as a webhook carries it. */
  private hookProduct(p: Product) {
    const now = this.store.product(p.id) ?? p
    return { id: now.id, slug: now.slug, name: now.name, url: now.url, domain: now.domain, status: now.status, votes: now.votes, page: this.link(now), featured_until: now.featuredUntil ? new Date(now.featuredUntil).toISOString() : null }
  }

  /** Tell a member's webhooks; never in the way of what they did. Nobody to tell (an anonymous launch) is fine. */
  private hook(owner: string | null | undefined, type: string, p: Product, data: Record<string, unknown> = {}): void {
    if (!owner) return
    void this.hooks.emit(owner, type, { product: this.hookProduct(p), ...data }, { subject: `product:${p.slug}` }).catch((e) => console.error('built.indie: webhook:', e))
  }

  /** A listing got Featured time, however it was paid for. */
  private featured(productId: string, days: number, via: 'payment' | 'invite_credit' | 'featured_days'): void {
    const p = this.store.product(productId)
    if (p) this.hook(ownerOf(p), 'product.featured', p, { days, via })
  }

  /** Featured days this member holds (from credit codes and invite bonuses), not yet spent on a listing. */
  featuredDays(user: Pick<User, 'id'>): Promise<number> {
    return this.credits.balance(user.id, FEATURED_DAYS)
  }

  /** Redeem a credit code for the signed-in member. Returns what it added, in words; a refused code throws. */
  async redeem(user: Pick<User, 'id'>, code: string): Promise<{ message: string; days: number }> {
    if (!code.trim()) throw new InputError('Enter a code.', 'code')
    const r = await this.credits.redeem(code, user.id)
    if (!r.ok) throw new InputError(REDEEM_REASONS[r.reason] ?? 'That code did not work.', 'code')
    const g = r.grant
    const what = g.unit === FEATURED_DAYS ? `${g.amount} Featured day${g.amount === 1 ? '' : 's'}` : `${g.amount} ${g.unit}`
    const message = g.every === 'month' ? `Added ${what} every month${g.months ? ` for ${g.months} months` : ''}.` : `Added ${what}.`
    return { message: `${message} Use ${g.amount === 1 ? 'it' : 'them'} on any live listing you own.`, days: await this.featuredDays(user) }
  }

  /** Spend Featured days from the balance on a live listing: the same featured_until a paid week extends. */
  async spendFeaturedDays(p: Product, user: User, days: number): Promise<Product> {
    if (p.status !== 'live') throw new InputError('Only a live listing can be featured.')
    this.notAdult(p)
    if (!this.store.canEdit(p, user)) throw new InputError('You can only feature a listing you submitted or own.')
    const want = Math.floor(Number(days))
    if (!Number.isFinite(want) || want < 1) throw new InputError('Pick at least one day.', 'days')
    const r = await this.credits.spend(user.id, FEATURED_DAYS, want, `featured ${p.slug}`)
    if (!r.ok) throw new InputError(r.balance ? `You have ${r.balance} Featured day${r.balance === 1 ? '' : 's'} left.` : 'You have no Featured days. Redeem a code or use an invite.', 'days')
    this.store.extendFeatured(p.id, want)
    this.featured(p.id, want, 'featured_days')
    return this.store.product(p.id)!
  }

  /**
   * Someone new signed up through a scarce invite code: the code is spent, both get
   * INVITE_BONUS_DAYS Featured days, and the invite counts in the invite program
   * (the same invites row an invite link makes, so a sign-up is never counted twice).
   */
  async acceptInvite(code: string, user: User): Promise<{ ok: boolean; reason?: string; inviterId?: string }> {
    const r = await this.affiliates.redeemInvite(code, user.id)
    if (!r.ok) return { ok: false, reason: r.reason }
    const bonus = { unit: FEATURED_DAYS, amount: INVITE_BONUS_DAYS } as const
    await this.credits.grant(user.id, bonus, `invited by ${r.inviterId}`)
    await this.credits.grant(r.inviterId, bonus, `invited ${user.id}`)
    this.store.recordInvite(user.id, this.store.inviteCode(r.inviterId))
    return { ok: true, inviterId: r.inviterId }
  }

  /** A product page's public address. */
  link(p: Pick<Product, 'slug'>): string {
    return `${this.config.origin}/p/${p.slug}`
  }

  /** Read the URL and make a draft. A URL already live comes back as `existing` instead. `unlimited` (the admin) skips the hourly cap. */
  async submit(
    input: {
      url: string
      makerName?: string
      makerProfile?: string
      /** The Adult (18+) category: picked by a signed-in submitter or by staff, never guessed. */
      category?: string | null
      /** Staff only: what to list when the homepage will not be read (an age gate, a bot wall, robots.txt). */
      fallback?: { name?: string; tagline?: string; description?: string; tags?: string[] | string }
    },
    submitter: string,
    user: User | null = null,
    unlimited = false,
    /** Bulk submit: the homepage screenshot it already took (so Chrome runs once) and where the listing came from. */
    extra: { screenshot?: Uint8Array | null; source?: string; /** false: no screenshot of our own (bulk submit already tried Chrome and its fallbacks). */ shoot?: boolean } = {},
  ): Promise<{ product: Product; existing: boolean }> {
    let url: URL
    try {
      url = normalizeUrl(input.url)
    } catch (e) {
      throw new InputError((e as Error).message, 'url')
    }
    const category = String(input.category ?? '').trim().toLowerCase() || null
    if (category && category !== ADULT) throw new InputError(`category is "${ADULT}" or left out: every other category is read from the listing itself`, 'category')
    if (category === ADULT && !user && !unlimited) throw new InputError(ADULT_NEEDS_ACCOUNT, 'category')
    const already = this.store.byUrl(url.href)
    if (already?.status === 'live') return { product: already, existing: true }
    if (!unlimited && this.store.submissionsFrom(submitter, Date.now() - 3600_000) >= 10) throw new InputError('That is a lot of launches in an hour. Try again later.')
    let bare = false
    const info = await this.read(url.href).catch((e) => {
      const name = unlimited ? clip(input.fallback?.name ?? '', 60) : ''
      if (!name) throw e
      bare = true
      return this.bareInfo(url, { ...input.fallback, name })
    })
    const id = newId()
    // A homepage we could not (or may not) read is not photographed either.
    const pictures = await this.pictures(id, info, !bare && extra.shoot !== false, extra.screenshot ?? null)
    const product = this.store.create(
      {
        id,
        slug: this.store.freeSlug(info.name),
        url: info.url,
        domain: info.domain,
        name: info.name,
        tagline: info.tagline,
        description: info.description,
        ...pictures,
        videos: info.videos,
        socials: info.socials,
        tags: info.tags,
        themeColor: info.themeColor,
        llms: info.llms,
        profile: info.profile,
        record: this.recordFrom(info),
        extras: { stack: info.stack, pricing: info.pricing, openicon: info.openicon, ...(extra.source ? { source: extra.source } : {}) },
        makerName: clip(input.makerName ?? '', 60),
        makerProfile: null,
        submitterUser: user?.id ?? null,
        status: user ? 'draft' : 'live',
        category,
      },
      submitter,
    )
    if (input.makerProfile?.trim()) await this.setMaker(product, input.makerProfile, input.makerName).catch(() => {})
    return { product: this.store.product(id)!, existing: false }
  }

  /**
   * One listing from bulk submit (src/bulk.ts, @profullstack/bulk-submit), which has already validated,
   * scanned and described the site. It is read like any launch (logo, card image, llms.txt, OpenSite,
   * OpenProfile), reusing bulk submit's screenshot, then the model's words and category win. Live at once
   * and unowned, like an anonymous launch: whoever pasted a list does not own the sites on it; owners claim.
   */
  async bulkLaunch(r: {
    url: string
    short: string
    long: string
    category: string | null
    tags: string[]
    screenshot: Uint8Array | null
    submitter: string
    /** A guided launch: the name its submitter read (and may have fixed) in the Review step. */
    name?: string
    /** A guided launch by a signed-in member: theirs to edit until it is claimed, and it pays what a launch pays. */
    user?: User | null
    source?: 'bulk' | 'guided'
  }): Promise<{ product: Product; existing: boolean }> {
    const source = r.source ?? 'bulk'
    const got = await this.submit({ url: r.url }, r.submitter, r.user ?? null, true, { screenshot: r.screenshot, source, shoot: false })
    if (got.existing) return got
    const p = got.product
    // The tagline is one line of 90 (the edit form's limit); the model's sentence is the same everywhere, the page's own is not.
    const product = this.store.update(p.id, {
      ...(r.name?.trim() ? { name: clip(r.name, 60) } : {}),
      tagline: tagline(r.short) || p.tagline,
      description: clip(r.long, 1200) || p.description,
      tags: cleanTags([...p.tags, ...r.tags]),
      extras: { ...p.extras, category: r.category, source },
    })!
    // A member's launch starts as a draft (submit); the Review step was the check, so it goes live here.
    return { product: product.status === 'draft' ? this.publish(product) : product, existing: false }
  }

  /** A listing from what staff typed alone, for a homepage that will not be read: no pictures, no record. */
  private bareInfo(url: URL, given: { name: string; tagline?: string; description?: string; tags?: string[] | string }): SiteInfo {
    return {
      url: url.href,
      domain: url.hostname,
      name: given.name,
      tagline: clip(given.tagline ?? '', 90),
      description: clip(given.description ?? '', 1200),
      logo: null,
      ogImage: null,
      images: [],
      videos: [],
      socials: {},
      tags: cleanTags(list(given.tags)),
      themeColor: null,
      llms: null,
      manifest: false,
      profile: null,
      canonical: url.href,
      kind: 'product',
      language: null,
      feeds: [],
      cards: {},
      jsonld: [],
      declared: false,
      stack: null,
      pricing: null,
      openicon: null,
      sources: [],
    }
  }

  /**
   * Move a listing into or out of Adult (18+). Its submitter or owner may put it in;
   * only staff take one out, so a listing never leaves the gate by its owner's say-so.
   */
  setCategory(p: Product, category: unknown, staff: boolean): Product {
    const want = String(category ?? '').trim().toLowerCase() || null
    if (want && want !== ADULT) throw new InputError(`category is "${ADULT}" or null: every other category is read from the listing itself`, 'category')
    if (want === p.category) return p
    if (!want && !staff) throw new InputError('Only built.indie staff can move a listing out of the Adult (18+) category.', 'category')
    return this.store.update(p.id, { category: want })!
  }

  /** The Featured row is on the public homepage, so an adult listing cannot take a slot (or be charged for one). */
  private notAdult(p: Product): void {
    if (p.category === ADULT) throw new InputError('Adult (18+) listings cannot be featured: the Featured row is on the public homepage.')
  }

  /** The TXT value this person puts in DNS to claim this product. Stable, so a record added yesterday still counts. */
  claimToken(p: Product, user: User): string {
    return createHmac('sha256', this.config.claimSecret ?? 'built.indie').update(`claim:${user.id}:${p.domain}`).digest('base64url').slice(0, 24)
  }

  /**
   * Two proofs, either one claims it: the TXT record at _built-indie.<domain> (or on the
   * domain itself, and its apex for www), or, failing DNS, our badge on the homepage
   * carrying this person's badge id (`/images.svg?id=<id>`, the easy way). Kept for
   * badges already placed: `/badge/<slug>.svg?claim=<token>`, or the bare
   * `built-indie-verify=<token>` anywhere in the HTML, e.g. a meta tag. A badge that
   * claims also earns the followed link and the ✓, as `verify` would.
   */
  async claim(p: Product, user: User): Promise<{ ok: boolean; looked: string[]; method?: 'dns' | 'badge' }> {
    if (p.status === 'hidden') throw new InputError('This product was taken down.')
    if (p.ownerId === user.id) return { ok: true, looked: [] }
    const token = this.claimToken(p, user)
    const want = `${CLAIM_PREFIX}${token}`
    const bare = p.domain.replace(/^www\./, '')
    const names = [...new Set([`${CLAIM_LABEL}.${bare}`, bare, p.domain])]
    const looked = [...names, p.url]
    const lookup = this.config.resolveTxt ?? publicTxt
    for (const name of names) {
      const records = await lookup(name).catch(() => [] as string[][])
      if (records.some((chunks) => chunks.join('').trim() === want)) {
        this.claimed(p, user, false)
        return { ok: true, looked, method: 'dns' }
      }
    }
    const html = await this.homepage(p)
    const own = this.badgeIds(html).some((id) => {
      const b = this.store.badge(id)
      return b?.productId === p.id && b.userId === user.id
    })
    if (own) {
      this.claimed(p, user, true)
      return { ok: true, looked, method: 'badge' }
    }
    if (this.hasClaimBadge(html, token)) {
      this.claimed(p, user, this.linksBack(html))
      return { ok: true, looked, method: 'badge' }
    }
    return { ok: false, looked }
  }

  /** The claim took: ownership, karma for it, and for the badge when it was the proof. */
  private claimed(p: Product, user: User, verified: boolean): void {
    const wasVerified = Boolean(p.verifiedAt)
    this.store.claim(p.id, user.id)
    if (verified) this.store.setVerified(p.id, Date.now())
    const now = this.store.product(p.id)!
    if (now.status === 'live') this.karma.claimed(now, user.id)
    if (verified && now.status === 'live') this.karma.badgeVerified(now)
    this.hook(user.id, 'product.claimed', now, { method: verified ? 'badge' : 'dns' })
    if (verified && !wasVerified) this.hook(user.id, 'product.verified', now)
  }

  /** The product's homepage HTML, read the safe way (no private addresses, robots honoured); '' if it will not load. */
  private async homepage(p: Product): Promise<string> {
    const r = await safeFetch(p.url, { ...this.config.fetch, accept: 'text/html' }).catch(() => null)
    return r && r.status < 300 ? new TextDecoder().decode(r.body) : ''
  }

  private ourHosts(): string {
    return `(?:${new URL(this.config.origin).hostname.replace(/\./g, '\\.')}|built\\.indie)`
  }

  /** A followed-link-worthy link back to us. */
  private linksBack(html: string): boolean {
    return new RegExp(`href=["']?https?://${this.ourHosts()}(/|["'])`, 'i').test(html)
  }

  /** Every link or image URL in the page that points at our host. */
  private ourUrls(html: string): string[] {
    if (!html) return []
    return [...html.matchAll(new RegExp(`(?:href|src)\\s*=\\s*["']?((?:https?:)?//${this.ourHosts()}/[^"'\\s>]*)`, 'gi'))].map((m) => m[1]!)
  }

  /** The ids of every `/images.svg?id=<id>` badge on our host in the page. */
  badgeIds(html: string): string[] {
    const ids = this.ourUrls(html).map((u) => u.match(/\/images\.svg\?(?:[^#]*?(?:&|&amp;))?id=([A-Za-z0-9_-]+)/)?.[1])
    return [...new Set(ids.filter((id): id is string => Boolean(id)))]
  }

  /** A link or image on our host whose URL carries claim=<token>, or the bare verify string anywhere. */
  private hasClaimBadge(html: string, token: string): boolean {
    if (!html) return false
    const exact = (prefix: string) => new RegExp(`${prefix}${token}(?![A-Za-z0-9_-])`)
    if (exact(CLAIM_PREFIX).test(html)) return true
    return this.ourUrls(html).some((u) => exact('[?&](?:amp;)?claim=').test(u))
  }

  private async read(url: string): Promise<SiteInfo> {
    try {
      return await autofetch(url, this.config.fetch)
    } catch (e) {
      throw new InputError(e instanceof FetchError ? e.message : `Could not read that site: ${e instanceof Error ? e.message : e}`, 'url')
    }
  }

  /** Logo, card image, up to four screenshots from the page, and our own screenshot of the homepage. */
  private async pictures(id: string, info: SiteInfo, shoot = true, taken: Uint8Array | null = null) {
    const o = this.config.fetch ?? {}
    const [logo, og, shot, ...found] = await Promise.all([
      this.media.save(id, 'logo', info.logo, o),
      this.media.save(id, 'card', info.ogImage, o),
      taken
        ? this.media.write(id, 'home.png', taken, dimensions(taken, 'png') ?? { width: 1280, height: 800 })
        : this.config.screenshots === false || !shoot
          ? null
          : screenshot(info.url).then((png) => (png ? this.media.write(id, 'home.png', png, { width: 1280, height: 800 }) : null)),
      ...info.images.slice(0, 6).map((src, i) => this.media.save(id, `shot-${i + 1}`, src, { ...o, minSide: 200 })),
    ])
    return {
      logo: logo?.file ?? null,
      ogImage: og?.file ?? null,
      screenshot: shot?.file ?? null,
      images: found.filter((f): f is NonNullable<typeof f> => Boolean(f)).slice(0, 4).map((f) => f.file),
    }
  }

  publish(p: Product): Product {
    if (p.status === 'hidden') throw new InputError('This product was taken down.')
    if (!p.name.trim()) throw new InputError('Give it a name', 'name')
    const live = this.store.update(p.id, { status: 'live' })!
    this.karma.launched(live)
    // A claim made while it was a draft pays once it is live.
    if (live.ownerId) this.karma.claimed(live, live.ownerId)
    if (p.status !== 'live') {
      this.hook(ownerOf(live), 'product.launched', live)
      if (p.submitterUser) this.onLaunched?.(p.submitterUser, live)
    }
    // An invited member's first live listing earns whoever invited them a free Featured week.
    const inviter = p.submitterUser ? this.store.earnInvite(p.submitterUser, p.id) : null
    if (inviter) {
      this.karma.inviteConverted(inviter, p.id)
      this.onInviteEarned?.(inviter, live)
      this.hook(inviter, 'invite.earned', live, { credits: this.store.inviteStats(inviter).credits })
    }
    return live
  }

  // What members do on a listing. Anyone may vote; comments and reviews need an account.

  /** One vote per visitor (their address); a signed-in voter is noted and earns karma. True when it counted. */
  vote(p: Product, voter: string, user: User | null = null): boolean {
    if (p.status !== 'live') throw new InputError('Only a live listing takes votes.')
    if (!this.store.vote(p.id, voter, Date.now(), user?.id ?? null)) return false
    this.karma.voted(p, user?.id ?? null)
    if (!user || user.id !== ownerOf(p)) this.hook(ownerOf(p), 'product.upvoted', p, { by_member: Boolean(user) })
    return true
  }

  comment(p: Product, user: User, text: string, parentId?: string | null): Comment {
    if (p.status !== 'live') throw new InputError('Only a live listing takes comments.')
    const body = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000)
    if (body.length < 2) throw new InputError('Write something first.', 'body')
    let parent: Comment | null = null
    if (parentId) {
      parent = this.store.comment(parentId)
      if (!parent || parent.productId !== p.id || parent.deletedAt) throw new InputError('That comment is gone.', 'parent')
      // One level of replies: answering a reply answers its thread.
      if (parent.parentId) parent = this.store.comment(parent.parentId)
    }
    const c = this.store.addComment({ productId: p.id, userId: user.id, parentId: parent?.id ?? null, body })
    this.karma.commented(p, user.id, c)
    if (user.id !== ownerOf(p)) this.hook(ownerOf(p), 'comment.created', p, { comment: { id: c.id, parent_id: c.parentId, author: this.store.publicName(user.id), body: c.body, url: `${this.link(p)}#c-${c.id}` } })
    return c
  }

  /** Delete a comment: its author, or the admin. Takes back the karma it earned. */
  deleteComment(id: string, user: User | null, admin = false): Comment {
    const c = this.store.comment(id)
    if (!c || c.deletedAt) throw new InputError('No such comment.')
    if (!admin && c.userId !== user?.id) throw new InputError('Only its author can delete a comment.')
    this.store.deleteComment(id)
    this.karma.uncommented(id)
    return c
  }

  review(p: Product, user: User, rating: unknown, text: unknown): Review {
    if (p.status !== 'live') throw new InputError('Only a live listing takes reviews.')
    const stars = Number(rating)
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new InputError('Pick 1 to 5 stars.', 'rating')
    const body = String(text ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 2000)
    const r = this.store.putReview({ productId: p.id, userId: user.id, rating: stars, body })
    this.karma.reviewed(p, user.id, r)
    if (user.id !== ownerOf(p)) this.hook(ownerOf(p), 'review.created', p, { review: { rating: r.rating, author: this.store.publicName(user.id), body: r.body } })
    return r
  }

  deleteReview(p: Product, userId: string): boolean {
    const gone = this.store.deleteReview(p.id, userId)
    if (gone) this.karma.unreviewed(p, userId)
    return gone
  }

  /** A share button clicked. Pays a signed-in member (once per listing, network and day). */
  share(p: Product, user: User | null, network: string): { counted: boolean } {
    if (p.status !== 'live') throw new InputError('Only a live listing can be shared.')
    if (!(SHARE_NETWORKS as readonly string[]).includes(network)) throw new InputError(`network is one of ${SHARE_NETWORKS.join(', ')}`, 'network')
    return { counted: this.karma.shared(p, user?.id ?? null, network) }
  }

  /** Called once when a signed-in member's listing first goes live: the server mails them a confirmation. */
  onLaunched?: (submitterId: string, product: Product) => void

  /** Called when a listing earns its submitter's inviter a credit: the server mails them and refreshes the board. */
  onInviteEarned?: (inviterId: string, product: Product) => void

  /** Spend one invite credit on a live listing: featured for the usual number of days, free. */
  redeemCredit(p: Product, user: User): Product {
    if (p.status !== 'live') throw new InputError('Only a live listing can be featured.')
    this.notAdult(p)
    if (!this.store.redeemCredit(user.id, p.id, this.config.featureDays)) throw new InputError('No invite credits left. Invite a maker who launches to earn one.')
    this.featured(p.id, this.config.featureDays, 'invite_credit')
    return this.store.product(p.id)!
  }

  async refetch(p: Product): Promise<Product> {
    const info = await this.read(p.url)
    await this.media.remove(p.id)
    const pictures = await this.pictures(p.id, info)
    return this.store.update(p.id, { ...pictures, videos: info.videos, socials: info.socials, llms: info.llms, profile: info.profile, record: this.recordFrom(info), extras: { stack: info.stack, pricing: info.pricing, openicon: info.openicon }, themeColor: info.themeColor, ...(info.tags.length && !p.tags.length ? { tags: info.tags } : {}) })!
  }

  async edit(p: Product, e: Edit): Promise<Product> {
    const patch: Parameters<Store['update']>[1] = {}
    if (e.name !== undefined) {
      if (!e.name.trim()) throw new InputError('Give it a name', 'name')
      patch.name = clip(e.name, 60)
    }
    if (e.tagline !== undefined) patch.tagline = clip(e.tagline, 90)
    if (e.description !== undefined) patch.description = clip(e.description, 1200)
    if (e.tags !== undefined) patch.tags = cleanTags(list(e.tags))
    if (e.makerName !== undefined) patch.makerName = clip(e.makerName, 60)
    if (e.videos !== undefined) {
      const videos: Video[] = []
      for (const v of list(e.videos)) {
        const video = videoFrom(v.startsWith('http') ? v : `https://${v}`)
        if (!video) throw new InputError(`Not a YouTube, Vimeo, Loom or .mp4 link: ${v}`, 'videos')
        if (!videos.some((x) => x.url === video.url)) videos.push(video)
      }
      patch.videos = videos.slice(0, 4)
    }
    if (e.socials !== undefined) {
      const socials: Record<string, string> = {}
      for (const [k, v] of Object.entries(e.socials)) if (SOCIAL_KINDS.includes(k) && /^https:\/\/\S+$/.test(String(v ?? '').trim())) socials[k] = String(v).trim().slice(0, 300)
      patch.socials = socials
    }
    if (e.remove !== undefined) {
      const drop = new Set(list(e.remove))
      if (p.logo && drop.has(p.logo)) patch.logo = null
      if (p.ogImage && drop.has(p.ogImage)) patch.ogImage = null
      if (p.screenshot && drop.has(p.screenshot)) patch.screenshot = null
      patch.images = p.images.filter((f) => !drop.has(f))
    }
    let updated = this.store.update(p.id, patch)!
    if (e.makerProfile !== undefined) updated = e.makerProfile.trim() ? await this.setMaker(updated, e.makerProfile, e.makerName) : this.store.update(p.id, { makerProfile: null, makerId: null, makerVerified: false })!
    return updated
  }

  /**
   * The maker is an OpenProfile.md. We read it; it is verified when it names
   * the product (Web or an account on the product's domain) or lives there.
   */
  async setMaker(p: Product, profileUrl: string, name?: string): Promise<Product> {
    let url: URL
    try {
      url = normalizeUrl(profileUrl)
    } catch (e) {
      throw new InputError(`Maker profile: ${(e as Error).message}`, 'makerProfile')
    }
    const r = await safeFetch(url, { ...this.config.fetch, accept: 'text/markdown,text/plain;q=0.9', maxBytes: 256 * 1024, timeoutMs: 8000 }).catch((e) => {
      throw new InputError(`Could not read the maker profile: ${(e as Error).message}`, 'makerProfile')
    })
    const profile = r.status < 300 ? readProfile(new TextDecoder().decode(r.body), r.url.href) : null
    if (!profile) throw new InputError('That is not an OpenProfile.md (logicsrc.com/openprofile): a Markdown file starting with "# Your Name".', 'makerProfile')
    const host = (u: string | null) => {
      try {
        return u ? new URL(u).hostname.replace(/^www\./, '') : ''
      } catch {
        return ''
      }
    }
    const verified = host(r.url.href) === p.domain || host(profile.web) === p.domain || profile.accounts.some((a) => host(a) === p.domain)
    const maker = this.store.upsertMaker({ name: profile.name, profileUrl: r.url.href, headline: profile.headline, avatar: profile.avatar, web: profile.web, accounts: profile.accounts })
    return this.store.update(p.id, { makerProfile: r.url.href, makerId: maker.id, makerVerified: verified, makerName: clip(name?.trim() || profile.name, 60) })!
  }

  /** Has the maker linked back to us from their homepage, or put this listing's badge (any account's id) on it? */
  async verify(p: Product): Promise<boolean> {
    const html = await this.homepage(p)
    const ok = this.linksBack(html) || this.badgeIds(html).some((id) => this.store.badge(id)?.productId === p.id)
    const was = Boolean(this.store.product(p.id)?.verifiedAt)
    this.store.setVerified(p.id, ok ? Date.now() : null)
    if (ok && !was && p.status === 'live') this.hook(ownerOf(p), 'product.verified', p)
    if (ok && p.status === 'live') this.karma.badgeVerified(p)
    return ok
  }

  /** The product as an OpenSite 0.1 record: what we read, kept so anyone can reuse it. */
  recordFrom(info: SiteInfo): Record<string, unknown> {
    return {
      opensite: '0.1',
      url: info.url,
      canonical: info.canonical,
      site: { name: info.name, web: new URL(info.url).origin },
      kind: info.kind,
      title: info.name,
      description: info.description,
      ...(info.ogImage ? { image: { url: info.ogImage } } : {}),
      language: info.language,
      ...(info.profile ? { author: { name: info.profile.name, profile: info.profile.url } } : {}),
      tags: info.tags,
      feeds: info.feeds,
      published_at: null,
      modified_at: null,
      fetched_at: new Date().toISOString(),
      status: 'live',
      source: info.declared ? 'declared' : 'read',
      cards: info.cards,
      jsonld: info.jsonld,
    }
  }

  /** The product as an OpenProfile.md, Kind organization. */
  openProfile(p: Product): string {
    const logo = p.logo ? `${this.config.origin}/m/${p.id}/${p.logo}` : null
    const accounts = [...Object.values(p.socials), p.llms?.url, this.link(p)].filter(Boolean) as string[]
    return renderOpenProfile(
      makeOpenProfile({
        name: p.name,
        identity: { Kind: 'organization', Web: p.url, Avatar: logo, Handle: p.slug },
        headline: p.tagline || null,
        prose: p.description || null,
        sections: [
          listSection('Accounts', accounts),
          listSection('Topics', p.tags),
          p.makerProfile ? keyedSection('Operator', { Name: p.makerName || null, Profile: p.makerProfile }) : p.makerName ? keyedSection('Operator', { Name: p.makerName }) : null,
          keyedSection('Launch', { Launched: p.launchedAt ? dayOf(p.launchedAt) : null, Votes: p.votes, On: this.link(p) }),
        ],
      }),
    )
  }

  /** A maker as an OpenProfile.md: their own profile's essentials plus what they launched here. */
  makerProfile(makerId: string): string | null {
    const m = this.store.maker(makerId)
    if (!m) return null
    const products = this.store.byMaker(makerId)
    return renderOpenProfile(
      makeOpenProfile({
        name: m.name,
        identity: { Kind: 'person', Web: m.web, Avatar: m.avatar, Profile: m.profileUrl },
        headline: m.headline || null,
        sections: [listSection('Accounts', [m.profileUrl, ...m.accounts]), listSection('Projects', products.map((p) => `[${p.name}](${this.link(p)}): ${p.tagline}`))],
      }),
    )
  }

  /**
   * Start a CoinPay hosted checkout session to feature a product; returns where to send
   * the buyer. The buyer picks any coin or PayPal on CoinPay's page, so there is no
   * currency picker here.
   */
  async feature(p: Product, buyer: Buyer): Promise<{ checkoutUrl: string; ref: string; sessionId: string; methods: string[] }> {
    const cp = this.config.coinpay
    if (!cp) throw new InputError('Featuring is not set up on this server yet.')
    if (p.status !== 'live') throw new InputError('Publish it first.')
    this.notAdult(p)
    const email = validEmail(buyer.email)
    if (!email) throw new InputError('Enter your email: CoinPay sends the receipt there', 'email')
    const accountId = String(buyer.accountId ?? '').trim() || email
    const ref = `fp_${randomBytes(9).toString('base64url')}`
    const link = this.link(p)
    const client = new CoinPay({ token: cp.apiKey, base: cp.baseUrl, fetch: cp.fetch ?? fetch })
    let session
    try {
      session = await client.createCheckoutSession({
        amount: this.config.featureUsd,
        currency: 'USD',
        description: `built.indie: feature ${p.name} for ${this.config.featureDays} days`,
        customerEmail: email,
        accountId,
        property: new URL(this.config.origin || 'https://built.indie.pit.world').hostname,
        metadata: { product_id: p.id, product: 'feature', days: this.config.featureDays, payment_ref: ref },
        successUrl: `${link}?featured=1`,
        cancelUrl: link,
        expiresInMinutes: 60,
      })
    } catch (e) {
      throw new Error(`CoinPay said ${e instanceof CoinPayError ? e.status : 'error'}: ${(e as Error).message.slice(0, 200)}`)
    }
    if (!session?.id || !session.url) throw new Error('CoinPay returned no checkout session')
    // Written before the buyer leaves: a webhook can beat the redirect.
    this.store.addPayment({ ref, productId: p.id, amountUsd: this.config.featureUsd, chain: 'checkout', days: this.config.featureDays, checkoutSessionId: session.id, email, accountId })
    return { checkoutUrl: session.url, ref, sessionId: session.id, methods: session.methods ?? [] }
  }

  /**
   * CoinPay's webhook: `X-CoinPay-Signature: t=<unix>,v1=<hmac of "t.body">` over the raw
   * bytes; the body is nested, `{ id: evt_..., type, data: { payment_id, status,
   * checkout_session_id, metadata } }`. Paid = payment.confirmed (a PayPal capture has
   * status 'completed') or payment.forwarded; one session can send both, so settling is
   * once per local payment.
   */
  webhook(raw: string, header: string | undefined, nowSeconds = Date.now() / 1000): { ok: boolean; status?: number; settled?: boolean } {
    const cp = this.config.coinpay
    if (!cp?.webhookSecret || !header) return { ok: false, status: 401 }
    if (!verifyWebhook(raw, header, cp.webhookSecret, nowSeconds * 1000)) return { ok: false, status: 401 }
    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      return { ok: false, status: 400 }
    }
    const ev = readWebhook(payload)
    const row =
      (ev.checkoutSessionId && this.store.paymentBySession(ev.checkoutSessionId)) ||
      (typeof ev.metadata.payment_ref === 'string' && this.store.payment(ev.metadata.payment_ref)) ||
      (ev.paymentId && this.store.payment(ev.paymentId)) ||
      null
    if (!row) return { ok: true }
    if (ev.paymentId) this.store.notePaymentId(row.ref, ev.paymentId, ev.method || null)
    if (ev.paid) {
      const settled = this.store.settle(row.ref)
      if (settled) this.featured(row.productId, row.days, 'payment')
      return { ok: true, settled }
    }
    const status = ev.status || ev.type.replace(/^payment\./, '')
    if (status) this.store.setPaymentStatus(row.ref, status)
    return { ok: true, settled: false }
  }
}

export { makerIdFor }
