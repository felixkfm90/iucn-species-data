import test from "node:test";
import assert from "node:assert/strict";
import { createPublishedSpeciesPageReader, parsePublishedSpeciesPage, websiteDraftFields, withoutWebsiteWebpExif } from "./website-import.mjs";
import { matchPageAuthoringRoute } from "./routes.mjs";
import { CURRENT_PAGE_TEMPLATE_ID, LEGACY_PAGE_TEMPLATE_ID } from "./templates.mjs";
import { verifyWebsiteStandaloneRubricRemoval } from "./website-update-readback.mjs";

const id = "hippotragusniger";
const url = `https://www.fnwildlifetravel.de/wildlife/afrika/${id}`;
const collectionId = "501234abcd0123456789aabb";
const textBlockId = "block-55a234abcd0123456789aabb";
const photo = "https://images.squarespace-cdn.com/content/v1/example/photo.jpg";
const html = `<!doctype html><html><head><title>Rappenantilope · FN Wildlife &amp; Travel</title><link rel="canonical" href="${url}"></head>
<body><main><section data-section-id="first"><div class="section-background"><img src="${photo}" data-image-focal-point="0.4,0.6"></div></section>
<section data-section-id="text"><div class="sqs-block-html"><h3>Rappenantilope</h3><p>Einleitung</p><h4>Aussehen</h4><p>Ein Körper mit Hörnern</p><h4>Beobachtungstipps</h4><ul><li>Am frühen Morgen</li></ul></div></section>
<section data-section-id="gallery" data-sqsp-section="gallery"><figure><img alt="Tier am Wasser" src="${photo}?format=750w"><figcaption>Wasserstelle</figcaption></figure></section>
<div hidden data-fn-region-card="1" data-region="afrika" data-species-path="/wildlife/afrika/${id}" data-focus-x="0.2" data-focus-y="0.3" data-image-index="0">Kurztext für Afrika</div>
</main></body></html>`;

const existingHtml = html.replace("<body>", `<body id="collection-${collectionId}">`)
  .replace('<div class="sqs-block-html">', `<div id="${textBlockId}" class="sqs-block-html" data-block-type="1337"
    data-sqsp-block="text" data-definition-name="website.components.html">
    <div class="sqs-block-content"><div class="sqs-text-block-container"><div class="sqs-html-content" data-sqsp-text-block-content>`)
  .replace("</ul></div></section>", "</ul></div></div></div></div></section>");

function directHtml(address, htmlBody, { status = 200, headers = {}, responseUrl = address, redirected = false } = {}) {
  const response = new Response(htmlBody, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...headers } });
  Object.defineProperties(response, { url: { value: responseUrl }, redirected: { value: redirected } });
  return response;
}

test("die öffentliche Artbeobachtung bindet Galerie, Titelbild und Übersichtsfokus zur identischen Art", () => {
  const observed = parsePublishedSpeciesPage({ html, url }, id);
  assert.equal(observed.title, "Rappenantilope");
  assert.deepEqual(observed.introduction, [{ type: "paragraph", text: "Einleitung" }]);
  assert.equal(observed.images.length, 1);
  assert.equal(observed.images[0].alt, "Tier am Wasser");
  assert.equal(observed.images[0].caption, "Wasserstelle");
  assert.deepEqual(observed.presentation.hero, { imageId: observed.images[0].id, x: 0.4, y: 0.6 });
  assert.deepEqual(observed.presentation.overview, { imageId: observed.images[0].id, x: 0.2, y: 0.3, text: "Kurztext für Afrika" });
  const draft = websiteDraftFields(observed, id);
  assert.equal(draft.parentPath, "/wildlife/afrika");
  assert.equal(draft.sections.find(section => section.id === "appearance").blocks[0].text, "Ein Körper mit Hörnern");
  assert.deepEqual(draft.sections.find(section => section.id === "observation").blocks, [{ type: "bullet-list", items: ["Am frühen Morgen"] }]);
  assert.equal(draft.sources[0].url, url);
  assert.match(draft.sources[0].sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => parsePublishedSpeciesPage({ html, url }, "pantheraleo"), { code: "website_identity_changed" });
  assert.throws(() => parsePublishedSpeciesPage({ html: html.replace('data-region="afrika"', 'data-region="island"'), url }, id));
});

