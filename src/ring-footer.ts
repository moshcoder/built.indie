/**
 * built.indie's footer: its links, the << Profullstack >> webring nav and the
 * copyright line, from @profullstack/footer. It is rendered into the HTML on the
 * server because rssamplifier's ring verifier reads the page and never runs script.
 *
 * Pages render synchronously, so the footer is kept as a string: the bundled
 * template at boot, then the @latest template from the CDN, refreshed every 15
 * minutes (a footer release reaches us with no redeploy). A failed refresh keeps
 * the last good copy. Our CSP allows inline styles, so the template CSS stays on.
 */
import { createHash } from 'node:crypto'
import { escapeHtml as escapeFooterHtml, footerHtml, footerHtmlSync } from '@profullstack/footer'

type FooterOptions = Parameters<typeof footerHtmlSync>[0]
const SITE = 'https://built.indie.pit.world/'
const CURRENT_LISTING_HREF = `${SITE}__CURRENT_LISTING__`

export function ringFooterOptions(links: { label: string; href: string }[]): FooterOptions {
  return {
    site: SITE,
    links,
    since: 2026,
    tagline: 'Free, open source (MIT)',
    pwamartHref: 'https://pwamart.com/publishers/profullstack',
    // Replaced per request so product pages point their badge to their own listing.
    builtIndieHref: CURRENT_LISTING_HREF,
  }
}

let options: FooterOptions | null = null
let html = ''

export function setRingFooterOptions(next: FooterOptions): void {
  options = next
  html = footerHtmlSync(next)
}

/** The footer markup, with the built.indie badge pointing at this page's listing when there is one. */
export function ringFooter(path = '/'): string {
  const slug = /^\/p\/([a-z0-9-]+)(?:\/|$)/i.exec(path)?.[1]
  const href = slug ? `${SITE}p/${slug}` : SITE
  return html.replace(`href="${CURRENT_LISTING_HREF}"`, `href="${escapeFooterHtml(href)}"`)
}

let hashedFor: string | null = null
let hashes = ''

/**
 * CSP 'sha256-…' sources for the footer's inline scripts (the newsletter form's wireSubscribe,
 * which posts to pit.world and reports inline). script-src takes no 'unsafe-inline' and the
 * footer is a cached string, so a per-request nonce cannot reach it; a hash of the exact script
 * text can. Recomputed when the footer changes. Same approach as ad.network.
 */
export function ringFooterScriptHashes(): string {
  if (hashedFor !== html) {
    const out: string[] = []
    for (const m of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
      if (/\ssrc=/.test(m[0].slice(0, m[0].indexOf('>')))) continue
      out.push(`'sha256-${createHash('sha256').update(m[1] ?? '', 'utf8').digest('base64')}'`)
    }
    hashes = out.join(' ')
    hashedFor = html
  }
  return hashes
}

/** Accept a rendered footer only when it still links the ring. */
export function setRingFooter(next: unknown): boolean {
  // 256 KB: @profullstack/footer 0.9.4+ adds a favicon per launch directory (~454 of them), so the
  // rendered footer is ~120 KB. The old 64 KB guard silently rejected every refresh, freezing the
  // footer at whatever was bundled at build time.
  if (typeof next !== 'string' || !next.includes('/ring/profullstack') || next.length > 262_144) return false
  html = next
  return true
}

export function startRingFooterRefresh(everyMs = 15 * 60_000): () => void {
  const run = () => {
    if (!options) return
    footerHtml(options).then(setRingFooter, () => {})
  }
  run()
  const timer = setInterval(run, everyMs)
  ;(timer as { unref?: () => void }).unref?.()
  return () => clearInterval(timer)
}
