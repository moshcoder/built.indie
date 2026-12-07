/**
 * `builtindie mcp`: built.indie for an agent, on stdio.
 *
 *   claude mcp add builtindie -- bunx @profullstack/builtindie mcp
 *
 * Reading, launching and voting need nothing. Claiming, editing, commenting, reviewing and karma need
 * BUILTINDIE_KEY: an account API key from built.indie.pit.world/me.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { shareLinks } from '@profullstack/bulk-submit/share'
import { BuiltIndieClient, type SearchFilters } from './client.js'
import { VERSION } from './version.js'

const text = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] })
const failure = (error: unknown) => ({ isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] })
const slug = z.string().min(1).max(60).describe('A product slug, e.g. linear (built.indie/p/linear)')
const wrap = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => {
  try {
    return text(await fn(a))
  } catch (e) {
    return failure(e)
  }
}

export function createMcpServer(client = new BuiltIndieClient()): McpServer {
  const server: any = new McpServer({ name: 'built.indie', version: VERSION })
  server.tool(
    'launch_product',
    'Launch a product on built.indie from its URL. We read the homepage (meta tags, Open Graph, JSON-LD, llms.txt, opensite.json, openprofile.md), save the logo and screenshots and put it on today\'s board. Free. To edit it later, the domain owner claims it (claim_product).',
    {
      url: z.string().min(3).describe('The product homepage, e.g. yourproduct.com'),
      maker_name: z.string().max(60).optional(),
      maker_profile: z.string().optional().describe("The maker's OpenProfile.md URL (logicsrc.com/openprofile)"),
      tagline: z.string().max(90).optional().describe('Override the tagline we find'),
      publish: z.boolean().optional().describe('Go live now (default true); false leaves a draft to check'),
      category: z.enum(['adult']).optional().describe('Only for a legal adult site: lists it in Adult (18+), which signed-in members alone can see. Needs BUILTINDIE_KEY. Every other category is read from the listing.'),
    },
    wrap((a: { url: string; maker_name?: string; maker_profile?: string; tagline?: string; publish?: boolean; category?: string }) => client.launch(a.url, { makerName: a.maker_name, makerProfile: a.maker_profile, tagline: a.tagline, publish: a.publish, category: a.category })),
  )
  server.tool(
    'submit_domains',
    'Launch many sites at once (bulk launch, no human step). Each domain is validated (DNS, public address, HTTPS HTML, not parked, not already listed), scanned (ThreatCrush reputation, adult, noindex), read and described by AI with a category from built.indie\'s list, screenshotted and put live. Returns a batchId at once; follow it with batch_status. 50 domains a day without BUILTINDIE_KEY, 1,000 with one.',
    {
      domains: z.union([z.string().min(3), z.array(z.string().min(3)).min(1)]).describe('Domains or URLs: an array, or one string with one per line (commas and spaces work too)'),
      review: z.boolean().optional().describe('Hold each listing before it goes live so it can be read (batch_status) and edited or published with review_listing. A held listing publishes itself after 30 minutes.'),
    },
    wrap((a: { domains: string | string[]; review?: boolean }) => client.bulkSubmit(a.domains, { review: a.review })),
  )
  server.tool(
    'review_listing',
    'Publish a listing that was submitted with submit_domains review: true, with optional edits to its name, descriptions, category and tags. batch_status shows what was written first (items[].review) and says awaiting: "review" when it is ready.',
    {
      batchId: z.string().min(3).max(64).describe('From submit_domains (submitted with review: true)'),
      name: z.string().max(80).optional(),
      shortDescription: z.string().max(200).optional().describe('One line, plain text'),
      longDescription: z.string().max(2000).optional().describe('Plain text, no links'),
      category: z.string().optional().describe("One of built.indie's category labels (list_categories)"),
      tags: z.array(z.string()).optional(),
    },
    wrap(({ batchId, ...edits }: { batchId: string; name?: string; shortDescription?: string; longDescription?: string; category?: string; tags?: string[] }) => client.bulkReview(batchId, edits)),
  )
  server.tool(
    'verify_badge',
    "Check that a submitted site's homepage links back to built.indie (the badge). Works while a listing is held for review and after it is live. Verified earns the followed link and the ✓. Returns the badge HTML to add when it is not there.",
    { batchId: z.string().min(3).max(64).describe('From submit_domains') },
    wrap((a: { batchId: string }) => client.bulkBadge(a.batchId)),
  )
  server.tool(
    'share_links',
    'Share links for a built.indie listing: X, Bluesky, W3BS Social, Mastodon, LinkedIn, Reddit, Hacker News, Threads, Facebook, Telegram, WhatsApp and email, each one a URL that opens the network with "<name>, found on built.indie" and the listing link filled in.',
    { slug: z.string().min(1).describe('The listing slug, as in /p/<slug>'), mastodon: z.string().optional().describe('Your Mastodon server, e.g. mastodon.social') },
    wrap(async (a: { slug: string; mastodon?: string }) => {
      const p = await client.product(a.slug)
      const url = `${client.base}/p/${p.slug}`
      return { url, text: `${p.name}, found on built.indie`, links: shareLinks({ url, title: p.name, site: 'built.indie', mastodon: a.mastodon }) }
    }),
  )
  server.tool(
    'batch_status',
    'Where a bulk launch batch is: counts, and for each domain its state, the validate/scan/enrich/publish stages with the reason for each, and the listing URL once launched.',
    { batchId: z.string().min(3).max(64).describe('From submit_domains'), full: z.boolean().optional().describe('Every domain with all four stages (default: counts plus a one-line result per domain)') },
    wrap(async (a: { batchId: string; full?: boolean }) => {
      const s = await client.bulkStatus(a.batchId)
      if (a.full) return s
      const { items, ...head } = s
      return { ...head, items: items.map((i) => ({ origin: i.origin, state: i.state, stage: i.stage, url: i.url, category: i.category, reason: i.reason })) }
    }),
  )
  server.tool('preview_site', 'Read any site the way built.indie does (name, tagline, description, logo, screenshots, videos, socials, llms.txt, OpenProfile) without saving anything.', { url: z.string().min(3) }, wrap((a: { url: string }) => client.preview(a.url)))
  server.tool(
    'list_products',
    'Products launched on built.indie, best first: today, week, month, all, new (newest first) or featured.',
    { window: z.enum(['today', 'week', 'month', 'all', 'new', 'featured']).default('today'), limit: z.number().int().min(1).max(100).default(20), category: z.enum(['adult']).optional().describe('adult: the Adult (18+) category instead (needs BUILTINDIE_KEY); it is never in the other lists') },
    wrap((a: { window: string; limit: number; category?: string }) => client.list(a.window, a.limit, a.category)),
  )
  server.tool('get_product', 'Everything about one launch: description, pictures, videos, socials, maker, votes, award.', { slug }, wrap((a: { slug: string }) => client.product(a.slug)))
  server.tool('list_tags', 'Every tag on built.indie with how many launches carry it, most used first.', {}, wrap(() => client.tags()))
  server.tool(
    'tagged',
    'Launches with one exact tag (from list_tags), best first.',
    { tag: z.string().min(2).max(24), limit: z.number().int().min(1).max(100).default(20) },
    wrap((a: { tag: string; limit: number }) => client.tagged(a.tag, a.limit)),
  )
  server.tool(
    'search',
    'Search and filter launches. Words match name, tags, category, domain, tagline, maker, stack and description. Narrow with categories (see list_categories), tags, has (verified, claimed, featured, video, screenshots, llms, opensite, openprofile, openstack, opensaas, maker), stack, maker and launched. The answer carries facets: counts for each value, to narrow further.',
    {
      query: z.string().max(80).default(''),
      category: z.array(z.string()).max(10).optional().describe('Category keys, e.g. developer-tools, ai, crypto, security (any of them). adult searches the Adult (18+) category alone and needs BUILTINDIE_KEY; adult listings are in no other search'),
      tag: z.array(z.string()).max(10).optional().describe('Tags (any of them)'),
      has: z.array(z.string()).max(10).optional().describe('Every one must hold: verified, claimed, featured, video, screenshots, llms, opensite, openprofile, openstack, opensaas, maker'),
      stack: z.array(z.string()).max(10).optional().describe('Built with (from the product\'s OpenStack.md)'),
      maker: z.array(z.string()).max(10).optional(),
      launched: z.enum(['today', 'week', 'month', 'year']).optional(),
      sort: z.enum(['relevance', 'top', 'new', 'name']).optional(),
      page: z.number().int().min(1).max(500).optional(),
      limit: z.number().int().min(1).max(100).default(20),
    },
    wrap(({ query, ...filters }: { query: string } & SearchFilters) => client.search(query, filters)),
  )
  server.tool('list_categories', 'Every category and tag on built.indie, with how many launches each has.', {}, wrap(() => client.categories()))
  server.tool('upvote', 'Upvote a product (one vote per visitor).', { slug }, wrap((a: { slug: string }) => client.vote(a.slug)))
  server.tool(
    'edit_product',
    'Change a launch you claimed or submitted (needs BUILTINDIE_KEY). Any field left out stays as it is. refetch reads the homepage again; publish puts a draft live.',
    {
      slug,
      name: z.string().max(60).optional(),
      tagline: z.string().max(90).optional(),
      description: z.string().max(1200).optional(),
      tags: z.array(z.string()).max(6).optional(),
      videos: z.array(z.string()).max(4).optional().describe('YouTube, Vimeo, Loom or .mp4 links'),
      action: z.enum(['save', 'refetch', 'publish']).default('save'),
    },
    wrap(async (a: { slug: string; action: string; name?: string; tagline?: string; description?: string; tags?: string[]; videos?: string[] }) => {
      if (a.action !== 'save') return client.act(a.slug, a.action as 'publish' | 'refetch')
      return client.edit(a.slug, { name: a.name, tagline: a.tagline, description: a.description, tags: a.tags, videos: a.videos })
    }),
  )
  server.tool(
    'claim_product',
    'Claim a listing for its domain owner (needs BUILTINDIE_KEY). Two proofs, either works. Easiest: put the `badge` or square `squareBadge` HTML on the product homepage; both use the built.indie brand mark and an id unique to this listing and account, and earn the followed link and ✓. Or add the DNS TXT `record`. Also returns `markdown`: step-by-step instructions for whoever has site or DNS access. Call again once either is live; claimed comes back true with `method` badge or dns.',
    { slug },
    wrap((a: { slug: string }) => client.claim(a.slug)),
  )
  server.tool('my_products', 'Your launches and claims (needs BUILTINDIE_KEY).', {}, wrap(() => client.me()))
  server.tool('my_invites', 'Your invite link and credits (needs BUILTINDIE_KEY). Each new member who signs up through the link and launches a listing earns one credit: a free Featured week.', {}, wrap(() => client.invites()))
  server.tool('feature_with_credit', 'Spend one invite credit to feature a listing you own for a week (needs BUILTINDIE_KEY).', { slug }, wrap((a: { slug: string }) => client.credit(a.slug)))
  server.tool('redeem_code', 'Redeem a credit code (CR-XXXX-XXXX-XXXX-XXXX) for Featured days on your balance (needs BUILTINDIE_KEY).', { code: z.string().min(4).describe('The credit code') }, wrap((a: { code: string }) => client.redeem(a.code)))
  server.tool('create_invite', 'Make one of your 3 single-use invite codes (needs BUILTINDIE_KEY). Someone new who signs up through the link gives you both Featured days. The link is shown once.', { note: z.string().max(80).optional().describe('Who it is for, only you see it') }, wrap((a: { note?: string }) => client.inviteCode(a.note ?? '')))
  server.tool('feature_with_days', 'Spend Featured days from your balance (from codes and invites) on a listing you own (needs BUILTINDIE_KEY).', { slug, days: z.number().int().min(1).describe('How many days') }, wrap((a: { slug: string; days: number }) => client.featureDays(a.slug, a.days)))
  server.tool('feature_paid', 'Pay to feature a listing you own (needs BUILTINDIE_KEY): returns a CoinPay hosted checkout_url where the buyer picks any coin or PayPal. The receipt goes to email (default: your account email).', { slug, email: z.string().email().optional().describe('Where the receipt goes') }, wrap((a: { slug: string; email?: string }) => client.feature(a.slug, a.email)))
  server.tool('my_karma', 'Your karma on built.indie (needs BUILTINDIE_KEY): total, this week, recent history, how many karma to the next free Featured week, and the how-to-earn table.', {}, wrap(() => client.karma()))
  server.tool(
    'leaderboard',
    'The built.indie leaderboard: top karma (default) or top inviters, for a week, a month or all time.',
    { board: z.enum(['karma', 'invites']).default('karma'), period: z.enum(['week', 'month', 'all']).default('week'), limit: z.number().int().min(1).max(100).default(10) },
    wrap((a: { board: string; period: string; limit: number }) => client.leaderboard(a.board, a.period, a.limit)),
  )
  server.tool('list_comments', 'The comments on a launch, oldest first, with each author\'s karma; replies carry their parent id.', { slug }, wrap((a: { slug: string }) => client.comments(a.slug)))
  server.tool(
    'comment',
    'Comment on a launch (needs BUILTINDIE_KEY). 10+ characters earns 2 karma (10 paid a day; not on your own listing). parent replies to a comment.',
    { slug, body: z.string().min(2).max(2000), parent: z.string().optional().describe('A comment id to reply to') },
    wrap((a: { slug: string; body: string; parent?: string }) => client.comment(a.slug, a.body, a.parent)),
  )
  server.tool('list_reviews', 'The reviews of a launch with its average rating.', { slug }, wrap((a: { slug: string }) => client.reviews(a.slug)))
  server.tool(
    'review',
    'Review a launch (needs BUILTINDIE_KEY): 1-5 stars and text; one per member per launch, posting again updates it. 30+ characters earns 5 karma, once; not on your own listing.',
    { slug, rating: z.number().int().min(1).max(5), body: z.string().max(2000).default('') },
    wrap((a: { slug: string; rating: number; body: string }) => client.review(a.slug, a.rating, a.body)),
  )
  server.tool('list_webhooks', 'Your webhook endpoints and the event types built.indie sends (needs BUILTINDIE_KEY).', {}, wrap(() => client.webhooks()))
  server.tool(
    'create_webhook',
    'Have built.indie POST events about your listings (product.launched, product.claimed, product.verified, product.featured, product.upvoted, comment.created, review.created, invite.earned) to a URL, as signed CloudEvents (Standard Webhooks). Returns the signing secret. events: patterns like "product.*"; omit for all.',
    { url: z.string().url(), events: z.array(z.string()).optional(), description: z.string().max(200).optional() },
    wrap((a: { url: string; events?: string[]; description?: string }) => client.addWebhook(a.url, a.events, a.description ?? '')),
  )
  server.tool('test_webhook', 'Send a webhook.test event to one of your endpoints now.', { id: z.string() }, wrap((a: { id: string }) => client.testWebhook(a.id)))
  server.tool('rotate_webhook_secret', 'Replace an endpoint signing secret; the old one stops working.', { id: z.string() }, wrap((a: { id: string }) => client.rotateWebhook(a.id)))
  server.tool('delete_webhook', 'Remove a webhook endpoint.', { id: z.string() }, wrap((a: { id: string }) => client.removeWebhook(a.id)))
  server.tool('webhook_deliveries', 'Recent webhook deliveries, optionally for one endpoint.', { id: z.string().optional() }, wrap((a: { id?: string }) => client.webhookLog(a.id)))
  return server
}

export async function runMcp(client = new BuiltIndieClient()): Promise<void> {
  await createMcpServer(client).connect(new StdioServerTransport())
}