test("der Websitevergleich ordnet Zugverhalten, Fortpflanzung und Brut in der aktuellen Vorlage getrennt zu", () => {
  const website = html.replace("<h4>Beobachtungstipps</h4>", [
    "<h4>Lebensraum</h4><p>Offene Landschaft</p>",
    "<h4>ZUGVERHALTEN</h4><p>Saisonaler Ortswechsel</p>",
    "<h4>Fortpflanzung</h4><p>Paarungszeit</p>",
    "<h4>Brut</h4><p>Jungtiere</p><h5>Einzelheiten</h5><p>Website-Zusatz</p>",
    "<h4>Beobachtungstipps</h4>",
  ].join(""));
  const observation = parsePublishedSpeciesPage({ html: website, url }, id);
  const draft = websiteDraftFields(observation, id, null, { templateId: CURRENT_PAGE_TEMPLATE_ID });
  const sections = Object.fromEntries(draft.sections.map(section => [section.id, section]));
  assert.equal(draft.templateId, CURRENT_PAGE_TEMPLATE_ID);
  assert.deepEqual(sections.habitat.blocks, [{ type: "paragraph", text: "Offene Landschaft" }]);
  assert.deepEqual(sections.migration.blocks, [{ type: "paragraph", text: "Saisonaler Ortswechsel" }]);
  assert.deepEqual(sections.reproduction.blocks, [{ type: "paragraph", text: "Paarungszeit" }]);
  assert.deepEqual(sections.breeding.blocks, [{ type: "paragraph", text: "Jungtiere" },
    { type: "heading", level: 5, text: "Einzelheiten" }, { type: "paragraph", text: "Website-Zusatz" }]);
  assert.deepEqual(sections.observation.blocks, [{ type: "bullet-list", items: ["Am frühen Morgen"] }]);

  const legacy = websiteDraftFields(observation, id);
  assert.equal(legacy.templateId, LEGACY_PAGE_TEMPLATE_ID);
  assert.deepEqual(legacy.sections.find(section => section.id === "habitat").blocks[1],
    { type: "heading", level: 5, text: "ZUGVERHALTEN" });
  assert.deepEqual(legacy.sections.find(section => section.id === "reproduction").blocks[1],
    { type: "heading", level: 5, text: "Brut" });
});

test("beim bewussten Vorlagenwechsel folgen die bisherigen Brutquellen ihrer Rubrik", () => {
  const source = { id: "prior-breeding", label: "Prüfquelle zur Brut" };
  const observation = parsePublishedSpeciesPage({ html, url }, id);
  const prior = websiteDraftFields(observation, id, null, { templateId: "fn-compact-20261031" });
  const previousBrut = prior.sections.find(section => section.id === "reproduction");
  previousBrut.sources.push(source);
  previousBrut.blocks.push({ type: "paragraph", text: "Älterer, nicht auf der Website vorhandener Entwurfstext" });
  assert.equal(previousBrut.requested, false);
  const original = structuredClone(prior);
  const updated = parsePublishedSpeciesPage({ html: html.replace("<h4>Beobachtungstipps</h4>",
    "<h4>Fortpflanzung</h4><p>Aktuell von der Website</p><h4>Beobachtungstipps</h4>"), url }, id);
  const next = websiteDraftFields(updated, id, prior, { templateId: CURRENT_PAGE_TEMPLATE_ID });
  assert.deepEqual(next.sections.find(section => section.id === "breeding"),
    { id: "breeding", title: "Brut", requested: false, blocks: [], sources: [source] });
  assert.deepEqual(next.sections.find(section => section.id === "reproduction"),
    { id: "reproduction", title: "Fortpflanzung", requested: true,
      blocks: [{ type: "paragraph", text: "Aktuell von der Website" }], sources: [] });
  assert.deepEqual(prior, original);

  const legacy = websiteDraftFields(observation, id, prior);
  assert.equal(legacy.templateId, "fn-compact-20261031");
  assert.deepEqual(legacy.sections.find(section => section.id === "reproduction"), previousBrut);
});

test("das Einlesen benötigt eine eindeutige öffentliche Adresse und leitet keine Cookies weiter", async () => {
  const calls = [];
  const pages = [{ slug: id, url }];
  const reader = createPublishedSpeciesPageReader({
    sitemap: { async snapshot() { return { status: "ready", pages }; } },
    async fetchImpl(value, options) {
      calls.push({ value, options });
      if (value === url) return directHtml(value, existingHtml);
      return new Response(Buffer.from("bild"), { headers: { "Content-Type": "image/jpeg" } });
    },
  });
  assert.equal((await reader.observe(id)).title, "Rappenantilope");
  assert.equal(calls[0].options.credentials, "omit");
  assert.equal(calls[0].options.redirect, "manual");
  assert.equal(calls[0].options.cache, "no-store");
  assert.equal((await reader.readImage(photo, 4)).toString(), "bild");
  await assert.rejects(reader.readImage(photo, 3), { code: "website_image_overflow" });
  const next = { slug: id, url: url.replace("/afrika/", "/island/") };
  pages.push(next);
  await assert.rejects(reader.observe(id), { code: "website_identity_changed" });
  assert.equal(calls.length, 3);
  const endpoint = `/api/page-authoring/species/${id}/website-adopt`;
  assert.equal(matchPageAuthoringRoute("GET", endpoint), null);
  assert.deepEqual(matchPageAuthoringRoute("POST", endpoint), { name: "page-authoring", action: "website-adopt", id });
});

