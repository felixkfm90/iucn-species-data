import { observeWebsitePublicHtmlIdentity, parseWebsiteEditorialPage, parseWebsiteSpeciesOverviewCard,
  websiteCrawlerExcluded } from "./website-alt-parser.mjs";
import { captureSpeciesPages } from "./species-content/capture.mjs";

const websiteOrigin = "https://www.fnwildlifetravel.de";
const regionPath = /^\/wildlife\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const websiteSpeciesSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const maximumRobotsBytes = 64 * 1024;

async function publicRobots(fetchImpl, timeoutMs) {
  const url = websiteOrigin + "/robots.txt";
  const response = await fetchImpl(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: "text/plain", "Cache-Control": "no-cache" } });
  const reader = response.body?.getReader(), chunks = [];
  let length = 0;
  try {
    if (response.status !== 200 || response.redirected || response.url && response.url !== url || !reader
      || response.headers.get("content-type")?.split(";")[0] !== "text/plain") throw new Error("Öffentliche Robots-Regeln fehlen.");
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximumRobotsBytes) throw new Error("Öffentliche Robots-Regeln sind zu groß.");
      chunks.push(value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length));
}

// A native, public regional card is an independent proof of publication while the sitemap lags.
// A robots exclusion always wins over this optional secondary source.
export async function verifyRegionalWebsiteSpecies(sitemapPages, pending, { fetchImpl = globalThis.fetch, timeoutMs = 8000,
  onUnavailable = () => {}, maximumPending = 24 } = {}) {
  const found = new Map();
  const unavailable = () => { onUnavailable(pending); return found; };
  if (!Number.isSafeInteger(maximumPending) || maximumPending < 1 || !pending.length
      || pending.length > maximumPending || !pending.every(slug => typeof slug === "string" && slug.length <= 120 && websiteSpeciesSlug.test(slug))) return found;
  const overviewUrls = [...new Set(sitemapPages.flatMap(({ url }) => {
    const candidate = new URL(url), parent = candidate.pathname.slice(0, candidate.pathname.lastIndexOf("/"));
    return candidate.origin === websiteOrigin && regionPath.test(parent) ? [`${websiteOrigin}${parent}`] : [];
  }))];
  if (!overviewUrls.length || overviewUrls.length > 12) return unavailable();
  let disallowed;
  try {
    const robots = await publicRobots(fetchImpl, timeoutMs);
    disallowed = robots.split(/\r?\n/u).flatMap(line => {
      const path = /^\s*disallow\s*:\s*(\/[^\s#]*)/iu.exec(line)?.[1];
      return path ? [path] : [];
    });
  } catch { return unavailable(); }
  const mayRead = url => !disallowed.some(pattern => {
    const pathname = new URL(url).pathname, anchored = pattern.endsWith("$");
    const [prefix, ...middle] = (anchored ? pattern.slice(0, -1) : pattern).split("*");
    if (!pathname.startsWith(prefix)) return false;
    if (anchored && !middle.length) return pathname === prefix;
    const suffix = anchored ? middle.pop() : "";
    if (!pathname.endsWith(suffix)) return false;
    const limit = pathname.length - suffix.length;
    let offset = prefix.length;
    for (const part of middle) {
      const position = pathname.indexOf(part, offset);
      if (position === -1) return false;
      offset = position + part.length;
    }
    return offset <= limit;
  });
  const eligible = overviewUrls.filter(mayRead);
  const regionalFetch = async (url, options) => {
    const response = await fetchImpl(url, { ...options, credentials: "omit" });
    if (response.redirected || response.url && response.url !== String(url) || websiteCrawlerExcluded(response.headers.get("x-robots-tag"))) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Die Adresse besitzt keine eindeutige frei erreichbare Seite.");
    }
    return response;
  };
  const overviews = await captureSpeciesPages(new Map(eligible.map(url => [url, url])), { fetchImpl: regionalFetch, timeoutMs });
  if (overviews.issues.length) return unavailable();
  const candidates = new Map(pending.map(slug => [slug, []]));
  for (const { url: overviewUrl, html } of overviews.pages.values()) {
    let observed;
    try { observed = observeWebsitePublicHtmlIdentity(html); } catch { return unavailable(); }
    if (observed.canonicalUrl !== overviewUrl || observed.robotsExcluded) continue;
    for (const [slug, matches] of candidates) {
      const url = `${overviewUrl}/${slug}`;
      if (!html.includes(`${new URL(overviewUrl).pathname}/${slug}`) || !mayRead(url)) continue;
      try {
        if (parseWebsiteSpeciesOverviewCard(html, overviewUrl, url, { requireUnambiguous: true })) matches.push({ url, overviewUrl });
      } catch { return unavailable(); }
    }
  }
  const uniqueCandidates = new Map([...candidates].filter(([, matches]) => matches.length === 1).map(([slug, matches]) => [slug, matches[0]]));
  const captured = await captureSpeciesPages(new Map([...uniqueCandidates].map(([slug, match]) => [slug, match.url])), { fetchImpl: regionalFetch, timeoutMs });
  if (captured.issues.length) onUnavailable(captured.issues.map(issue => issue.slug));
  for (const [slug, page] of captured.pages) {
    try {
      const identity = observeWebsitePublicHtmlIdentity(page.html);
      if (identity.canonicalUrl !== page.url || identity.robotsExcluded) continue;
      const editorial = parseWebsiteEditorialPage(page.html, page.url);
      if (editorial.sections.some(section => section.heading && section.paragraphs.length > 0)) {
        found.set(slug, { ...page, overviewUrl: uniqueCandidates.get(slug).overviewUrl });
      }
    } catch { onUnavailable([slug]); }
  }
  return found;
}
