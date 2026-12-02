/**
 * builtindie: built.indie from the terminal.
 *
 *   builtindie                         the TUI: today's board, vote, launch
 *   builtindie launch <url>            launch it: free, live at once
 *   builtindie launch --bulk < domains.txt   many at once: each checked, described and launched on its own
 *   builtindie top [today|week|month|all|new]
 *   builtindie show <slug>
 *   builtindie vote <slug>
 *   builtindie preview <url>           what we would read from a site, nothing saved
 *   builtindie tags [tag]              every tag, or the launches with one
 *   builtindie search [words] [--category k] [--tag t] [--has h] [--sort top|new|name]
 *   builtindie categories              every category and tag, with counts
 *   builtindie claim <slug>            prove you own the domain (the badge or DNS TXT), BUILTINDIE_KEY
 *   builtindie me                      your launches, BUILTINDIE_KEY
 *   builtindie invite                  your invite link and free Featured credits, BUILTINDIE_KEY
 *   builtindie credit <slug>           spend a credit: feature a listing you own, BUILTINDIE_KEY
 *   builtindie redeem <code>           a credit code: Featured days to your balance, BUILTINDIE_KEY
 *   builtindie invite-code [note]      one of your 3 single-use invite codes, BUILTINDIE_KEY
 *   builtindie feature-days <slug> <n> spend Featured days on a listing you own, BUILTINDIE_KEY
 *   builtindie feature <slug>          pay to feature it: a CoinPay checkout link (any coin or PayPal), BUILTINDIE_KEY
 *   builtindie karma                   your karma, history, next free Featured week, BUILTINDIE_KEY
 *   builtindie leaderboard [karma|invites] [--period week|month|all]
 *   builtindie comment <slug> "text"   comment on a launch (--reply <id>), BUILTINDIE_KEY
 *   builtindie comments <slug>         read the comments
 *   builtindie review <slug> <1-5> "text"   review a launch, BUILTINDIE_KEY
 *   builtindie reviews <slug>          read the reviews
 *   builtindie edit <slug> --tagline … (BUILTINDIE_KEY)
 *   builtindie refetch <slug>          (BUILTINDIE_KEY)
 *   builtindie mcp                     MCP server on stdio
 *   builtindie serve [--port N]        run your own built.indie
 */
import { BuiltIndieClient, type ApiProduct, type BulkItem, type BulkStatus } from './client.js'
import { VERSION } from './version.js'

export const HELP = `builtindie ${VERSION}: launch your indie product with one URL (https://built.indie.pit.world)

  builtindie                          interactive (TUI)
  builtindie launch <url>             launch it, free; we fetch logo, screenshots, videos, llms.txt
        [--maker "Name"] [--profile <openprofile.md url>] [--tagline "…"] [--draft]
        [--category adult]            an adult site: listed in Adult (18+), members only (needs a key)
  builtindie launch --bulk < domains.txt   paste many: each domain is validated, scanned, described and
        [--file list.txt] [--detach]  launched on its own; follows each one to its listing (50/day, 1,000 with a key)
  builtindie bulk-status <batchId>    where a bulk batch is, domain by domain
  builtindie top [today|week|month|all|new|featured] [--category adult]
  builtindie show <slug>
  builtindie vote <slug>
  builtindie preview <url>            what we read from a site; nothing is saved
  builtindie tags [tag]               every tag with its count, or the launches tagged <tag>
  builtindie search [words]           search; narrow with --category developer-tools --tag ai
        [--has verified,video] [--stack Bun] [--maker "Name"] [--launched today|week|month|year]
        [--sort relevance|top|new|name] [--page N] [--facets]
  builtindie categories               every category and tag, with how many launches each
  builtindie claim <slug> [--md]      your badge for the homepage (or the DNS TXT record) that proves
                                      it is yours, then checks both; --md prints the steps as Markdown
                                      to paste to an AI with DNS or site access
  builtindie me                       your launches
  builtindie invite                   your invite link; each maker it brings in who launches = a free Featured week
  builtindie credit <slug>            spend a credit to feature a listing you own
  builtindie redeem <code>            redeem a credit code: Featured days to your balance
  builtindie invite-code [note]       make one of your 3 single-use invite codes (both get Featured days)
  builtindie feature-days <slug> <n>  spend n Featured days on a listing you own
  builtindie feature <slug> [--email you@x]  pay to feature it: prints a CoinPay checkout link (any coin or PayPal)
  builtindie karma                    your karma, history and how far to the next free Featured week
  builtindie leaderboard [karma|invites] [--period week|month|all]
  builtindie comment <slug> "text"    comment on a launch (+2 karma); --reply <comment id> to answer one
  builtindie comments <slug>          read a launch's comments
  builtindie uncomment <id>           delete your comment (its karma goes back)
  builtindie review <slug> <1-5> "text"   stars and words (+5 karma for 30+ characters)
  builtindie reviews <slug>           read a launch's reviews
  builtindie edit <slug> [--name --tagline --description --tags a,b --video URL]
  builtindie refetch <slug>           read the homepage again
  builtindie publish <slug>           put a draft live
  builtindie verify <slug>            check the badge is on your homepage
  builtindie webhooks                 your webhook endpoints and the events built.indie sends
  builtindie webhook add <url> [events...]   POST events about your listings to a URL (prints the signing secret)
  builtindie webhook test|rotate|rm <id>     send a test, replace the secret, or remove it
  builtindie webhook log [id]         recent deliveries
  builtindie mcp                      MCP server: claude mcp add builtindie -- bunx @profullstack/builtindie mcp
  builtindie serve [--port N]         run your own instance

  --json                              machine-readable output
  BUILTINDIE_KEY=bi_…                 your API key from built.indie.pit.world/me (claim, edit, me)
  BUILTINDIE_URL=https://…            another instance (default https://built.indie.pit.world)
`