test("eine öffentliche Artseite kann vor ihrem Sitemap-Eintrag über ihre Regionskachel eingelesen werden", async () => {
  const region = new URL(".", url).href.slice(0, -1);
  const requests = [];
  const reader = createPublishedSpeciesPageReader({
    async fetchImpl(address, options) {
      const path = new URL(address).pathname;
      requests.push(path);
      if (path === "/sitemap.xml") return new Response(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${region}/pantheraleo</loc></url></urlset>`,
        { headers: { "Content-Type": "application/xml" } });
      assert.equal(options.credentials, "omit");
      if (path === "/robots.txt") return new Response("User-agent: *");
      if (address === region) return directHtml(address, `<!doctype html><html><head><title>Afrika</title>
        <link rel="canonical" href="${region}"></head><body><main><ul><li class="list-item">
        <img class="list-image" src="${photo}" data-image-focal-point="0.5,0.5">
        <div class="list-item-content__description">Kurzer Überblick</div>
        <a class="list-item-content__button" href="${url}">Weitere Informationen</a></li></ul></main></body></html>`);
      assert.equal(address, url);
      return directHtml(address, existingHtml);
    },
  });

  const observation = await reader.observe(id);
  assert.equal(observation.url, url);
  assert.equal(observation.collectionId, collectionId);
  assert.equal(observation.images.length, 1);
  assert.equal(websiteDraftFields(observation, id).sources[0].url, url);
  const articlePath = new URL(url).pathname;
  assert.deepEqual(requests, ["/sitemap.xml", "/robots.txt", new URL(region).pathname, articlePath, articlePath]);
  assert.equal(await reader.observe("missing-species"), null);
});

test("eine nicht abgeschlossene regionale Prüfung wird beim Einlesen nicht als fehlende Artseite gemeldet", async () => {
  const reader = createPublishedSpeciesPageReader({
    sitemap: { async snapshot() { return { status: "ready", pages: [], uncheckedSlugs: [id] }; } },
    async fetchImpl() { assert.fail("Eine nicht bestätigte Artseitenadresse darf nicht geraten werden."); },
  });
  await assert.rejects(reader.observe(id), { code: "website_page_unavailable" });
  assert.equal(await reader.observe("missing-species"), null);
});

test("der Websiteimport verlangt auch mit gespeicherter Adresse einen direkten und eindeutig öffentlichen Seitenstand", async () => {
  let response = () => directHtml(url, existingHtml);
  const reader = createPublishedSpeciesPageReader({
    sitemap: { async snapshot() { return { status: "unavailable", pages: [] }; } },
    async fetchImpl(address) { assert.equal(address, url); return response(); },
  });
  const initial = await reader.observe(id, url);
  assert.equal(initial.collectionId, collectionId);
  for (const envelope of [
    { headers: { "X-Robots-Tag": "noindex" } },
    { headers: { "WWW-Authenticate": "Basic" } },
    { redirected: true },
    { responseUrl: `${url}/` },
  ]) {
    response = () => directHtml(url, existingHtml, envelope);
    await assert.rejects(reader.observe(id, url), { code: "website_page_unavailable" });
  }
  for (const body of [html,
    existingHtml.replace("</head>", '<meta name="robots" content="noindex"></head>'),
    existingHtml.replace("</head>", `<link rel="canonical" href="${url}"></head>`),
  ]) {
    response = () => directHtml(url, body);
    await assert.rejects(reader.observe(id, url), { code: "website_identity_changed" });
  }
  response = () => directHtml(url, existingHtml.replace(collectionId, "a".repeat(24)));
  const replacedPage = await reader.observe(id, url);
  assert.equal(replacedPage.title, initial.title);
  assert.notEqual(websiteDraftFields(replacedPage, id).sources[0].sha256,
    websiteDraftFields(initial, id).sources[0].sha256);
});

test("eine bestätigte Website-Weiterleitung aktualisiert die Quelle ohne die gemeinsame Artkennung zu wechseln", async () => {
  const publicSlug = "hippotraguscorrecta", target = url.replace(id, publicSlug);
  let location = target;
  const calls = [];
  const reader = createPublishedSpeciesPageReader({
    sitemap: { async snapshot() { return { status: "ready", pages: [{ slug: publicSlug, url: target }] }; } },
    async fetchImpl(address, options) {
      calls.push(address);
      assert.equal(options.credentials, "omit");
      if (address === url) return new Response(null, { status: 301, headers: { location } });
      assert.equal(address, target);
      return directHtml(address, existingHtml.replaceAll(id, publicSlug));
    },
  });
  const observation = await reader.observe(id, url, { publicSlug });
  const draft = websiteDraftFields(observation, id);
  assert.deepEqual(calls, [url, target]);
  assert.equal(draft.slug, id);
  assert.equal(draft.sources[0].url, target);
  location = target.replace("/afrika/", "/island/");
  await assert.rejects(reader.observe(id, url, { publicSlug }), { code: "website_page_unavailable" });
  assert.equal(calls.filter(address => address === target).length, 1);
});

test("ein bestehendes Ziel bindet dieselbe öffentliche Seite, die Textblockreihenfolge und die Medien ohne ältere Importbelege zu ändern", async () => {
  const calls = [];
  let body = existingHtml.replace("<ul><li>Am frühen Morgen</li></ul>", '<ol start="1"><li>Am frühen Morgen</li></ol>')
    .replace("<p>Einleitung</p>", '<p class="" style="white-space:pre-wrap;">Erster&nbsp;Teil<br>Zweiter Teil</p>');
  const reader = createPublishedSpeciesPageReader({
    sitemap: { async snapshot() { throw new Error("Dieser Abruf braucht keine Sitemap"); } },
    async fetchImpl(address, settings) {
      calls.push(address);
      assert.equal(settings.redirect, "manual");
      assert.equal(settings.credentials, "omit");
      assert.equal(settings.cache, "no-store");
      return directHtml(address, body);
    },
  });
  const settings = { expectedCollectionId: collectionId, includeRegionOverview: false };
  const target = await reader.observeExistingTarget(id, url, settings);
  assert.equal(target.collectionId, collectionId);
  assert.equal(target.url, url);
  assert.equal(target.textBlocks.length, 1);
  assert.equal(target.textBlocks[0].observedMarkupSupported, true);
  assert.equal(target.textBlocks[0].blockId, textBlockId);
  assert.deepEqual(target.textBlocks[0].blocks, [
    { type: "heading", level: 3, text: "Rappenantilope" },
    { type: "paragraph", text: "Erster\u00a0Teil\nZweiter Teil" },
    { type: "heading", level: 4, text: "Aussehen" },
    { type: "paragraph", text: "Ein Körper mit Hörnern" },
    { type: "heading", level: 4, text: "Beobachtungstipps" },
    { type: "numbered-list", items: ["Am frühen Morgen"] },
  ]);
  assert.deepEqual(target.observation, parsePublishedSpeciesPage({ url, html: body }, id));
  assert.equal(websiteDraftFields(target.observation, id).sources[0].sha256,
    websiteDraftFields(parsePublishedSpeciesPage({ url, html: body.replace(` id="collection-${collectionId}"`, "") }, id), id).sources[0].sha256);
  body = body.replace("</head>", '<script>const requestTime = 1;</script></head>');
  assert.equal((await reader.observeExistingTarget(id, url, settings)).fingerprint, target.fingerprint);
  body = body.replace("Wasserstelle</figcaption>", "Neue Bildunterschrift</figcaption>");
  assert.notEqual((await reader.observeExistingTarget(id, url, settings)).fingerprint, target.fingerprint);
  assert.deepEqual(calls, [url, url, url]);
});

test("bestehende Zielbindung lehnt Alias, Weiterleitung, Anmeldung, uneindeutige Kennung und doppelte Galeriefotos ab", async () => {
  let answer;
  let calls = 0;
  const reader = createPublishedSpeciesPageReader({ async fetchImpl(address) { calls++; assert.equal(address, url); return answer(); } });
  const settings = { expectedCollectionId: collectionId, includeRegionOverview: false };
  for (const badAddress of [url + "?preview=1", url + "/", url.replace("www.", ""), url.replace(id, "pantheraleo")]) {
    await assert.rejects(reader.observeExistingTarget(id, badAddress, settings), { code: "website_identity_changed" });
  }
  assert.equal(calls, 0);
  for (const envelope of [
    { status: 301, headers: { Location: `${url}/` } }, { redirected: true },
    { responseUrl: `${url}/` }, { headers: { Location: url } }, { headers: { "WWW-Authenticate": "Basic" } },
    { headers: { "X-Robots-Tag": "googlebot: noindex" } },
  ]) {
    answer = () => directHtml(url, existingHtml, envelope);
    await assert.rejects(reader.observeExistingTarget(id, url, settings), { code: "website_page_unavailable" });
  }
  for (const body of [html, existingHtml.replace(collectionId, "a".repeat(24)),
    existingHtml.replace(`<body id="collection-${collectionId}">`, `<body id="collection-${collectionId}" id="collection-${collectionId}">`),
    existingHtml.replace("</head>", `<link rel="canonical" href="${url}"></head>`),
    existingHtml.replace(`href="${url}"`, `href="${url}/"`),
    existingHtml.replace("<main>", '<main><form><input type="password"></form>'),
    existingHtml.replace("</head>", '<meta name="robots" content="noindex, nofollow"></head>'),
  ]) {
    answer = () => directHtml(url, body);
    await assert.rejects(reader.observeExistingTarget(id, url, settings), { code: "website_identity_changed" });
  }
  answer = () => directHtml(url, existingHtml.replace("</figure>", `</figure><figure><img src="${photo}?format=1500w"></figure>`));
  await assert.rejects(reader.observeExistingTarget(id, url, settings), { code: "website_page_incomplete" });
});

test("Rückprüfung einer einzelnen Rasterrubrik bindet Ziel, Desktop- und Mobilraster und sämtliche Nachbarblöcke", async () => {
  const blockId = "block-" + "b".repeat(20), sectionId = "c".repeat(24), gridClass = "fe-" + "d".repeat(24);
  const cellClass = `fe-${blockId}`;
  const desktop = "@media (min-width: 768px)";
  const position = (name, area) => `.${name} { grid-area: ${area}; z-index: 1; }`;
  const media = (name, area) => `${desktop} { ${position(name, area)} }`;
  const rows = ".neighbor { grid-area: 10/2/15/8; z-index: 2; }";
  const originalCss = `.${gridClass} { grid-template-rows: repeat(16, auto); }
    ${desktop} { .${gridClass} { grid-template-rows: repeat(8, auto); } }
    ${rows}
    ${media("neighbor", "6/1/8/7")}`;
  const rubricCss = `${position(cellClass, "2/2/8/8")}
    .${cellClass} .sqs-block { justify-content: flex-start; }
    ${media(cellClass, "1/2/5/7")}`;
  const rubricMarkup = `<div class="fe-block ${cellClass}"><div id="${blockId}" class="sqs-block-html" data-block-type="1337"
    data-sqsp-block="text" data-definition-name="website.components.html">
    <div class="sqs-block-content"><div class="sqs-text-block-container"><div class="sqs-html-content" data-sqsp-text-block-content>
    <h4>Lebensraum</h4><p>Am Waldrand.</p></div>
    <style id="container-styles">#${blockId} .sqs-html-content { --tweak-text-block-padding: initial; }</style>
    <style id="override-container-styles">@media screen and (max-width: 767px) { .${cellClass} { border-radius: 0; } }</style>
    </div></div></div></div>`;
  const otherMarkup = '<div class="fe-block neighbor"><div class="sqs-block-code">Code zur Verbreitungskarte</div></div>';
  const page = (css, cells) => existingHtml.replace("</main>", `<section data-section-id="${sectionId}" data-fluid-engine-section
    data-sqsp-section="fluid-engine"><div data-fluid-engine="true"><style>${css}</style>
    <div class="fluid-engine ${gridClass}">${cells}</div></div></section></main>`);
  let body = page(originalCss + rubricCss, rubricMarkup + otherMarkup);
  const reader = createPublishedSpeciesPageReader({ async fetchImpl(address) { return directHtml(address, body); } });
  const options = { expectedCollectionId: collectionId, includeRegionOverview: false };
  const readGrid = (target = { blockId, sectionId }) => reader.observeExistingTarget(id, url, { ...options, fluidGridTarget: target });
  const before = await readGrid({ blockId });
  const normal = await reader.observeExistingTarget(id, url, options);
  assert.equal(Object.hasOwn(normal, "fluidGrid"), false);
  assert.equal(normal.fingerprint, before.fingerprint);
  assert.equal(before.fluidGrid.selected.rubricId, "habitat");
  assert.deepEqual(before.fluidGrid.selected.mobile, [2, 2, 8, 8]);
  assert.deepEqual(before.fluidGrid.selected.desktop, [1, 2, 5, 7]);
  assert.equal(before.fluidGrid.selected.markupFingerprint, before.textBlocks.find(block => block.blockId === blockId).markupFingerprint);

  body = page(originalCss, "\n  " + otherMarkup);
  const after = await readGrid();
  assert.equal(after.fluidGrid.selected, null);
  assert.doesNotThrow(() => verifyWebsiteStandaloneRubricRemoval(before, after));
  assert.throws(() => verifyWebsiteStandaloneRubricRemoval(before, { ...after, collectionId: "a".repeat(24) }),
    { code: "website_update_readback_binding" });
  assert.throws(() => verifyWebsiteStandaloneRubricRemoval(
    { ...before, fluidGrid: { ...before.fluidGrid, blockId: undefined } },
    { ...after, fluidGrid: { ...after.fluidGrid, blockId: undefined } }), { code: "website_update_readback_binding" });
  assert.throws(() => verifyWebsiteStandaloneRubricRemoval({ ...before, fluidGrid: { ...before.fluidGrid, selected: true } }, after),
    { code: "website_update_readback_incomplete" });
  assert.throws(() => verifyWebsiteStandaloneRubricRemoval(before, { ...after, regionOverview: { text: "Neue Regionskachel" } }),
    { code: "website_update_readback_mismatch" });
  body = page(originalCss, otherMarkup).replace("</head>", "<style>.neighbor { display: none; }</style></head>");
  const changedHead = await readGrid();
  assert.throws(() => verifyWebsiteStandaloneRubricRemoval(before, changedHead), { code: "website_update_readback_mismatch" });
  for (const [css, cells] of [
    [originalCss.replace("10/2/15/8", "9/2/15/8"), otherMarkup],
    [originalCss.replace("6/1/8/7", "5/1/8/7"), otherMarkup],
    [originalCss.replace("repeat(8,", "repeat(7,"), otherMarkup],
    [originalCss, otherMarkup.replace("Code zur Verbreitungskarte", "Anderer Code")],
    [originalCss + rubricCss, rubricMarkup + otherMarkup],
  ]) {
    body = page(css, cells);
    const observed = await readGrid();
    assert.throws(() => verifyWebsiteStandaloneRubricRemoval(before, observed), { code: "website_update_readback_mismatch" });
  }
  for (const [css, cells] of [
    [originalCss + rubricCss, otherMarkup],
    [originalCss, '<div class="fe-block ' + cellClass + '"></div>' + otherMarkup],
    [originalCss + rubricCss + position(cellClass, "2/2/8/8"), rubricMarkup + otherMarkup],
    [originalCss + rubricCss + ` #${blockId} ~ .neighbor { display: none; }`, rubricMarkup + otherMarkup],
    [originalCss + rubricCss.replace(/\{ grid-area: 2\/2\/8\/8; z-index: 1; \}/, "{ grid-area: 2/2/8/8; z-index: 1; & + .neighbor { display: none; } }"), rubricMarkup + otherMarkup],
    [originalCss + rubricCss, rubricMarkup.replace("</p>", "</p><h4>Nahrung</h4><p>Fressen.</p>") + otherMarkup],
    [originalCss + rubricCss, rubricMarkup.replace(`#${blockId} .sqs-html-content`, ".neighbor") + otherMarkup],
    [originalCss + rubricCss, rubricMarkup.replace("border-radius: 0;", "& + .neighbor { display: none; }") + otherMarkup],
    [originalCss + rubricCss, rubricMarkup.replace('class="sqs-block-html"', 'class="sqs-block-html" data-controller="other"') + otherMarkup],
    [originalCss + rubricCss, rubricMarkup.replace('class="sqs-block-content"', 'class="sqs-block-content" id="outside"') + otherMarkup],
    [originalCss + rubricCss, rubricMarkup.replace('class="sqs-block-html"', 'class="sqs-block-html" data-block-scripts="[&quot;https://example.com/other.js&quot;]"') + otherMarkup],
  ]) {
    body = page(css, cells);
    assert.equal((await readGrid()).fluidGrid, null);
  }
});

test("ohne gespeicherte URL wird nur der einzelne Sitemap-Treffer am freigegebenen Artpfad gelesen", async () => {
  const publicSlug = "hippotraguscorrecta", target = url.replace(id, publicSlug), expectedPath = new URL(target).pathname;
  let pages = [{ slug: publicSlug, url: target }, { slug: id, url }], status = "ready", reads = 0, lookups = 0;
  const reader = createPublishedSpeciesPageReader({
    sitemap: { async snapshot({ refresh }) { lookups++; assert.equal(refresh, true); return { status, pages }; } },
    async fetchImpl(address) {
      reads++;
      assert.equal(address, target);
      return directHtml(address, existingHtml.replaceAll(id, publicSlug));
    },
  });
  const result = await reader.observeExistingTarget(id, undefined, { publicSlug, expectedPath, includeRegionOverview: false });
  assert.equal(result.url, target);
  assert.equal(result.collectionId, collectionId);
  assert.equal(reads, 1);
  assert.equal(lookups, 1);
  for (const invalidPath of [undefined, "https://example.test", expectedPath + "?preview=1"]) {
    await assert.rejects(reader.observeExistingTarget(id, undefined, { publicSlug, expectedPath: invalidPath }), { code: "website_identity_changed" });
  }
  await assert.rejects(reader.observeExistingTarget(id, target, { publicSlug, expectedPath: expectedPath.replace("/afrika/", "/island/") }), { code: "website_identity_changed" });
  assert.equal(lookups, 1);
  const other = { slug: publicSlug, url: target.replace("/afrika/", "/island/") };
  pages.push(other);
  await assert.rejects(reader.observeExistingTarget(id, undefined, { publicSlug, expectedPath }), { code: "website_identity_changed" });
  pages = [other];
  await assert.rejects(reader.observeExistingTarget(id, undefined, { publicSlug, expectedPath }), { code: "website_identity_changed" });
  status = "unavailable";
  await assert.rejects(reader.observeExistingTarget(id, undefined, { publicSlug, expectedPath }), { code: "website_page_unavailable" });
  assert.equal(reads, 1);
});

test("eine Squarespace-Lightbox ist nur als eindeutiger Spiegel derselben Galeriepositionen zulässig", async () => {
  const sectionId = "c".repeat(24), secondPhoto = photo.replace("photo.jpg", "second.jpg");
  const tile = (itemId, src) => `<figure class="gallery-grid-item"><div class="gallery-grid-item-wrapper">
    <a href="?itemId=${itemId}" class="gallery-grid-lightbox-link" data-test="gallery-lightbox-link">
    <img src="${src}?format=750w" alt="Tier am Wasser"></a></div></figure>`;
  const slide = (itemId, src) => `<figure class="gallery-lightbox-item" data-slide-url="${itemId}" data-test="gallery-lightbox-item">
    <img data-src="${src}" alt="Tier am Wasser"></figure>`;
  const grid = [tile("erstes", photo), tile("zweites", secondPhoto)];
  const lightbox = [slide("erstes", photo), slide("zweites", secondPhoto)];
  const markup = (tiles, slides, lightboxSection = sectionId) => `<section data-section-id="${sectionId}" data-sqsp-section="gallery">
    <div class="gallery-grid-wrapper">${tiles.join("")}</div>
    <div class="gallery-lightbox-outer-wrapper" data-lightbox="true" data-lightbox-section-id="${lightboxSection}">
    <div class="gallery-lightbox" role="dialog">${slides.join("")}</div></div></section>`;
  let body;
  const reader = createPublishedSpeciesPageReader({ async fetchImpl(address) { return directHtml(address, body); } });
  const settings = { includeRegionOverview: false };
  const edit = async newGallery => {
    body = existingHtml.replace(/<section data-section-id="gallery"[^>]*>[\s\S]*?<\/section>/u, newGallery);
    return reader.observeExistingTarget(id, url, settings);
  };
  const page = await edit(markup(grid, lightbox));
  assert.deepEqual(page.observation.images.map(image => image.source), [photo, secondPhoto]);
  assert.deepEqual(page.nativeGallery, { sectionId, items: [
    { itemId: 'erstes', source: photo }, { itemId: 'zweites', source: secondPhoto },
  ] });
  assert.equal(Object.hasOwn(page, 'nativeGalleryShowCaptions'), false);
  const captionEvidence = `<div class="gallery-grid" data-section-id="${sectionId}" data-controller="GalleryGrid" data-show-captions="true">`;
  const withCaptions = markup(grid, lightbox).replace('<div class="gallery-grid-wrapper">', `${captionEvidence}<div class="gallery-grid-wrapper">`)
    .replace('</div>\n    <div class="gallery-lightbox-outer-wrapper"', '</div></div>\n    <div class="gallery-lightbox-outer-wrapper"');
  const captionMode = await edit(withCaptions);
  assert.equal(captionMode.nativeGalleryShowCaptions, true);
  assert.equal(captionMode.fingerprint, page.fingerprint);
  body = existingHtml;
  assert.equal((await reader.observeExistingTarget(id, url, settings)).nativeGallery, null);
  for (const badMarkup of [markup([...grid, tile("drittes", photo)], lightbox),
    markup(grid, [...lightbox, slide("erstes", photo)]), markup(grid, [slide("falsches", photo), lightbox[1]]),
    markup(grid, lightbox, "d".repeat(24)), markup(grid, [lightbox[0]]), markup(grid, [...lightbox].reverse())]) {
    await assert.rejects(edit(badMarkup), { code: "website_page_incomplete" });
  }
});

test("ungesicherte Blockkennungen oder Richtextformatierung sind kein verlustfreies Schreibziel", async () => {
  let body = existingHtml;
  const reader = createPublishedSpeciesPageReader({ async fetchImpl(address) { return directHtml(address, body); } });
  const settings = { includeRegionOverview: false };
  const original = await reader.observeExistingTarget(id, url, settings);
  for (const replacement of ['<p style="color:red">Einleitung</p>', '<p><strong>Einleitung</strong></p>',
    '<p><a href="https://example.test/first">Einleitung</a></p>', '<p>Einleitung<span hidden>Unsichtbar</span></p>',
    '<p>Einleitung</p><script>"nicht beobachtbar"</script>']) {
    body = existingHtml.replace("<p>Einleitung</p>", replacement);
    const changed = await reader.observeExistingTarget(id, url, settings);
    assert.equal(changed.textBlocks[0].blockId, textBlockId);
    assert.equal(changed.textBlocks[0].observedMarkupSupported, false);
    assert.deepEqual(changed.textBlocks[0].blocks, []);
    assert.notEqual(changed.fingerprint, original.fingerprint);
  }
  body = existingHtml.replace("</body>", `<script id="${textBlockId}">0</script></body>`);
  assert.equal((await reader.observeExistingTarget(id, url, settings)).textBlocks[0].blockId, null);
});

test("die separat beobachtete Regionskachel beeinflusst den Fingerabdruck der Artseite nicht", async () => {
  const regionUrl = url.slice(0, url.lastIndexOf("/"));
  const regionCollection = "b".repeat(24);
  let copyCount = 1;
  let cardTitle = "Text auf der Übersicht";
  let regionMeta = "", headers = {};
  const reader = createPublishedSpeciesPageReader({
    async fetchImpl(address) {
      if (address === url) return directHtml(address, existingHtml);
      assert.equal(address, regionUrl);
      const card = `<li class="list-item"><img class="list-image" data-image="${photo}" data-image-focal-point="0.4,0.7">
        <div class="list-item-content__description"><p>${cardTitle}</p></div>
        <a class="list-item-content__button" href="${url}">Art öffnen</a></li>`;
      return directHtml(address, `<html><head><title>Afrika</title><link rel="canonical" href="${regionUrl}">${regionMeta}</head>
        <body id="collection-${regionCollection}"><main><ul>${card.repeat(copyCount)}</ul></main></body></html>`, { headers });
    },
  });
  const first = await reader.observeExistingTarget(id, url);
  assert.deepEqual(first.regionOverview, { url: regionUrl, collectionId: regionCollection, imageId: first.observation.images[0].id,
    x: 0.4, y: 0.7, text: cardTitle });
  cardTitle = "Weitere Infos";
  const next = await reader.observeExistingTarget(id, url);
  assert.equal(next.regionOverview.text, cardTitle);
  assert.equal(next.fingerprint, first.fingerprint);
  copyCount = 2;
  const ambiguous = await reader.observeExistingTarget(id, url);
  assert.equal(ambiguous.regionOverview, null);
  assert.equal(ambiguous.fingerprint, first.fingerprint);
  copyCount = 1;
  headers = { "X-Robots-Tag": "noindex" };
  assert.equal((await reader.observeExistingTarget(id, url)).regionOverview, null);
  headers = {};
  regionMeta = '<meta name="robots" content="noindex">';
  assert.equal((await reader.observeExistingTarget(id, url)).regionOverview, null);
});

test("WebP für die Website-Übernahme behält Bilddaten und entfernt nur den EXIF-Block", () => {
  const chunk = (id, data) => {
    const result = Buffer.alloc(8 + data.length + data.length % 2);
    result.write(id, 0, "ascii");
    result.writeUInt32LE(data.length, 4);
    data.copy(result, 8);
    return result;
  };
  const flags = Buffer.alloc(10);
  flags[0] = 0x08;
  const frame = chunk("VP8 ", Buffer.from("Bilddaten"));
  const exif = chunk("EXIF", Buffer.from("Ungültiger Eintrag"));
  const bytes = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP"), chunk("VP8X", flags), frame, exif]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  const cleaned = withoutWebsiteWebpExif(bytes);
  assert.equal(cleaned.length + exif.length, bytes.length);
  assert.equal(cleaned.readUInt32LE(4), cleaned.length - 8);
  assert.equal(cleaned[20], 0);
  assert.deepEqual(cleaned.subarray(30), frame);
  assert.equal(bytes[20], 0x08);
  assert.equal(withoutWebsiteWebpExif(bytes.subarray(0, -1)), null);
  assert.equal(withoutWebsiteWebpExif(cleaned), null);
});

test("ältere Squarespace-Regionskachel wird anhand des exakten Artlinks eingelesen", async () => {
  const region = "https://www.fnwildlifetravel.de/wildlife/afrika";
  const row = `<li class="list-item"><img class="list-image" data-image="${photo}" data-image-focal-point="0.4,0.7">
    <div class="list-item-content__description"><p>Kurztext aus der bestehenden Übersicht</p></div>
    <a class="list-item-content__button" href="/wildlife/afrika/${id}">Weitere Informationen</a></li>`;
  let list = row, headers = {}, regionCollection = "b".repeat(24);
  const reader = createPublishedSpeciesPageReader({
    sitemap: { async snapshot() { return { status: "ready", pages: [{ slug: id, url }] }; } },
    async fetchImpl(value) {
      if (value === url) return directHtml(value, existingHtml.replace(/<div hidden data-fn-region-card[\s\S]+?<\/div>/, ""));
      assert.equal(value, region);
      return directHtml(value, `<html><head><title>Afrika</title><link rel="canonical" href="${region}"></head>
        <body id="collection-${regionCollection}"><main><ul>${list}</ul></main></body></html>`, { headers });
    },
  });
  const page = await reader.observe(id);
  assert.deepEqual(page.presentation.overview, { imageId: page.images[0].id, x: 0.4, y: 0.7, text: "Kurztext aus der bestehenden Übersicht" });
  assert.equal(page.warnings.length, 0);
  list = row.replace("</p></div>", "</p><p>Ein zweiter Absatz.</p></div>");
  assert.equal((await reader.observe(id)).presentation.overview.text, "Kurztext aus der bestehenden Übersicht\n\nEin zweiter Absatz.");
  list = row + row;
  const ambiguous = await reader.observe(id);
  assert.equal(ambiguous.presentation.overview, null);
  assert.equal(ambiguous.warnings.length, 1);
  list = row;
  headers = { "X-Robots-Tag": "noindex" };
  assert.equal((await reader.observe(id)).presentation.overview, null);
  headers = {};
  regionCollection = collectionId;
  assert.equal((await reader.observe(id)).presentation.overview, null);
});