type Out = { log(text: string): void; error(text: string): void }

/** --name value pairs and bare words, in order. */
export function parseArgs(argv: string[]): { words: string[]; flags: Record<string, string | true> } {
  const words: string[] = []
  const flags: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s) as [string, string | undefined]
      if (v !== undefined) flags[k] = v
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') && !['json', 'draft', 'md', 'facets', 'bulk', 'detach'].includes(k)) flags[k] = argv[++i]!
      else flags[k] = true
    } else words.push(a)
  }
  return { words, flags }
}

export const line = (p: ApiProduct, rank?: number) => `${rank ? `${String(rank).padStart(2)}. ` : ''}▲${String(p.votes).padStart(4)}  ${p.name}${p.verified ? ' ✓' : ''}: ${p.tagline || p.domain}  ${p.page}`

export function describe(p: ApiProduct): string {
  return [
    `${p.name}${p.verified ? ' ✓' : ''}  ▲ ${p.votes}${p.award ? `  🏆 #${p.award.rank} of ${p.award.day}` : ''}`,
    p.tagline,
    '',
    p.description,
    '',
    `site       ${p.url}`,
    `page       ${p.page}`,
    p.tags.length ? `tags       ${p.tags.join(', ')}` : '',
    p.logo ? `logo       ${p.logo}` : '',
    [p.screenshot, ...p.images].filter(Boolean).length ? `pictures   ${[p.screenshot, p.card_image, ...p.images].filter(Boolean).join('\n           ')}` : '',
    p.videos.length ? `videos     ${p.videos.map((v) => v.url).join('\n           ')}` : '',
    Object.keys(p.socials).length ? `socials    ${Object.entries(p.socials).map(([k, v]) => `${k}: ${v}`).join('\n           ')}` : '',
    p.llms ? `llms.txt   ${p.llms.url}` : '',
    p.profile ? `profile    ${p.profile.url} (${p.profile.kind ?? 'openprofile'})` : '',
    p.maker ? `maker      ${p.maker.name}${p.maker.verified ? ' ✓' : ''}${p.maker.profile ? `  ${p.maker.profile}` : ''}` : '',
    `badge      ${p.badge}`,
  ]
    .filter((l, i, all) => l !== '' || (all[i - 1] !== '' && i > 0))
    .join('\n')
}

/** One finished bulk domain, one line. */
export const bulkLine = (i: BulkItem) =>
  i.state === 'done' ? `✓ ${i.origin.replace(/^https:\/\//, '')}  ${i.url}${i.category ? `  (${i.category})` : ''}` : `✗ ${i.origin.replace(/^https:\/\//, '')}  ${i.state}: ${i.reason ?? ''}`

/** Poll a bulk batch until every domain is done, rejected or failed, printing each as it finishes. */
export async function followBulk(client: BuiltIndieClient, batchId: string, onItem: (i: BulkItem) => void, o: { pollMs?: number; timeoutMs?: number } = {}): Promise<BulkStatus> {
  const seen = new Set<string>()
  const end = Date.now() + (o.timeoutMs ?? 6 * 3600_000)
  for (;;) {
    const s = await client.bulkStatus(batchId)
    for (const i of s.items) if (!seen.has(i.id) && ['done', 'rejected', 'failed'].includes(i.state)) (seen.add(i.id), onItem(i))
    if (s.finished || Date.now() > end) return s
    await new Promise((r) => setTimeout(r, o.pollMs ?? 3000))
  }
}

export async function main(argv = process.argv.slice(2), out: Out = console, client = new BuiltIndieClient(), readInput: () => Promise<string> = () => Bun.stdin.text()): Promise<number> {
  const { words, flags } = parseArgs(argv)
  const json = Boolean(flags.json)
  const [command, ...rest] = words
  const show = (value: unknown, text: string) => out.log(json ? JSON.stringify(value, null, 2) : text)
  const str = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined)
  try {
    if (!command) {
      if (!process.stdout.isTTY) return out.log(HELP), 0
      const { runTui } = await import('./tui.js')
      await runTui(client)
      return 0
    }
    switch (command) {
      case 'help':
      case '--help':
        out.log(HELP)
        return 0
      case 'version':
        out.log(VERSION)
        return 0
      case 'mcp': {
        const { runMcp } = await import('./mcp.js')
        await runMcp(client)
        return 0
      }
      case 'serve': {
        const { serve } = await import('./server.js')
        const s = serve(str('port') ? { port: Number(str('port')) } : {})
        out.log(`built.indie listening on http://${s.hostname}:${s.port}`)
        return await new Promise<number>(() => {})
      }
      case 'launch':
      case 'submit': {
        if (flags.bulk) {
          const file = str('file') ?? rest[0]
          const text = file ? await Bun.file(file).text() : await readInput()
          if (!text.trim()) throw new Error('builtindie launch --bulk < domains.txt  (or --file list.txt)')
          const q = await client.bulkSubmit(text)
          out.error(`Queued ${q.accepted} domain${q.accepted === 1 ? '' : 's'}${q.duplicates ? `, ${q.duplicates} duplicate${q.duplicates === 1 ? '' : 's'} dropped` : ''}${q.truncated ? `, ${q.truncated} over today's allowance` : ''}${q.rejected.length ? `, ${q.rejected.length} skipped at intake` : ''}. Batch ${q.batchId}`)
          for (const r of q.rejected) out.error(`  skipped ${r.input}: ${r.reason}`)
          if (flags.detach) return show(q, `Follow it: builtindie bulk-status ${q.batchId}\n${q.statusUrl}`), 0
          const s = await followBulk(client, q.batchId, (i) => !json && out.log(bulkLine(i)))
          if (json) out.log(JSON.stringify(s, null, 2))
          else out.error(`Done: ${s.counts.done ?? 0} launched, ${s.counts.rejected ?? 0} rejected, ${s.counts.failed ?? 0} failed of ${s.total}.`)
          return s.counts.done || !s.total ? 0 : 1
        }
        if (!rest[0]) throw new Error('builtindie launch <url>')
        const r = await client.launch(rest[0], { makerName: str('maker'), makerProfile: str('profile'), name: str('name'), tagline: str('tagline'), description: str('description'), tags: str('tags')?.split(','), videos: str('video') ? [str('video')!] : undefined, publish: !flags.draft, category: str('category') })
        if (r.existing) return show(r, `Already launched:\n${line(r.product)}`), 0
        show(r, `${describe(r.product)}\n\n${r.product.status === 'live' ? 'Live. Share it and add the badge.' : `Draft: builtindie publish ${r.product.slug}`}\nYours? builtindie claim ${r.product.slug}  (${r.claim_url})`)
        return 0
      }
      case 'bulk-status': {
        if (!rest[0]) throw new Error('builtindie bulk-status <batchId>')
        const s = await client.bulkStatus(rest[0])
        show(s, `${s.finished ? 'Finished' : 'Running'}: ${s.counts.done ?? 0} launched, ${s.counts.rejected ?? 0} rejected, ${s.counts.failed ?? 0} failed, ${(s.counts.queued ?? 0) + (s.counts.running ?? 0)} to go, of ${s.total}.\n${s.items.map((i) => (['done', 'rejected', 'failed'].includes(i.state) ? bulkLine(i) : `… ${i.origin.replace(/^https:\/\//, '')}  ${i.state}${i.stage ? ` (${i.stage})` : ''}`)).join('\n')}`)
        return 0
      }
      case 'top':
      case 'list':
      case 'new': {
        const w = command === 'new' ? 'new' : (rest[0] ?? 'today')
        const r = await client.list(w, Number(str('limit') ?? 30), str('category'))
        show(r, r.products.map((p, i) => line(p, w === 'new' ? undefined : i + 1)).join('\n') || `Nothing launched ${w === 'today' ? 'today yet' : 'here yet'}.`)
        return 0
      }
      case 'search': {
        const many = (k: string) => (typeof flags[k] === 'string' ? String(flags[k]).split(',').map((v) => v.trim()).filter(Boolean) : undefined)
        const r = await client.search(rest.join(' '), { category: many('category'), tag: many('tag'), has: many('has'), stack: many('stack'), maker: typeof flags.maker === 'string' ? [flags.maker] : undefined, launched: str('launched'), sort: str('sort'), page: Number(str('page') ?? 1) || 1, limit: Number(str('limit') ?? 30) || 30 })
        const facets = flags.facets && r.facets ? `\n\n${Object.entries(r.facets).filter(([, v]) => v.length).map(([k, v]) => `${k}: ${v.map((f) => `${f.value} (${f.count})`).join(', ')}`).join('\n')}` : ''
        show(r, `${r.products.map((p) => line(p)).join('\n') || 'Nothing matches.'}\n\n${r.total} match${r.total === 1 ? '' : 'es'}${r.pages > 1 ? `, page ${r.page} of ${r.pages}` : ''} · ${r.web}${facets}`)
        return 0
      }
      case 'categories': {
        const r = await client.categories()
        show(r, `${r.categories.map((c) => `${String(c.count).padStart(4)}  ${c.label} (${c.key})`).join('\n')}\n\nTags: ${r.tags.map((t) => `${t.tag} (${t.count})`).join(', ')}`)
        return 0
      }
      case 'tags':
      case 'tag': {
        if (rest.length) {
          const r = await client.tagged(rest.join(' '), Number(str('limit') ?? 30))
          show(r, r.products.map((p, i) => line(p, i + 1)).join('\n') || `Nothing tagged ${r.tag} yet.`)
        } else {
          const r = await client.tags()
          show(r, r.tags.map((t) => `${String(t.count).padStart(4)}  ${t.tag}`).join('\n') || 'No tags yet.')
        }
        return 0
      }
      case 'show': {
        const p = await client.product(rest[0] ?? '')
        show(p, describe(p))
        return 0
      }
      case 'vote': {
        const r = await client.vote(rest[0] ?? '')
        show(r, r.counted ? `▲ ${r.votes}: thanks!` : `▲ ${r.votes}: you already voted.`)
        return 0
      }
      case 'preview': {
        const r = await client.preview(rest[0] ?? '')
        show(r, JSON.stringify(r, null, 2))
        return 0
      }
      case 'edit': {
        const patch: Record<string, unknown> = {}
        for (const k of ['name', 'tagline', 'description']) if (str(k) !== undefined) patch[k] = str(k)
        if (str('tags') !== undefined) patch.tags = str('tags')!.split(',')
        if (str('video') !== undefined) patch.videos = [str('video')]
        if (str('maker') !== undefined) patch.maker_name = str('maker')
        if (str('profile') !== undefined) patch.maker_profile = str('profile')
        const p = await client.edit(rest[0] ?? '', patch, str('key'))
        show(p, describe(p))
        return 0
      }
      case 'refetch':
      case 'publish': {
        const p = await client.act(rest[0] ?? '', command, str('key'))
        show(p, describe(p))
        return 0
      }
      case 'claim': {
        const slug = rest[0] ?? ''
        if (flags.md) {
          const r = await client.claimRecord(slug)
          out.log(json ? JSON.stringify(r, null, 2) : r.markdown)
          return 0
        }
        const r = await client.claim(slug)
        if (r.claimed) return show(r, `${slug} is yours ✓${r.method === 'badge' ? ' (we found your badge)' : r.method === 'dns' ? ' (we found your DNS record)' : ''}. Edit it: builtindie edit ${slug} --tagline "…"`), 0
        show(r, `Prove it either way, then run builtindie claim ${slug} again:\n\n1. Easiest: put this built.indie badge on your homepage and deploy (its id is yours; it also earns the followed link and the ✓):\n\n  ${r.badge}\n\nSquare brand badge:\n\n  ${r.squareBadge}\n\n2. Or add this DNS record (wait a minute for it to show):\n\n  type   TXT\n  name   ${r.record.name}\n  value  ${r.record.value}\n\n(not found yet at ${r.looked.join(', ')})`)
        return 1
      }
      case 'me': {
        const r = await client.me()
        show(r, `${r.email}\n${r.products.map((p) => `${line(p)}  ${p.owner ? 'claimed ✓' : p.status === 'draft' ? 'draft' : 'not claimed'}`).join('\n') || 'No launches yet.'}`)
        return 0
      }
      case 'invite':
      case 'invites': {
        const r = await client.invites()
        show(r, `Your invite link: ${r.link}\n${r.invited} joined · ${r.launched} launched · ${r.credits} free Featured week${r.credits === 1 ? '' : 's'} to use (${r.feature_days} days each)${r.credits ? '\nUse one: builtindie credit <slug>' : ''}`)
        return 0
      }
      case 'credit': {
        const r = await client.credit(rest[0] ?? '')
        show(r, `${rest[0]} is Featured until ${r.featured_until.slice(0, 10)} ★  (${r.credits} credit${r.credits === 1 ? '' : 's'} left)`)
        return 0
      }
      case 'redeem': {
        const r = await client.redeem(rest[0] ?? '')
        show(r, `${r.message}\nFeatured days: ${r.featured_days}${r.featured_days ? '  (use them: builtindie feature-days <slug> <n>)' : ''}`)
        return 0
      }
      case 'invite-code': {
        const r = await client.inviteCode(rest.join(' '))
        show(r, `Your invite (works once, for someone new; you both get ${r.bonus_days} Featured days):\n${r.link}\n${r.left} left`)
        return 0
      }
      case 'feature-days': {
        const r = await client.featureDays(rest[0] ?? '', Number(rest[1] ?? 0))
        show(r, `${rest[0]} is Featured until ${r.featured_until.slice(0, 10)} ★  (${r.featured_days} day${r.featured_days === 1 ? '' : 's'} left)`)
        return 0
      }
      case 'feature': {
        const r = await client.feature(rest[0] ?? '', str('email'))
        show(r, `Pay $${r.usd} for ${r.days} days Featured (${r.methods.join(', ')}):\n${r.checkout_url}`)
        return 0
      }
      case 'karma': {
        const r = await client.karma()
        show(r, `${r.total} karma (${r.week >= 0 ? '+' : ''}${r.week} this week) · ${r.next_credit_in} to your next free Featured week · ${r.credits.earned} earned from karma\n\n${r.events.map((e) => `${(e.points > 0 ? '+' : '') + e.points}`.padStart(4) + `  ${e.label}  ${e.at.slice(0, 10)}`).join('\n') || 'No karma yet. How to earn:\n' + r.how_to_earn.map((h) => `  +${h.points}  ${h.action}: ${h.rule}`).join('\n')}`)
        return 0
      }
      case 'leaderboard':
      case 'board': {
        const r = await client.leaderboard(rest[0] ?? 'karma', str('period') ?? 'week', Number(str('limit') ?? 25))
        show(r, `${r.board === 'invites' ? 'Top inviters' : 'Top karma'} (${r.period})\n${r.rows.map((x) => `${String(x.rank ?? '').padStart(3)}. ${String(x.value).padStart(5)}  ${x.name} ${x.badges.map((b) => b.emoji).join('')}`).join('\n') || 'Nobody yet.'}\n${r.web}`)
        return 0
      }
      case 'comment': {
        const [slug, ...text] = rest
        if (!slug || !text.length) throw new Error('builtindie comment <slug> "text" [--reply <comment id>]')
        const r = await client.comment(slug, text.join(' '), str('reply'))
        show(r, `Posted: ${r.comment.url}  (you have ${r.karma} karma)`)
        return 0
      }
      case 'comments': {
        const r = await client.comments(rest[0] ?? '')
        show(r, r.comments.map((x) => `${x.parent ? '    ↳ ' : ''}${x.deleted ? '[deleted]' : `${x.author} (${x.karma} karma)${x.maker ? ' [maker]' : ''} ${x.at.slice(0, 10)}  #${x.id}\n${x.parent ? '      ' : '  '}${x.body}`}`).join('\n') || 'No comments yet.')
        return 0
      }
      case 'uncomment': {
        const r = await client.deleteComment(rest[0] ?? '')
        show(r, 'Deleted.')
        return 0
      }
      case 'review': {
        const [slug, stars, ...text] = rest
        if (!slug || !stars) throw new Error('builtindie review <slug> <1-5> "text"')
        const r = await client.review(slug, Number(stars), text.join(' '))
        show(r, `${'★'.repeat(r.review.rating)} saved. ${slug} is rated ${r.product.rating} from ${r.product.count}. You have ${r.karma} karma.`)
        return 0
      }
      case 'reviews': {
        const r = await client.reviews(rest[0] ?? '')
        show(r, `${r.rating === null ? 'No reviews yet.' : `★ ${r.rating} from ${r.count}`}\n${r.reviews.map((x) => `${'★'.repeat(x.rating)}  ${x.author} (${x.karma} karma) ${x.at.slice(0, 10)}\n  ${x.body}`).join('\n')}`)
        return 0
      }
      case 'webhooks': {
        const r = await client.webhooks()
        show(r, [...r.endpoints.map((w) => `${w.id}  ${w.url}  ${w.events.join(',')}${w.enabled ? '' : `  OFF (${w.disabled_reason})`}`), `events: ${r.event_types.join(', ')}`].join('\n'))
        return 0
      }
      case 'webhook': {
        const [sub, arg, ...more] = rest
        if (sub === 'add') {
          if (!arg) throw new Error('builtindie webhook add <url> [events...]')
          const r = await client.addWebhook(arg, more)
          show(r, `${r.endpoint.id} -> ${r.endpoint.url}\nsigning secret: ${r.secret}`)
        } else if (sub === 'test') {
          const r = await client.testWebhook(arg ?? '')
          show(r, r.ok ? `delivered (HTTP ${r.status})` : `failed: ${r.error ?? `HTTP ${r.status}`}`)
          return r.ok ? 0 : 1
        } else if (sub === 'rotate') {
          const r = await client.rotateWebhook(arg ?? '')
          show(r, `new signing secret: ${r.secret}`)
        } else if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
          show(await client.removeWebhook(arg ?? ''), 'removed')
        } else if (sub === 'log') {
          const r = await client.webhookLog(arg)
          show(r, r.deliveries.map((d) => `${d.created_at.slice(0, 19)}  ${d.event_type.padEnd(18)} ${d.status.padEnd(9)} x${d.attempts} ${d.last_status ?? ''} ${d.last_error ?? ''}`).join('\n') || 'no deliveries yet')
        } else throw new Error('builtindie webhook add|test|rotate|rm|log')
        return 0
      }
      case 'verify': {
        const r = await client.verify(rest[0] ?? '')
        show(r, r.verified ? 'Verified ✓: we found the badge.' : 'Not found yet: add the badge HTML to your homepage and deploy.')
        return r.verified ? 0 : 1
      }
    }
    out.error(`builtindie: unknown command "${command}"\n\n${HELP}`)
    return 2
  } catch (error) {
    out.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}
