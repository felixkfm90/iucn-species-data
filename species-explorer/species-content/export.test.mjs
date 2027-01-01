import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir, assertTestTempPath, closeEmptyTestTempSession } from "../../scripts/test-temp.mjs";
import { parseWebsiteEditorialPage, canonicalWebsiteImageSource } from "../website-alt-parser.mjs";
import { buildSpeciesContent, readSpeciesMedia, exportSpeciesCatalog, createSpeciesImportPlan, selectSpeciesPageUrls } from "./export.mjs";
import { captureSpeciesPages } from "./capture.mjs";
import { validateSpeciesSnapshot } from "./validate.mjs";
import { buildCatalog } from "../shared-project/catalog.mjs";
import { buildPublicCatalogRelease, confirmPublicCatalogDiscovery, discoverPublicCatalogSources, fetchPublicCatalogSource, readPublicCatalogBaseline,
  readPublicCatalogOverviewTexts, selectPublicCatalogSpecies, verifyPublicCatalogCandidate } from "../../mobile/tool/stage-public-catalog.mjs";
import { verifyRegionalWebsiteSpecies } from "../website-regional-species.mjs";
import { validatePublicAppCatalog } from "./public-app-catalog.mjs";
import { BUNDLED_SPECIES_SOURCE } from "./bundled.mjs";
import { validatePublicSpeciesAliases, verifyWebsiteSpeciesAlias } from "./public-identity.mjs";

const fixtures = new URL("./fixtures/", import.meta.url);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const record = (slug = "fixtureowl") => ({ URLSlug: slug, "Wissenschaftlicher Name": "Strix fixture", "Deutscher Name": "Testkauz",
  "Größe": "12-14 cm", "Gewicht": "30 g", "Lebenserwartung": "4 Jahre", "Status": "LC", "Trend": "Stabil",
  Kingdom: "Animalia", Genus: "Strix", Species: "fixture" });
const localMedia = () => ({ media: { portrait: { id: "fixture:portrait", url: "https://felixkfm90.github.io/iucn-species-data/species-assets/Testkauz/portrait.webp" },
  map: { id: "fixture:map", url: "https://felixkfm90.github.io/iucn-species-data/species-assets/Testkauz/map.jpg" }, sounds: [], gallery: [] }, files: [], issues: [] });
const html = '<main><div class="sqs-block-html" id="heading"><h3>Testkauz</h3><h4>Allgemein</h4></div><div class="sqs-block-html" id="body"><h4>Lebensraum</h4><p>Erster Absatz.</p><p>Zweiter Absatz mit <strong>Hervorhebung</strong>.</p><ul><li>Ein Listenpunkt</li></ul><h4>Verbreitungskarte</h4></div></main>';
const pageUrl = "https://www.fnwildlifetravel.de/wildlife/heimische-tierwelt/fixtureowl";
const baselineFor = (catalog, source = "published") => ({ source, sha256: digest(`${JSON.stringify(catalog)}\n`), catalog });

test("eine umbenannte Art behält ihre installierte Katalogkennung und lädt den neuen Medienpfad", async () => {
  const slug = "strixcorrecta", newUrl = pageUrl.replace("fixtureowl", slug);
  const source = { ...record(slug), Species: "correcta", "Wissenschaftlicher Name": "Strix correcta", "Deutscher Name": "Waldkauz" };
  const media = localMedia();
  for (const [role, contents] of [["portrait", "portrait"], ["map", "map"]]) {
    const asset = media.media[role];
    asset.id = `${slug}:${role}`;
    asset.url = asset.url.replace("Testkauz", "Waldkauz");
    Object.assign(asset, { sha256: digest(contents), bytes: contents.length, mimeType: role === "map" ? "image/jpeg" : "image/webp" });
  }
  const withCanonical = url => `<!doctype html><html><head><title>Waldkauz</title><link rel="canonical" href="${url}"></head><body>${html}</body></html>`;
  const canonical = withCanonical(newUrl);
  const result = buildSpeciesContent({ record: source, pageUrl: newUrl, html: canonical, localMedia: media });
  const catalog = buildCatalog({ revision: "candidate", generatedAt: "2026-11-19T18:00:00.000Z", species: [result.data] });
  const old = { ...result.data, id: "fixtureowl", commonName: "Testkauz", websiteUrl: pageUrl };
  const baseline = baselineFor({ ...catalog, generatedAt: "2026-11-18T18:00:00.000Z", species: [old] });
  const aliases = validatePublicSpeciesAliases({ version: 1, species: {
    fixtureowl: { slug, aliases: ["strixformer"], url: newUrl, catalogUrl: pageUrl },
  } });
  assert.equal(selectPublicCatalogSpecies([source], [{ url: newUrl }], baseline.catalog, aliases).selected.get(slug), newUrl);
  assert.throws(() => selectPublicCatalogSpecies([source], [{ url: newUrl }], baseline.catalog), /previous-public-species-missing-from-data/);
  assert.throws(() => selectPublicCatalogSpecies([source, record()], [{ url: newUrl }, { url: pageUrl }], baseline.catalog, aliases),
    /public-species-alias-source-mismatch/);
  const checks = [];
  const options = { snapshot: { complete: true, catalog, results: [{ slug, evidence: result.evidence }] },
    speciesData: [source], mediaRegistry: {}, baseline, publicAliases: aliases, verifyMedia: item => { checks.push(item.url); } };
  const wrongCanonical = withCanonical(pageUrl);
  const unbound = buildSpeciesContent({ record: source, pageUrl: newUrl, html: wrongCanonical, localMedia: media });
  await assert.rejects(buildPublicCatalogRelease({ ...options,
    snapshot: { ...options.snapshot, results: [{ slug, evidence: unbound.evidence }] }, pages: new Map([[slug, { url: newUrl, html: wrongCanonical }]]) }),
    /bestätigt ihre öffentliche Adresse nicht/);
  const release = await buildPublicCatalogRelease({ ...options, pages: new Map([[slug, { url: newUrl, html: canonical }]]) });
  const [published] = JSON.parse(release.bytes).species;
  assert.deepEqual(release.decision.addedSpecies, []);
  assert.deepEqual(release.decision.changedSpecies, ["fixtureowl"]);
  assert.equal(published.id, "fixtureowl");
  assert.equal(published.websiteUrl, pageUrl);
  assert.equal(published.media.map.id, "fixtureowl:map");
  assert.match(published.media.map.url, /Waldkauz/);
  assert.equal(checks.length, 2);
});

test("das Artadressenregister verweigert fremde Ziele, Namenskollisionen und indirekte Weiterleitungen", async () => {
  const url = pageUrl.replace("fixtureowl", "strixcorrecta");
  const entry = { slug: "strixcorrecta", aliases: [], url, catalogUrl: pageUrl };
  const aliases = species => validatePublicSpeciesAliases({ version: 1, species });
  assert.deepEqual(aliases({ fixtureowl: entry }).species.fixtureowl, entry);
  assert.throws(() => aliases({ fixtureowl: { ...entry, url: url.replace("www.fnwildlifetravel.de", "example.invalid") } }), /FN-Art/);
  assert.throws(() => aliases({ fixtureowl: { ...entry, aliases: ["strixcorrecta"] } }), /Kennungen/);
  assert.throws(() => aliases({ fixtureowl: { ...entry, aliases: ["another"] },
    another: { ...entry, catalogUrl: pageUrl.replace("fixtureowl", "another") } }), /mehreren Arten/);
  const result = (status, location) => verifyWebsiteSpeciesAlias(entry, { fetchImpl: async (address, options) => {
    assert.equal(address, pageUrl);
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    return new Response(null, { status, headers: { location } });
  } });
  assert.equal(await result(301, new URL(url).pathname), true);
  assert.equal(await result(302, url), false);
  assert.equal(await result(308, pageUrl.replace("fixtureowl", "intermediate")), false);
  assert.equal(await result(301, url.replace("www.fnwildlifetravel.de", "example.invalid")), false);
});

const publicWebsite = "https://www.fnwildlifetravel.de";
const africa = `${publicWebsite}/wildlife/afrika`;
const lion = `${africa}/pantheraleo`;
const sable = `${africa}/hippotragusniger`;
const regionalSitemap = [{ url: pageUrl }, { url: sable }];
const pageHtml = (canonical, body, head = "") => `<!doctype html><html><head><title>Öffentliche Seite</title>
  <link rel="canonical" href="${canonical}">${head}</head><body>${body}</body></html>`;
const regionalCard = (target, cardAttributes = "") => `<li class="list-item" ${cardAttributes}>
  <img class="list-image" src="https://images.squarespace-cdn.com/content/v1/fixture/photo.jpg" data-image-focal-point="0.5,0.5">
  <div class="list-item-content__description"><p>Die Art vorgestellt.</p></div>
  <a class="list-item-content__button" href="${target}">Steckbrief</a></li>`;
const regionHtml = (canonical, cards) => pageHtml(canonical, `<main><ul>${cards}</ul></main>`);
const htmlResponse = (body, headers = {}) => new Response(body, { headers: { "content-type": "text/html", ...headers } });

function regionalWebsite(overrides = {}) {
  const local = new URL(".", pageUrl).href.slice(0, -1);
  const routes = {
    [`${publicWebsite}/robots.txt`]: () => new Response("User-agent: *\nDisallow: /*?format=json\n"),
    [local]: () => htmlResponse(regionHtml(local, "")),
    [africa]: () => htmlResponse(regionHtml(africa, regionalCard("/wildlife/afrika/pantheraleo"))),
    [pageUrl]: () => htmlResponse(pageHtml(pageUrl, html)),
    [sable]: () => htmlResponse(pageHtml(sable, html)),
    [lion]: () => htmlResponse(pageHtml(lion, html)),
    ...overrides,
  };
  const requests = [];
  return { requests, fetchImpl: async (url, options) => {
    requests.push(String(url));
    assert.equal(options.credentials, "omit");
    return routes[url]?.() ?? new Response(null, { status: 404 });
  } };
}

test("Öffentliche Katalogübersicht bindet sichtbare Absätze und erzeugte Kacheln an die richtige Art", async () => {
  const newSlug = "erzeugteart", generated = `${africa}/${newSlug}`;
  const invalid = `${africa}/falscheart`;
  const photo = "https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/abcdef01-abcd-abcd-abcd-abcdef012345/fixture.jpg";
  const generatedHtml = url => pageHtml(url, `<main id="page"><div data-fn-art-gallery="1">
    <figure data-fn-position="1"><img src="${photo}" alt="Porträt"></figure></div>
    <div hidden data-fn-region-card="1" data-region="/wildlife/afrika" data-species-path="/wildlife/afrika/${newSlug}"
      data-title="Erzeugte Art" data-image-index="0" data-focus-x="0.5" data-focus-y="0.3">Neue Art &amp; Ort.\n\nZweiter Absatz.</div></main>`);
  const summary = "<p>Sichtbarer <strong>Satz</strong>.</p><p hidden>Entwurf</p><p>Weitere <span aria-hidden=\"true\">geheime </span>Angaben &amp; Text.</p>";
  const native = regionalCard(lion).replace("<p>Die Art vorgestellt.</p>", summary);
  const wrong = regionalCard(sable).replace("<p>Die Art vorgestellt.</p>", "");
  const site = regionalWebsite({ [africa]: () => htmlResponse(regionHtml(africa, native + wrong)) });
  const pages = new Map([["pantheraleo", { url: lion }], ["hippotragusniger", { url: sable }],
    [newSlug, { url: generated, html: generatedHtml(generated) }], ["falscheart", { url: invalid, html: generatedHtml(invalid) }]]);
  assert.deepEqual(await readPublicCatalogOverviewTexts(pages, site), new Map([
    ["pantheraleo", "Sichtbarer Satz.\n\nWeitere Angaben & Text."], ["hippotragusniger", ""], [newSlug, "Neue Art & Ort.\n\nZweiter Absatz."],
  ]));
  assert.deepEqual(site.requests, [africa]);
  const ambiguous = regionalWebsite({ [africa]: () => htmlResponse(regionHtml(africa, native + native)) });
  assert.equal((await readPublicCatalogOverviewTexts(pages, ambiguous)).has("pantheraleo"), false);
  const restricted = regionalWebsite({ [africa]: () => htmlResponse(regionHtml(africa, native), { "x-robots-tag": "noindex" }) });
  assert.equal((await readPublicCatalogOverviewTexts(pages, restricted)).size, 0);
});

test("öffentliche Artkachel bestätigt einen neuen Steckbrief und erhält seinen bisherigen Link im nächsten Kataloglauf", async () => {
  const speciesData = [record(), record("hippotragusniger"), record("pantheraleo"), record("entwurf")];
  const previous = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }] };
  const site = regionalWebsite();
  const primary = selectPublicCatalogSpecies(speciesData, regionalSitemap, previous);
  assert.deepEqual(primary.pending, ["entwurf", "pantheraleo"]);
  const result = await discoverPublicCatalogSources(speciesData, regionalSitemap, previous, undefined, site);
  assert.deepEqual([...result.selected], [["fixtureowl", pageUrl], ["hippotragusniger", sable], ["pantheraleo", lion]]);
  assert.deepEqual(result.pending, ["entwurf"]);
  assert.equal(result.regional.get("pantheraleo").overviewUrl, africa);
  assert.equal(result.regional.get("pantheraleo").sha256, digest(pageHtml(lion, html)));
  assert.deepEqual(new Set(site.requests), new Set([`${publicWebsite}/robots.txt`, new URL(".", pageUrl).href.slice(0, -1), africa, lion, pageUrl, sable]));

  const nowKnown = { species: [...previous.species, { id: "pantheraleo", websiteUrl: lion }] };
  const followup = await discoverPublicCatalogSources(speciesData, regionalSitemap, nowKnown, undefined, site);
  assert.equal(followup.selected.get("pantheraleo"), lion);
  const differentAddress = { species: [...previous.species, { id: "pantheraleo", websiteUrl: lion.replace("afrika", "europa") }] };
  await assert.rejects(discoverPublicCatalogSources(speciesData, regionalSitemap, differentAddress, undefined, site), /missing-species-page/);
  const removed = regionalWebsite({ [africa]: () => htmlResponse(regionHtml(africa, "")) });
  await assert.rejects(discoverPublicCatalogSources(speciesData, regionalSitemap, nowKnown, undefined, removed), /missing-species-page/);
  const removedFromData = speciesData.filter(row => row.URLSlug !== "pantheraleo");
  await assert.rejects(discoverPublicCatalogSources(removedFromData, regionalSitemap, nowKnown, undefined, site), /previous-public-species-missing-from-data/);
});

test("erneuter Katalogabruf bestätigt einen zeitweise fehlenden bisherigen Steckbrief mit frischen Quellen", async () => {
  const prior = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }, { id: "pantheraleo", websiteUrl: lion }] };
  const site = regionalWebsite({ [africa]: () => htmlResponse(regionHtml(africa, "")) });
  const calls = [], warning = [], delays = [];
  const result = await confirmPublicCatalogDiscovery([record(), record("pantheraleo"), record("entwurf")], prior, undefined, {
    fetchImpl: site.fetchImpl,
    readSitemap: async ({ refresh }) => {
      calls.push(refresh);
      return { status: "ready", pages: refresh ? [...regionalSitemap, { url: lion }] : regionalSitemap };
    },
    pause: async delay => { delays.push(delay); }, warn: line => { warning.push(line); },
  });
  assert.deepEqual(calls, [false, true]);
  assert.deepEqual(delays, [2_000]);
  assert.deepEqual(result.pending, ["entwurf"]);
  assert.equal(result.pages.get("pantheraleo").url, lion);
  assert.match(warning[0], /pantheraleo/);
  assert.equal(site.requests.filter(url => url === `${publicWebsite}/robots.txt`).length, 2);
});

test("erneuter Katalogabruf lässt einen dauerhaft fehlenden oder nicht öffentlichen Steckbrief blockierend", async () => {
  const prior = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }, { id: "pantheraleo", websiteUrl: lion }] };
  const site = regionalWebsite({ [lion]: () => htmlResponse(pageHtml(lion, html, '<meta name="robots" content="noindex">')) });
  const calls = [];
  await assert.rejects(confirmPublicCatalogDiscovery([record(), record("pantheraleo")], prior, undefined, {
    fetchImpl: site.fetchImpl,
    readSitemap: async ({ refresh }) => {
      calls.push(refresh);
      return { status: "ready", pages: [...regionalSitemap, { url: lion }] };
    },
    pause: async () => {}, warn: () => {},
  }), /missing-species-page/);
  assert.deepEqual(calls, [false, true]);
  assert.equal(site.requests.filter(url => url === lion).length, 2);
});

test("fehlende Grunddaten und nur neue Entwürfe lösen keine Wiederholung der Katalogprüfung aus", async () => {
  const previous = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }, { id: "pantheraleo", websiteUrl: lion }] };
  const site = regionalWebsite();
  const calls = [];
  const options = {
    fetchImpl: site.fetchImpl,
    readSitemap: async ({ refresh }) => {
      calls.push(refresh);
      return { status: "ready", pages: regionalSitemap };
    },
    pause: async () => assert.fail("Unzulässige Wiederholung"), warn: () => assert.fail("Unzulässige Warnung"),
  };
  await assert.rejects(confirmPublicCatalogDiscovery([record()], previous, undefined, options), /previous-public-species-missing-from-data/);
  const result = await confirmPublicCatalogDiscovery([record(), record("entwurf")], { species: [previous.species[0]] }, undefined, options);
  assert.deepEqual(result.pending, ["entwurf"]);
  assert.deepEqual(calls, [false, false]);
});

test("mehrdeutige Artadressen lösen keine Wiederholung der Katalogprüfung aus", async () => {
  const prior = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }, { id: "pantheraleo", websiteUrl: lion }] };
  const alternate = lion.replace("/afrika/", "/heimische-tierwelt/");
  const calls = [];
  await assert.rejects(confirmPublicCatalogDiscovery([record(), record("pantheraleo")], prior, undefined, {
    fetchImpl: regionalWebsite().fetchImpl,
    readSitemap: async ({ refresh }) => {
      calls.push(refresh);
      return { status: "ready", pages: [{ url: pageUrl }, { url: lion }, { url: alternate }] };
    },
    pause: async () => assert.fail("Unzulässige Wiederholung"), warn: () => assert.fail("Unzulässige Warnung"),
  }), /ambiguous-species-page/);
  assert.deepEqual(calls, [false]);
});

test("regional fallback verifies 36 prior species absent from an incomplete sitemap", async () => {
  const ids = Array.from({ length: 36 }, (_, i) => `fixturebird${i + 1}`);
  const details = ids.map(id => `${africa}/${id}`);
  const cards = [sable, ...details].map(url => regionalCard(new URL(url).pathname)).join("");
  const speciesData = [record(), record("hippotragusniger"), ...ids.map(id => record(id))];
  const previous = { species: ids.map((id, i) => ({ id, websiteUrl: details[i] })) };
  const routes = Object.fromEntries(details.map(url => [url, () => htmlResponse(pageHtml(url, html))]));
  const site = regionalWebsite({ ...routes, [africa]: () => htmlResponse(regionHtml(africa, cards)) });
  const incompleteSitemap = [{ url: pageUrl }];
  const result = await discoverPublicCatalogSources(speciesData, incompleteSitemap, previous, undefined, site);
  assert.equal(result.selected.size, 38);
  assert.equal(result.regional.size, 37);
  assert.deepEqual(result.pending, []);
  assert.equal(site.requests.filter(url => url === africa).length, 1);
  assert.equal(site.requests.filter(url => url === `${publicWebsite}/robots.txt`).length, 1);
  assert.equal(new Set(site.requests.filter(url => details.includes(url))).size, 36);

  const missing = regionalWebsite({ ...routes, [africa]: () => htmlResponse(regionHtml(africa, cards)),
    [details.at(-1)]: () => new Response(null, { status: 404 }) });
  await assert.rejects(discoverPublicCatalogSources(speciesData, incompleteSitemap, previous, undefined, missing),
    /fixturebird36/);
});

test("Ein Sitemap-Eintrag kommt erst mit bestätigter öffentlicher Artseite in den Katalog", async () => {
  const speciesData = [record(), record("hippotragusniger"), record("pantheraleo")];
  const sitemap = [...regionalSitemap, { url: lion }];
  const previous = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }] };
  const changedHtml = pageHtml(pageUrl, html.replace("Erster Absatz.", "Aktualisierter Absatz."));
  const unconfirmed = [
    () => new Response(null, { status: 302, headers: { location: lion } }),
    () => new Response(null, { status: 401 }),
    () => htmlResponse(pageHtml(lion, html), { "www-authenticate": 'Basic realm="Privat"' }),
    () => htmlResponse(pageHtml(lion, '<main><form action="/login"><input type="password"></form></main>')),
    () => htmlResponse(pageHtml(sable, html)),
    () => htmlResponse(pageHtml(lion, html, '<meta name="robots" content="noindex,follow">')),
    () => htmlResponse(pageHtml(lion, html), { "x-robots-tag": "googlebot: noindex" }),
    () => htmlResponse(pageHtml(lion, '<main><h1>Leere Seite</h1></main>')),
  ];
  for (const response of unconfirmed) {
    const site = regionalWebsite({ [pageUrl]: () => htmlResponse(changedHtml), [lion]: response });
    const result = await discoverPublicCatalogSources(speciesData, sitemap, previous, undefined, site);
    assert.deepEqual(result.pending, ["pantheraleo"]);
    assert.deepEqual([...result.selected], [["fixtureowl", pageUrl], ["hippotragusniger", sable]]);
    assert.equal(result.pages.get("fixtureowl").sha256, digest(changedHtml));
    assert.ok(result.pages.has("hippotragusniger") && !result.pages.has("pantheraleo"));
  }
  const site = regionalWebsite();
  const result = await discoverPublicCatalogSources(speciesData, sitemap, previous, undefined, {
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, "manual");
      assert.equal(options.headers["Cache-Control"], "no-cache");
      return site.fetchImpl(url, options);
    },
  });
  assert.deepEqual(result.pending, []);
  assert.equal(result.pages.get("pantheraleo").url, lion);
  assert.equal(site.requests.filter(url => url === lion).length, 1);
});

test("Unbestätigte bisherige Artseiten und registrierte Adresswechsel halten den Kataloglauf an", async () => {
  const speciesData = [record(), record("pantheraleo")];
  const sitemap = [{ url: pageUrl }, { url: lion }];
  const previous = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }, { id: "pantheraleo", websiteUrl: lion }] };
  const site = regionalWebsite({ [lion]: () => new Response(null, { status: 404 }) });
  await assert.rejects(discoverPublicCatalogSources(speciesData, sitemap, previous, undefined, site), /missing-species-page/);

  const oldUrl = lion.replace("pantheraleo", "old-lion");
  const old = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }, { id: "old-lion", websiteUrl: oldUrl }] };
  const aliases = validatePublicSpeciesAliases({ version: 1, species: {
    "old-lion": { slug: "pantheraleo", aliases: [], catalogUrl: oldUrl, url: lion },
  } });
  await assert.rejects(discoverPublicCatalogSources(speciesData, sitemap, old, aliases, site), /public-species-alias-source-mismatch/);
});

test("bloße Links, versteckte Kacheln und widersprüchliche regionale Artzuordnungen zählen nicht", async () => {
  const cases = [
    pageHtml(africa, `<script>const external = "${lion}";</script><main><a href="${lion}">Gewöhnlicher Link</a></main>
      <footer>${regionalCard(lion)}</footer>`),
    regionHtml(africa, regionalCard(lion, "hidden") + regionalCard(lion, 'aria-hidden="true"') + regionalCard(lion, 'style="display: none"')),
    regionHtml(africa, regionalCard("https://example.invalid/wildlife/afrika/pantheraleo")),
    regionHtml(africa, regionalCard(lion) + regionalCard(lion)),
    regionHtml(`${publicWebsite}/wildlife/europa`, regionalCard(lion)),
  ];
  const local = new URL(".", pageUrl).href.slice(0, -1);
  for (const [index, body] of cases.entries()) {
    const site = regionalWebsite({ [africa]: () => htmlResponse(body) });
    assert.equal((await verifyRegionalWebsiteSpecies(regionalSitemap, ["pantheraleo"], site)).size, 0, `Gegenprobe ${index}`);
    assert.ok(!site.requests.includes(lion), `Gegenprobe ${index}`);
  }
  const secondLion = `${local}/pantheraleo`;
  const duplicate = regionalWebsite({ [local]: () => htmlResponse(regionHtml(local, regionalCard(secondLion))) });
  assert.equal((await verifyRegionalWebsiteSpecies(regionalSitemap, ["pantheraleo"], duplicate)).size, 0);
  assert.ok(!duplicate.requests.includes(lion) && !duplicate.requests.includes(secondLion));
});

test("nicht indexierbare Seiten, Weiterleitungen und leere Platzhalter bestätigen keine Artkachel", async () => {
  const responses = [
    () => new Response(null, { status: 302, headers: { location: lion } }),
    () => htmlResponse(pageHtml(`${africa}/namensvetter`, html)),
    () => htmlResponse(pageHtml(lion, html, '<meta name="robots" content="noindex,follow">')),
    () => htmlResponse(pageHtml(lion, html, '<meta name="Googlebot-News" content="NONE">')),
    () => htmlResponse(pageHtml(lion, html), { "x-robots-tag": "googlebot: noindex" }),
    () => htmlResponse(pageHtml(lion, '<main><form><input type="password"></form></main>')),
    () => htmlResponse(pageHtml(lion, '<main><h1>Leere Seite</h1></main>')),
  ];
  for (const [index, response] of responses.entries()) {
    const site = regionalWebsite({ [lion]: response });
    assert.equal((await verifyRegionalWebsiteSpecies(regionalSitemap, ["pantheraleo"], site)).size, 0, `Gegenprobe ${index}`);
    assert.ok(site.requests.includes(lion));
  }
  const blocked = regionalWebsite({ [`${publicWebsite}/robots.txt`]: () => new Response("User-agent: *\nDisallow: /wildlife/*/pantheraleo$\n") });
  assert.equal((await verifyRegionalWebsiteSpecies(regionalSitemap, ["pantheraleo"], blocked)).size, 0);
  assert.ok(!blocked.requests.includes(lion));
  const hiddenOverview = regionalWebsite({
    [africa]: () => htmlResponse(pageHtml(africa, `<main><ul>${regionalCard(lion)}</ul></main>`, '<meta name="robots" content="noindex">')),
  });
  assert.equal((await verifyRegionalWebsiteSpecies(regionalSitemap, ["pantheraleo"], hiddenOverview)).size, 0);
  assert.ok(!hiddenOverview.requests.includes(lion));
});

test("structured general values, full species rank and every editorial heading/paragraph/list are preserved", () => {
  const result = buildSpeciesContent({ record: record(), pageUrl, html, localMedia: localMedia() });
  assert.equal(result.complete, true);
  assert.equal(result.data.taxonomy.find((entry) => entry.rank === "species").name, "Strix fixture");
  assert.match(result.data.sections.find((entry) => entry.title === "Allgemein").text, /Größe: 12-14 cm/);
  assert.deepEqual(result.data.sections.map((entry) => entry.title), ["Testkauz", "Allgemein", "Lebensraum", "Verbreitungskarte"]);
  assert.equal(result.data.sections[2].text, "Erster Absatz.\n\nZweiter Absatz mit Hervorhebung.\n\n• Ein Listenpunkt");
  assert.equal(result.data.sections[0].intentionallyEmpty, true);
  assert.equal(result.data.sections[3].intentionallyEmpty, true);
  assert.deepEqual(result.data.media.sounds, []);
  assert.equal(result.evidence.soundState, "no-existing-recording");
});

test("unassigned text and unknown empty sections stay explicitly incomplete and prevent an import proposal", () => {
  const result = buildSpeciesContent({ record: record(), pageUrl,
    html: '<main><div class="sqs-block-html" id="unassigned"><h4>Fachthema</h4><span>Nicht als Absatz erfasster Text</span><h4>Offene Rubrik</h4></div></main>', localMedia: localMedia() });
  assert.equal(result.complete, false);
  assert.ok(result.issues.some((entry) => entry.code === "unassigned-editorial-text"));
  assert.ok(result.issues.some((entry) => entry.code === "empty-editorial-section"));
  assert.throws(() => createSpeciesImportPlan({ complete: false, catalog: { species: [result.data] }, speciesCount: 1 }));
});

test("App-Freigabe bindet jedes Spektrogramm an die veröffentlichte Tonaufnahme und seine exakten Bytes", async () => {
  const source = record();
  const media = localMedia();
  const soundSha256 = digest("sound"), spectrogramSha256 = digest("spectrum");
  Object.assign(media.media.portrait, { sha256: digest("portrait"), bytes: 8, mimeType: "image/webp" });
  Object.assign(media.media.map, { sha256: digest("map"), bytes: 3, mimeType: "image/jpeg" });
  media.media.sounds.push({ id: "fixture:sound", url: media.media.portrait.url.replace("portrait.webp", "sound.mp3"),
    sha256: soundSha256, bytes: 5, mimeType: "audio/mpeg" });
  media.files.push({ path: "Testkauz/spectrogram.webp", role: "derived-spectrogram-not-in-v1-media-schema",
    bytes: 8, sha256: spectrogramSha256 }, { path: "Testkauz/credits.json", bytes: 2, sha256: digest("{}") });
  const result = buildSpeciesContent({ record: source, pageUrl, html, localMedia: media });
  const catalog = buildCatalog({ revision: "a".repeat(64), generatedAt: "2026-11-12T12:00:00.000Z", species: [result.data] });
  const { speciesData, pending } = selectPublicCatalogSpecies([source, record("noch-ohne-artseite")], [{ url: pageUrl }], catalog);
  assert.deepEqual(pending, ["noch-ohne-artseite"]);
  const verified = [];
  const binding = { stale: false, soundSha256, spectrogramSha256 };
  const options = { snapshot: { complete: true, catalog, results: [{ slug: source.URLSlug, evidence: result.evidence }] },
    speciesData, pages: new Map([[source.URLSlug, { url: pageUrl, html }]]),
    mediaRegistry: { assets: { Testkauz: { spectrogram: binding } } }, async verifyMedia(item) { verified.push(item.id); } };
  const staged = await buildPublicCatalogRelease(options);
  const expectedMedia = ["fixture:map", "fixture:portrait", "fixture:sound", "fixtureowl:credits.json", "fixtureowl:spectrogram"];
  assert.deepEqual(verified.sort(), expectedMedia);
  const emitted = JSON.parse(staged.bytes);
  assert.equal(emitted.species[0].media.spectrogram.sha256, spectrogramSha256);
  assert.equal(emitted.species[0].media.spectrogram.url, media.media.portrait.url.replace("portrait.webp", "spectrogram.webp"));
  assert.equal(staged.manifest.catalogSha256, digest(staged.bytes));
  assert.equal(staged.manifest.revision, emitted.revision);
  const previousSpecies = [Object.fromEntries(Object.entries(emitted.species[0]).reverse())];
  const previous = { ...emitted, species: previousSpecies, revision: digest(`${JSON.stringify(previousSpecies)}\n`),
    generatedAt: "2026-11-11T12:00:00.000Z" };
  const baseline = baselineFor(previous);
  const expectedDecision = { status: "unchanged", addedSpecies: [], changedSpecies: [], baseline: {
    source: "published", sha256: baseline.sha256, revision: previous.revision, generatedAt: previous.generatedAt, speciesCount: 1 } };
  verified.length = 0;
  const unchanged = await buildPublicCatalogRelease({ ...options, baseline });
  assert.deepEqual(verified.sort(), expectedMedia);
  assert.deepEqual(unchanged.decision, expectedDecision);
  assert.equal(unchanged.bytes, null);
  assert.equal(unchanged.manifest, null);
  const overviewText = "Kurztext.\n\nZweiter Absatz.";
  const overview = await buildPublicCatalogRelease({ ...options, baseline, overviewTexts: new Map([[source.URLSlug, overviewText]]) });
  const overviewCatalog = JSON.parse(overview.bytes);
  assert.equal(overviewCatalog.species[0].overviewText, overviewText);
  assert.deepEqual(overview.decision.changedSpecies, [source.URLSlug]);
  const overviewBaseline = baselineFor({ ...overviewCatalog, generatedAt: previous.generatedAt });
  const readInterrupted = await buildPublicCatalogRelease({ ...options, baseline: overviewBaseline });
  assert.equal(readInterrupted.decision.status, "unchanged");
  const removed = await buildPublicCatalogRelease({ ...options, baseline: overviewBaseline,
    overviewTexts: new Map([[source.URLSlug, ""]]) });
  assert.equal(JSON.parse(removed.bytes).species[0].overviewText, undefined);
  const invalid = await Promise.allSettled(["zu lang ".repeat(300), "Unsichtbar\u000b"].map(text =>
    buildPublicCatalogRelease({ ...options, baseline, overviewTexts: new Map([[source.URLSlug, text]]) })));
  assert.ok(invalid.every(item => item.status === "rejected" && /ungültiger Art-Übersichtstext/.test(item.reason.message)));
  verified.length = 0;
  const scheduled = await buildPublicCatalogRelease({ ...options, baseline, verifyUnchangedMedia: false });
  assert.deepEqual(scheduled.decision, expectedDecision);
  assert.equal(scheduled.parity.sourcePagesChecked, 1);
  assert.equal(scheduled.publishedMediaChecked, 4);
  assert.deepEqual(verified.sort(), expectedMedia);
  const bundled = await buildPublicCatalogRelease({ ...options, baseline: baselineFor(previous, "bundled") });
  assert.deepEqual(bundled.decision, { ...expectedDecision, status: "candidate",
    baseline: { ...expectedDecision.baseline, source: "bundled" } });
  assert.equal(bundled.manifest.catalogSha256, staged.manifest.catalogSha256);

  const firstCommit = "a".repeat(40), laterCommit = "b".repeat(40), pinnedRequests = [];
  const pinOptions = { ...options, async verifyMedia(item) { if (item.pinned) pinnedRequests.push(item.url); } };
  const firstPin = await buildPublicCatalogRelease({ ...pinOptions, commit: firstCommit, baseline });
  const pinned = JSON.parse(firstPin.bytes), pinnedBaseline = baselineFor(pinned);
  const base = `https://raw.githubusercontent.com/felixkfm90/iucn-species-data/${firstCommit}/species-assets/Testkauz/`;
  const expectedPins = ["map.jpg", "portrait.webp", "sound.mp3", "spectrogram.webp"].map(name => `${base}${name}`);
  assert.deepEqual(pinnedRequests.sort(), expectedPins);
  assert.equal(firstPin.pinnedMediaChecked, 4);
  pinnedRequests.length = 0;
  const freshCatalog = { ...catalog, generatedAt: "2026-11-12T13:00:00.000Z" };
  const freshOptions = { ...pinOptions, snapshot: { ...options.snapshot, catalog: freshCatalog } };
  assert.equal((await buildPublicCatalogRelease({ ...freshOptions, commit: laterCommit, baseline: pinnedBaseline })).decision.status, "unchanged");
  assert.deepEqual(pinnedRequests.sort(), expectedPins);

  const photoUrl = "https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/a/new.JPG";
  const editedHtml = html.replace("</main>", `<section data-sqsp-section="gallery"><img src="${photoUrl}" alt="Neues Motiv"></section></main>`);
  const edited = buildSpeciesContent({ record: source, pageUrl, html: editedHtml, localMedia: media });
  const checkedPhotos = [];
  const deltaOptions = { ...freshOptions, commit: laterCommit, baseline: pinnedBaseline, verifyUnchangedMedia: false,
    snapshot: { ...freshOptions.snapshot, catalog: { ...freshCatalog, species: [edited.data] },
      results: [{ slug: source.URLSlug, evidence: edited.evidence }] },
    pages: new Map([[source.URLSlug, { url: pageUrl, html: editedHtml }]]),
    verifyMedia: () => assert.fail("Eine unveränderte Aufnahme darf die neue Galerie nicht blockieren."),
    verifyGalleryPhoto: url => { checkedPhotos.push(url); } };
  const galleryOnly = await buildPublicCatalogRelease(deltaOptions);
  assert.equal(galleryOnly.decision.status, "candidate");
  assert.equal(galleryOnly.reusedMedia, 4);
  assert.equal(galleryOnly.publishedMetadataChecked, 0);
  assert.deepEqual(checkedPhotos, [`${photoUrl}?format=750w`]);
  await assert.rejects(buildPublicCatalogRelease({ ...deltaOptions, verifyGalleryPhoto: () => { throw new Error("Neues Foto nicht erreichbar"); } }),
    /Neues Foto nicht erreichbar/);

  const priorPortrait = pinned.species[0].media.portrait;
  priorPortrait.sha256 = digest("old portrait");
  pinned.revision = digest(`${JSON.stringify(pinned.species)}\n`);
  const changedPin = await buildPublicCatalogRelease({ ...freshOptions, commit: laterCommit, baseline: baselineFor(pinned) });
  const updated = JSON.parse(changedPin.bytes).species[0].media;
  assert.equal(updated.portrait.url, `${base.replace(firstCommit, laterCommit)}portrait.webp`);
  assert.equal(updated.sounds[0].url, `${base}sound.mp3`);
  assert.equal(updated.spectrogram.url, `${base}spectrogram.webp`);
  const changedRequests = [];
  await buildPublicCatalogRelease({ ...deltaOptions,
    verifyMedia: item => { changedRequests.push([item.id, item.pinned === true]); } });
  assert.deepEqual(changedRequests, [["fixture:portrait", false], ["fixture:portrait", true]]);

  binding.soundSha256 = digest("different sound");
  await assert.rejects(buildPublicCatalogRelease(options), /Spektrogramm und Aufnahme/);
  binding.soundSha256 = soundSha256;
  await assert.rejects(buildPublicCatalogRelease({ ...options, baseline, verifyMedia: async () => { throw new Error("Abweichende Mediendatei"); } }),
    /Abweichende Mediendatei/);
});

test("App-Freigabe erkennt neue Galeriefotos, neue Arten und schützt die veröffentlichte Basis", async () => {
  const speciesData = [record("z-neu"), record("bleibt"), record(), record("a-neu")];
  const imageBase = "https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/a";
  const withGallery = html.replace("</main>", `<section data-sqsp-section="gallery"><img src="${imageBase}/first.JPG" alt="Erstes Motiv"><img src="${imageBase}/second.JPG" alt="Zweites Motiv"></section></main>`);
  const pages = new Map(speciesData.map(({ URLSlug: slug }) => [slug, { url: pageUrl.replace("fixtureowl", slug),
    html: ["fixtureowl", "a-neu"].includes(slug) ? withGallery : html }]));
  const media = { media: { sounds: [], gallery: [] }, files: [], issues: [], mapOmitted: true };
  const results = speciesData.map(source => {
    const page = pages.get(source.URLSlug);
    return buildSpeciesContent({ record: source, pageUrl: page.url, html: page.html, localMedia: media });
  });
  const catalog = buildCatalog({ revision: "a".repeat(64), generatedAt: "2026-11-12T12:00:00.000Z", species: results.map(row => row.data) });
  const options = { snapshot: { complete: true, catalog, results: results.map(row => ({ slug: row.data.id, evidence: row.evidence })) },
    speciesData, pages, mediaRegistry: {}, missingMediaReport: { missing: { maps: ["Testkauz"], soundMp3: ["Testkauz"],
      speciesAssets: [{ german: "Testkauz", safeName: "Testkauz", missing: ["map.jpg", "portrait.webp"] }] } },
    verifyMedia: () => assert.fail("Bewusst ausgelassene Medien dürfen nicht angefordert werden.") };
  const emitted = JSON.parse((await buildPublicCatalogRelease(options)).bytes);
  const changed = structuredClone(emitted.species.find(entry => entry.id === "fixtureowl"));
  changed.media.gallery = [];
  const priorSpecies = [changed, emitted.species.find(entry => entry.id === "bleibt")];
  const prior = { ...emitted, generatedAt: "2026-11-11T12:00:00.000Z", species: priorSpecies, revision: digest(`${JSON.stringify(priorSpecies)}\n`) };
  const baseline = baselineFor(prior);
  const candidate = await buildPublicCatalogRelease({ ...options, baseline });
  assert.deepEqual(candidate.decision, { status: "candidate", addedSpecies: ["a-neu", "z-neu"], changedSpecies: ["fixtureowl"],
    baseline: { source: "published", sha256: baseline.sha256, revision: prior.revision, generatedAt: prior.generatedAt, speciesCount: 2 } });
  assert.equal(candidate.manifest.catalogSha256, digest(candidate.bytes));
  const candidateCatalog = JSON.parse(candidate.bytes);
  assert.deepEqual(Object.fromEntries(candidateCatalog.species.map(entry => [entry.id, entry.firstPublishedAt])), {
    "a-neu": catalog.generatedAt, "z-neu": catalog.generatedAt, bleibt: undefined, fixtureowl: undefined,
  });
  const recheck = await buildPublicCatalogRelease({ ...options, baseline, newSpeciesPublishedAt: candidate.manifest.generatedAt,
    snapshot: { ...options.snapshot, catalog: { ...catalog, generatedAt: "2026-11-13T12:00:00.000Z" } } });
  assert.equal(verifyPublicCatalogCandidate({ manifestBytes: Buffer.from(JSON.stringify(candidate.manifest)),
    catalogBytes: candidate.bytes, currentRelease: recheck, expectedBaselineSha256: baseline.sha256,
    checkoutCatalogSha256: baseline.sha256 }).status, "verified-candidate");
  const backdated = structuredClone(candidateCatalog);
  backdated.species.find(entry => entry.id === "a-neu").firstPublishedAt = "2026-11-12T10:00:00.000Z";
  backdated.revision = digest(`${JSON.stringify(backdated.species)}\n`);
  const backdatedBytes = Buffer.from(`${JSON.stringify(backdated)}\n`);
  const backdatedManifest = { ...candidate.manifest, catalogSha256: digest(backdatedBytes), revision: backdated.revision,
    catalogBytes: backdatedBytes.length };
  assert.throws(() => verifyPublicCatalogCandidate({ manifestBytes: Buffer.from(JSON.stringify(backdatedManifest)),
    catalogBytes: backdatedBytes, currentRelease: recheck, expectedBaselineSha256: baseline.sha256,
    checkoutCatalogSha256: baseline.sha256 }), /seit der Vorbereitung geändert/);
  const later = await buildPublicCatalogRelease({ ...options, baseline: baselineFor(candidateCatalog),
    snapshot: { ...options.snapshot, catalog: { ...catalog, generatedAt: "2026-11-17T12:00:00.000Z" } } });
  assert.equal(later.decision.status, "unchanged");
  for (const invalid of ["2026-11-12", "2026-11-31T12:00:00.000Z", "2026-11-12T12:00:00.001Z", null, {}]) {
    const invalidCatalog = structuredClone(candidateCatalog);
    invalidCatalog.species[0].firstPublishedAt = invalid;
    invalidCatalog.revision = digest(`${JSON.stringify(invalidCatalog.species)}\n`);
    assert.throws(() => validatePublicAppCatalog(invalidCatalog), /ungültige Erstveröffentlichung/);
  }
  assert.deepEqual(JSON.parse(candidate.bytes).species.filter(entry => ["fixtureowl", "a-neu"].includes(entry.id))
    .map(entry => entry.media.gallery.map(photo => [photo.order, photo.url])), [
    [[0, `${imageBase}/first.JPG?format=1500w`], [1, `${imageBase}/second.JPG?format=1500w`]],
    [[0, `${imageBase}/first.JPG?format=1500w`], [1, `${imageBase}/second.JPG?format=1500w`]],
  ]);
  const reordered = { ...emitted, species: [...emitted.species].reverse() };
  reordered.revision = digest(`${JSON.stringify(reordered.species)}\n`);
  assert.equal((await buildPublicCatalogRelease({ ...options, baseline: baselineFor(reordered) })).decision.status, "unchanged");
  await assert.rejects(buildPublicCatalogRelease({ ...options, baseline: baselineFor({ ...prior, generatedAt: emitted.generatedAt }) }),
    /geänderte App-Katalog muss neuer/);
  await assert.rejects(buildPublicCatalogRelease({ ...options, baseline: baselineFor({ ...prior,
    species: [...prior.species, { ...prior.species[0], id: "fehlt" }] }) }), /Bereits erfasste Arten fehlen/);
});

test("belegte erste Löwenfassung wird ergänzt und bleibt bei Textänderungen erhalten", async () => {
  const dates = { first: "2026-11-21T08:01:51.815Z", repair: "2026-11-22T08:00:00.000Z", edit: "2026-11-24T08:00:00.000Z" };
  const speciesData = [record("pantheraleo"), record("bleibt")];
  const missingMediaReport = { missing: { maps: ["Testkauz"], soundMp3: ["Testkauz"],
    speciesAssets: [{ german: "Testkauz", safeName: "Testkauz", missing: ["map.jpg", "portrait.webp"] }] } };
  function options(generatedAt, lionText = "Erster Absatz.") {
    const pages = new Map(speciesData.map(({ URLSlug: slug }) => [slug, {
      url: pageUrl.replace("fixtureowl", slug),
      html: slug === "pantheraleo" ? html.replace("Erster Absatz.", lionText) : html,
    }]));
    const results = speciesData.map(source => buildSpeciesContent({ record: source,
      pageUrl: pages.get(source.URLSlug).url, html: pages.get(source.URLSlug).html,
      localMedia: { media: { sounds: [], gallery: [] }, files: [], issues: [], mapOmitted: true } }));
    const catalog = buildCatalog({ revision: "b".repeat(64), generatedAt, species: results.map(row => row.data) });
    return { snapshot: { complete: true, catalog, results: results.map(row => ({ slug: row.data.id, evidence: row.evidence })) },
      speciesData, pages, mediaRegistry: {}, missingMediaReport,
      verifyMedia: () => assert.fail("Die Prüfung ergänzt ausschließlich das Veröffentlichungsdatum.") };
  }
  const initial = JSON.parse((await buildPublicCatalogRelease(options(dates.first))).bytes);
  assert.equal(initial.species.find(entry => entry.id === "pantheraleo").firstPublishedAt, undefined);
  const repair = await buildPublicCatalogRelease({ ...options(dates.repair), baseline: baselineFor(initial) });
  assert.deepEqual(repair.decision.addedSpecies, []);
  assert.deepEqual(repair.decision.changedSpecies, ["pantheraleo"]);
  const repaired = JSON.parse(repair.bytes);
  assert.equal(repaired.species.find(entry => entry.id === "pantheraleo").firstPublishedAt, dates.first);
  assert.deepEqual(repaired.species.find(entry => entry.id === "bleibt"), initial.species.find(entry => entry.id === "bleibt"));

  const edited = await buildPublicCatalogRelease({ ...options(dates.edit, "Korrigierter Absatz."),
    baseline: baselineFor(repaired) });
  assert.deepEqual(edited.decision.addedSpecies, []);
  assert.deepEqual(edited.decision.changedSpecies, ["pantheraleo"]);
  assert.equal(JSON.parse(edited.bytes).species.find(entry => entry.id === "pantheraleo").firstPublishedAt, dates.first);
});

test("Der Katalogabruf wiederholt HTTP 503 einer öffentlichen Tondatei, behält die Abrufregeln bei und behandelt 404 regulär", async () => {
  const mediaUrl = "https://felixkfm90.github.io/iucn-species-data/species-assets/Buntspecht/sound.mp3";
  const options = { redirect: "error", credentials: "omit", signal: new AbortController().signal,
    headers: { Accept: "audio/mpeg, audio/mp3", "Cache-Control": "no-cache" } };
  let attempts = 0;
  const failureBody = new Response("kurz nicht verfügbar", { status: 503 });
  const recovered = await fetchPublicCatalogSource(mediaUrl, options, async (requestUrl, requestOptions) => {
    assert.equal(requestUrl, mediaUrl);
    assert.equal(requestOptions, options);
    attempts++;
    return attempts === 1 ? failureBody : new Response("Buntspecht-Audiodaten", { headers: { "Content-Type": "audio/mpeg" } });
  });
  assert.equal(attempts, 2);
  assert.equal(failureBody.bodyUsed, true);
  assert.equal(recovered.headers.get("content-type"), "audio/mpeg");
  assert.equal(await recovered.text(), "Buntspecht-Audiodaten");
  attempts = 0;
  const missing = await fetchPublicCatalogSource(pageUrl, options, async () => {
    attempts++;
    return new Response(null, { status: 404 });
  });
  assert.equal(missing.status, 404);
  assert.equal(attempts, 1);
});

test("Katalogübernahme prüft genau den vorbereiteten Stand erneut gegen die aktuelle öffentliche Fassung", () => {
  const species = [buildSpeciesContent({ record: record(), pageUrl, html, localMedia: {
    media: { sounds: [], gallery: [] }, mapOmitted: true } }).data];
  const expectedBaselineSha256 = "b".repeat(64), baseline = { source: "bundled", sha256: expectedBaselineSha256,
    generatedAt: "2026-11-11T12:00:00.000Z" };
  const makeRelease = (generatedAt, entries = species) => {
    const revision = digest(`${JSON.stringify(entries)}\n`);
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, revision, generatedAt, species: entries }));
    const manifest = { schemaVersion: 1, kind: "fn-public-catalog", catalogSha256: digest(bytes), catalogBytes: bytes.length,
      revision, generatedAt, speciesCount: entries.length };
    return { bytes, manifest, decision: { status: "candidate", baseline } };
  };
  const prepared = makeRelease("2026-11-12T12:00:00.000Z");
  const fresh = makeRelease("2026-11-12T13:00:00.000Z");
  const check = (candidate, currentRelease = fresh, overrides = {}) => verifyPublicCatalogCandidate({
    manifestBytes: Buffer.from(JSON.stringify(candidate.manifest)), catalogBytes: candidate.bytes,
    expectedBaselineSha256, checkoutCatalogSha256: null, currentRelease, ...overrides });
  assert.deepEqual(check(prepared), { status: "verified-candidate", catalogSha256: prepared.manifest.catalogSha256,
    revision: prepared.manifest.revision, speciesCount: 1, baselineSha256: expectedBaselineSha256 });
  assert.throws(() => check(prepared, { ...fresh, decision: { status: "candidate", baseline: { ...baseline, sha256: "c".repeat(64) } } }), /Ausgangsfassung hat sich/);
  assert.throws(() => check(prepared, fresh, { checkoutCatalogSha256: "c".repeat(64) }), /Git-Zielstand/);
  const published = { ...fresh, decision: { status: "candidate", baseline: { ...baseline, source: "published" } } };
  assert.throws(() => check(prepared, published), /Git-Zielstand/);
  assert.equal(check(prepared, published, { checkoutCatalogSha256: expectedBaselineSha256 }).status, "verified-candidate");
  assert.throws(() => check(prepared, { decision: { status: "unchanged", baseline } }), /keinen zu veröffentlichenden Kandidaten/);
  assert.throws(() => check(prepared, makeRelease(fresh.manifest.generatedAt, [{ ...species[0], commonName: "Geänderter Testkauz" }])), /Artinhalte oder Medien/);
  assert.throws(() => check(makeRelease(baseline.generatedAt)), /Zeitpunkt des Kandidaten/);
  assert.throws(() => check(makeRelease("2026-11-12T14:00:00.000Z")), /Zeitpunkt des Kandidaten/);
  assert.throws(() => check(prepared, fresh, { catalogBytes: Buffer.alloc(prepared.bytes.length, 65) }), /weicht von ihrer Freigabedatei ab/);
});

test("Temporäre Wolf-Probe bleibt trotz echter Artseite außerhalb des App-Katalogs", () => {
  const known = record(), wolf = record("canislupus"), other = record("canislupus-familiaris");
  const pages = [known, wolf, other].map(row => ({ url: pageUrl.replace(known.URLSlug, row.URLSlug) }));
  const baseline = { species: [{ id: known.URLSlug }] };
  const result = selectPublicCatalogSpecies([known, wolf, other], pages, baseline);
  assert.deepEqual(result.speciesData, [known, other]);
  assert.deepEqual([...result.selected.keys()], [known.URLSlug, other.URLSlug]);
  assert.deepEqual(result.pending, [wolf.URLSlug]);
  assert.throws(() => selectPublicCatalogSpecies([known, wolf], pages, { species: [{ id: wolf.URLSlug }] }));
  assert.throws(() => selectPublicCatalogSpecies([known, wolf, wolf], pages, baseline), /doppelte Artkennungen/);
});

test("Wolf bleibt auch über Sitemap und sichtbare Regionskachel aus den Katalogquellen ausgeschlossen", async () => {
  const wolfUrl = pageUrl.replace("fixtureowl", "canislupus");
  const region = new URL(".", pageUrl).href.slice(0, -1);
  const previous = { species: [{ id: "fixtureowl", websiteUrl: pageUrl }] };
  const records = [record(), record("canislupus"), record("pantheraleo"), record("hippotragusniger")];
  for (const sitemap of [regionalSitemap, [...regionalSitemap, { url: wolfUrl }]]) {
    const site = regionalWebsite({
      [region]: () => htmlResponse(regionHtml(region, regionalCard(new URL(wolfUrl).pathname))),
      [wolfUrl]: () => htmlResponse(pageHtml(wolfUrl, html)),
    });
    const result = await discoverPublicCatalogSources(records, sitemap, previous, undefined, site);
    assert.deepEqual(result.pending, ["canislupus"]);
    assert.deepEqual([...result.selected], [["fixtureowl", pageUrl], ["pantheraleo", lion], ["hippotragusniger", sable]]);
    assert.equal(result.pages.has("canislupus"), false);
    assert.equal(site.requests.includes(wolfUrl), false);
    assert.ok(site.requests.includes(region));
  }
});

test("App-Katalog stellt nur neue Arten ohne Artseite zurück und behält bestätigte Zugänge", () => {
  const known = record(), ready = record("neu-bestaetigt"), pending = record("neu-unveroeffentlicht");
  const baseline = { species: [{ id: known.URLSlug }] };
  const readyUrl = pageUrl.replace(known.URLSlug, ready.URLSlug);
  const confirmed = [{ url: pageUrl }, { url: readyUrl }];
  const result = selectPublicCatalogSpecies([known, ready, pending], confirmed, baseline);
  assert.deepEqual([...result.selected], [[known.URLSlug, pageUrl], [ready.URLSlug, readyUrl]]);
  assert.deepEqual(result.speciesData, [known, ready]);
  assert.deepEqual(result.pending, [pending.URLSlug]);
  const issue = (code) => error => error.actual?.some(entry => entry.code === code);
  assert.throws(() => selectPublicCatalogSpecies([known, ready, pending], [confirmed[1]], baseline), issue("missing-species-page"));
  assert.throws(() => selectPublicCatalogSpecies([ready, pending], confirmed, baseline), issue("previous-public-species-missing-from-data"));
  assert.throws(() => selectPublicCatalogSpecies([known, ready], [...confirmed, { url: readyUrl.replace("heimische-tierwelt", "europa") }],
    baseline), issue("ambiguous-species-page"));
  assert.throws(() => selectPublicCatalogSpecies([known, known], confirmed, baseline), /doppelte Artkennungen/);
});

test("App-Katalog verwendet die hashgebundene öffentliche Fassung und weicht nur bei fehlendem Manifest aus", async () => {
  const address = "https://felixkfm90.github.io/iucn-species-data/mobile/catalog/manifest.json";
  const result = buildSpeciesContent({ record: record(), pageUrl, html, localMedia: { ...localMedia(),
    media: { sounds: [], gallery: [] }, mapOmitted: true } });
  const species = [result.data], revision = digest(`${JSON.stringify(species)}\n`), generatedAt = "2026-11-12T12:00:00.000Z";
  const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, revision, generatedAt, species }));
  const manifest = { schemaVersion: 1, kind: "fn-public-catalog", catalogSha256: digest(payload), catalogBytes: payload.length,
    revision, generatedAt, speciesCount: species.length };
  const mediaUrl = new URL(`${manifest.catalogSha256}.json`, address).href;
  const headers = { "Content-Type": "application/json" };
  const calls = [];
  async function read(manifestResponse, payloadResponse) {
    calls.length = 0;
    return readPublicCatalogBaseline({ async fetchImpl(url, options) {
      assert.equal(options.credentials, "omit"); assert.equal(options.redirect, "error");
      calls.push(url.href);
      if (url.href === address) return manifestResponse;
      assert.equal(url.href, mediaUrl);
      return payloadResponse;
    } });
  }
  const releaseResponse = (value = manifest) => new Response(JSON.stringify(value), { headers });
  const published = await read(releaseResponse(), new Response(payload, { headers }));
  assert.equal(published.source, "published");
  assert.equal(published.sha256, manifest.catalogSha256);
  assert.deepEqual(published.catalog.species, species);
  assert.deepEqual(calls, [address, mediaUrl]);
  const bundled = await read(new Response(null, { status: 404 }));
  assert.equal(bundled.source, "bundled");
  assert.equal(bundled.sha256, BUNDLED_SPECIES_SOURCE.sha256);
  assert.equal(bundled.catalog.species.length, BUNDLED_SPECIES_SOURCE.speciesCount);
  assert.deepEqual(calls, [address]);
  await assert.rejects(read(new Response(null, { status: 404, headers: { Location: address } })), /Abruf fehlgeschlagen/);
  await assert.rejects(read(new Response(null, { status: 503 })), /Abruf fehlgeschlagen/);
  await assert.rejects(read(releaseResponse({ ...manifest, privateField: true })), /Ungültige Freigabedatei/);
  await assert.rejects(read(releaseResponse(), new Response(null, { status: 404 })), /Abruf fehlgeschlagen/);
  await assert.rejects(read(releaseResponse(), new Response(Buffer.alloc(payload.length, 65), { headers })), /weicht von ihrer Freigabedatei ab/);
});

test("gallery source identity/order and observed alt/caption survive CDN representation changes", () => {
  const gallery = '<section data-sqsp-section="gallery"><figure><img src="https://images.squarespace-cdn.com/content/a.jpg?format=750w" alt="Beobachteter Text"><figcaption>Öffentliche Bildunterschrift</figcaption></figure><figure><img src="https://images.squarespace-cdn.com/content/b.jpg" alt="Zweites Bild"></figure></section>';
  const first = buildSpeciesContent({ record: record(), pageUrl, html: html.replace("</main>", `${gallery}</main>`), localMedia: localMedia() });
  const changed = buildSpeciesContent({ record: record(), pageUrl, html: html.replace("</main>", `${gallery.replace("750w", "2500w")}</main>`), localMedia: localMedia() });
  assert.equal(first.complete, true);
  assert.deepEqual(first.data.media.gallery.map((entry) => entry.id), changed.data.media.gallery.map((entry) => entry.id));
  assert.equal(first.data.media.gallery[0].alt, "Beobachteter Text");
  assert.equal(first.data.media.gallery[0].caption, "Öffentliche Bildunterschrift");
  assert.deepEqual(first.data.media.gallery.map((entry) => entry.order), [0, 1]);
  assert.equal(new URL(first.data.media.gallery[0].url).searchParams.get("format"), "1500w");
  assert.ok(first.data.media.gallery.every((entry) => !("sha256" in entry) && !("bytes" in entry)));
});

test("different public texts for one gallery source stay an explicit ambiguity", () => {
  const gallery = '<section data-sqsp-section="gallery"><img src="https://images.squarespace-cdn.com/content/a.jpg" alt="A"><img src="https://images.squarespace-cdn.com/content/a.jpg" alt="B"></section>';
  const result = buildSpeciesContent({ record: record(), pageUrl, html: html.replace("</main>", `${gallery}</main>`), localMedia: localMedia() });
  assert.equal(result.complete, false); assert.ok(result.issues.some((entry) => entry.code === "ambiguous-gallery-text"));
});

test("Explorer-Galerie erhält Bildtitel, Alttext und langen Bildnachweis in getrennten Katalogfeldern", async () => {
  const galleryUrl = "https://images.squarespace-cdn.com/content/v2/namespaces/website/libraries/67556be0338df718ea064210/29b825bb-1b9f-44b3-964c-3caeb8f788a2/foto.JPG";
  const credit = "Freigegebener Bildnachweis. ".repeat(130).trim();
  const gallery = `<div data-fn-art-gallery="1"><figure data-fn-position="1"><img src="${galleryUrl}" alt="Ein ruhiges Tier"><figcaption><span data-fn-caption="">In der Abendsonne</span><small data-fn-credit="">${credit}</small></figcaption></figure></div>`;
  const sourceHtml = html.replace("</main>", `<div class="sqs-block-code">${gallery}</div></main>`);
  const source = record();
  const result = buildSpeciesContent({ record: source, pageUrl, html: sourceHtml, localMedia: localMedia() });
  assert.equal(result.complete, true, JSON.stringify(result.issues));
  const [photo] = result.data.media.gallery;
  assert.equal(photo.caption, "In der Abendsonne");
  assert.equal(photo.alt, "Ein ruhiges Tier");
  assert.equal(photo.attribution, credit);
  assert.match(photo.url, /\/content\/v1\/67556be0338df718ea064210\/.*\/foto\.JPG\?format=1500w$/);
  const snapshot = { complete: true, catalog: buildCatalog({ revision: "fixture", species: [result.data] }),
    results: [{ slug: source.URLSlug, evidence: result.evidence }] };
  const inputs = { snapshot, speciesData: [source], pages: new Map([[source.URLSlug, { url: pageUrl, html: sourceHtml }]]) };
  assert.equal((await validateSpeciesSnapshot(inputs)).passed, true);
  snapshot.catalog.species[0].media.gallery[0].attribution = "Anderer Bildnachweis";
  assert.ok((await validateSpeciesSnapshot(inputs)).issues.some(entry => entry.code === "public-gallery-attribution-mismatch"));
});

test("asset bytes/hashes, sanitizeAssetName URLs and selected attribution retain provenance without notes/prompts", async () => {
  const directory = assertTestTempPath(path.join(tmpdir(), `content-${randomUUID().slice(0, 8)}`));
  try {
    const assetsRoot = path.join(directory, "assets"), assetDir = path.join(assetsRoot, "Gruenspecht");
    await fs.mkdir(assetDir, { recursive: true });
    const entries = { "portrait.webp": "synthetic portrait", "map.jpg": "synthetic map", "sound.mp3": "synthetic sound", "spectrogram.webp": "synthetic spectrum",
      "portrait.json": JSON.stringify({ type: "Illustration", source: "Synthetic source", generation_method: "Synthetic generation", prompt: "DO NOT EXPORT PROMPT" }),
      "credits.json": JSON.stringify({ recordist: "Synthetic recorder", license: "CC BY-NC 4.0", source: "Synthetic source", url: "https://source.example.org/recording", notes: "DO NOT EXPORT NOTES" }) };
    for (const [name, text] of Object.entries(entries)) await fs.writeFile(path.join(assetDir, name), text);
    const result = await readSpeciesMedia({ assetsRoot, record: { ...record(), "Deutscher Name": "Grünspecht" } });
    assert.deepEqual(result.issues, []);
    assert.equal(result.media.portrait.url, "https://felixkfm90.github.io/iucn-species-data/species-assets/Gruenspecht/portrait.webp");
    assert.equal(result.media.portrait.sha256, digest(entries["portrait.webp"]));
    assert.equal(result.media.sounds[0].bytes, Buffer.byteLength(entries["sound.mp3"]));
    assert.match(result.media.sounds[0].attribution, /CC BY-NC 4.0/);
    assert.ok(!JSON.stringify(result).includes("DO NOT EXPORT"));
    assert.match(result.media.map.attribution, /IUCN Red List/);
    const snapshot = await exportSpeciesCatalog({ speciesData: [{ ...record(), "Deutscher Name": "Grünspecht" }], speciesList: [{ german: "Grünspecht" }],
      pages: new Map([["fixtureowl", { url: pageUrl, html }]]), assetsRoot });
    assert.equal(snapshot.complete, true);
    const plan = createSpeciesImportPlan(snapshot); assert.equal(plan.proposedOnly, true); assert.equal(plan.externalPublication, false);
    assert.equal(plan.objects.length, 1);
  } finally { assertTestTempPath(directory); await fs.rm(directory, { recursive: true }); closeEmptyTestTempSession(); }
});

test("missing map/portrait are incomplete; absent recording is not an invented silence statement", async () => {
  const directory = assertTestTempPath(path.join(tmpdir(), `content-${randomUUID().slice(0, 8)}`));
  try {
    await fs.mkdir(directory);
    const result = await readSpeciesMedia({ assetsRoot: directory, record: record() });
    assert.equal(result.issues.filter((entry) => entry.code === "missing-required-media").length, 2);
    assert.deepEqual(result.media.sounds, []);
    assert.ok(!JSON.stringify(result).includes("stumm"));
    const input = { speciesData: [record()], speciesList: [{ german: "Testkauz" }],
      pages: new Map([["fixtureowl", { url: pageUrl, html }]]), assetsRoot: directory };
    const missingMediaReport = { missing: { maps: ["Testkauz"], soundMp3: ["Testkauz"],
      speciesAssets: [{ german: "Testkauz", safeName: "Testkauz", missing: ["map.jpg", "portrait.webp"] }] } };
    const snapshot = await exportSpeciesCatalog({ ...input, missingMediaReport });
    assert.equal(snapshot.complete, true);
    assert.equal((await validateSpeciesSnapshot({ ...input, snapshot, missingMediaReport })).passed, true);
    assert.equal((await validateSpeciesSnapshot({ ...input, snapshot })).passed, false);
    const release = await buildPublicCatalogRelease({ ...input, snapshot, missingMediaReport, mediaRegistry: {},
      verifyMedia: () => assert.fail("Bewusst ausgelassene Medien dürfen nicht als vorhandene Medien angefordert werden.") });
    assert.deepEqual(JSON.parse(release.bytes).species[0].media, { sounds: [], gallery: [] });
    missingMediaReport.missing.maps = [];
    assert.equal((await exportSpeciesCatalog({ ...input, missingMediaReport })).complete, false);
  } finally { assertTestTempPath(directory); await fs.rm(directory, { recursive: true }); closeEmptyTestTempSession(); }
});

test("page selection uses existing slug mappings and reports ambiguity rather than inventing URLs", () => {
  const a = selectSpeciesPageUrls([record()], [{ species: { slug: "fixtureowl" }, url: pageUrl }]);
  assert.equal(a.selected.get("fixtureowl"), pageUrl);
  const b = selectSpeciesPageUrls([record()], [{ species: { slug: "fixtureowl" }, url: pageUrl }, { species: { slug: "fixtureowl" }, url: pageUrl.replace("heimische-tierwelt", "europa") }]);
  assert.equal(b.selected.size, 0); assert.equal(b.issues[0].code, "ambiguous-species-page");
});

test("capture fetches only selected HTML, bounded to four parallel tasks, and rejects redirects/media", async () => {
  let active = 0, peak = 0; const requested = [];
  const selected = new Map(Array.from({ length: 9 }, (_, index) => [`fixture${index}`, `https://www.fnwildlifetravel.de/wildlife/europa/fixture${index}`]));
  const result = await captureSpeciesPages(selected, { fetchImpl: async (url, options) => {
    requested.push(url); assert.equal(options.redirect, "manual"); assert.equal(options.credentials, "omit");
    active++; peak = Math.max(peak, active); await new Promise((resolve) => setImmediate(resolve)); active--;
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  } });
  assert.equal(result.pages.size, 9); assert.equal(requested.length, 9); assert.ok(peak <= 4);
  const rejected = await captureSpeciesPages(new Map([["fixture", pageUrl]]), { fetchImpl: async () => new Response("", { status: 302 }) });
  assert.equal(rejected.pages.size, 0); assert.equal(rejected.issues[0].blocking, true);
  await assert.rejects(captureSpeciesPages(selected, { concurrency: 5 }));
});

test("the whole-export validator independently detects lost editorial and structured values", async () => {
  const sourceRecord = record(), result = buildSpeciesContent({ record: sourceRecord, pageUrl, html, localMedia: localMedia() });
  const snapshot = { complete: true, catalog: buildCatalog({ revision: "fixture", species: [result.data] }),
    results: [{ slug: sourceRecord.URLSlug, evidence: result.evidence }] };
  const inputs = { speciesData: [sourceRecord], pages: new Map([[sourceRecord.URLSlug, { url: pageUrl, html }]]) };
  assert.equal((await validateSpeciesSnapshot({ snapshot, ...inputs })).passed, true);
  const changed = structuredClone(snapshot);
  changed.catalog.species[0].sections.find((section) => section.title === "Lebensraum").text = "Erster Absatz.";
  changed.catalog.species[0].sections.find((section) => section.title === "Allgemein").text = "Größe: 12-14 cm";
  changed.catalog.species[0].taxonomy.find((entry) => entry.rank === "species").name = "fixture";
  const invalid = await validateSpeciesSnapshot({ snapshot: changed, ...inputs });
  assert.equal(invalid.passed, false);
  for (const code of ["editorial-paragraph-parity-mismatch", "structured-value-missing", "species-rank-not-full-name"]) assert.ok(invalid.issues.some((entry) => entry.code === code));
});

test("public catalog parity excludes known lookup metadata while detecting new unrepresented source fields", async () => {
  const sourceRecord = { ...record(), Subphylum: "Vertebrata", "Taxon ID": 12345, "IUCN-Zuordnung": "synonym" };
  const result = buildSpeciesContent({ record: sourceRecord, pageUrl, html, localMedia: localMedia() });
  assert.doesNotMatch(result.data.sections.find((section) => section.title === "Allgemein").text, /Subphylum|Taxon ID|IUCN-Zuordnung/u);
  assert.equal(result.data.taxonomy.some((taxon) => taxon.rank === "subphylum"), false);
  const snapshot = { complete: true, catalog: buildCatalog({ revision: "fixture", species: [result.data] }),
    results: [{ slug: sourceRecord.URLSlug, evidence: result.evidence }] };
  const pages = new Map([[sourceRecord.URLSlug, { url: pageUrl, html }]]);
  assert.equal((await validateSpeciesSnapshot({ snapshot, pages, speciesData: [sourceRecord] })).passed, true);
  const missing = await validateSpeciesSnapshot({ snapshot, pages, speciesData: [{ ...sourceRecord, Spannweite: "35 cm" }] });
  assert.deepEqual(missing.issues, [{ code: "structured-value-missing", slug: sourceRecord.URLSlug, key: "Spannweite" }]);
});

test("the whole-export validator rejects an invented gallery checksum", async () => {
  const sourceHtml = html.replace("</main>", '<section data-sqsp-section="gallery"><img src="https://images.squarespace-cdn.com/content/a.jpg" alt="Öffentliches Motiv"></section></main>');
  const result = buildSpeciesContent({ record: record(), pageUrl, html: sourceHtml, localMedia: localMedia() });
  result.data.media.gallery[0].sha256 = "a".repeat(64);
  const snapshot = { complete: true, catalog: buildCatalog({ revision: "fixture", species: [result.data] }), results: [{ slug: "fixtureowl", evidence: result.evidence }] };
  const checked = await validateSpeciesSnapshot({ snapshot, speciesData: [record()], pages: new Map([["fixtureowl", { url: pageUrl, html: sourceHtml }]]) });
  assert.equal(checked.passed, false); assert.ok(checked.issues.some((entry) => entry.code === "unmeasured-gallery-integrity-claim"));
});

for (const [slug, scientific, common, expectedFirst] of [["alcedoatthis", "Alcedo atthis", "Eisvogel", "_OM11184_20260509_09_22_28.JPG"],
  ["acinonyxjubatus", "Acinonyx jubatus", "Gepard", "_7R50577.JPG"]]) {
  test(`bound public <main> excerpt for ${slug} preserves every heading/paragraph and the full gallery order`, async () => {
    const metadata = JSON.parse(await fs.readFile(new URL(`${slug}.json`, fixtures), "utf8")), bytes = await fs.readFile(new URL(`${slug}.html`, fixtures));
    assert.equal(metadata.fixtureKind, "public-main-excerpt");
    assert.equal(digest(bytes), metadata.sha256); assert.equal(bytes.length, metadata.bytes);
    const editorial = parseWebsiteEditorialPage(bytes.toString("utf8"), metadata.url);
    assert.equal(editorial.complete, true); assert.equal(digest(JSON.stringify(editorial)), metadata.editorialSha256);
    assert.equal(editorial.sections.length, metadata.sections);
    assert.equal(editorial.sections.reduce((count, section) => count + section.paragraphs.length, 0), metadata.paragraphs);
    assert.equal(editorial.gallerySources.length, metadata.galleryImages);
    const result = buildSpeciesContent({ record: { ...record(slug), "Wissenschaftlicher Name": scientific, "Deutscher Name": common },
      pageUrl: metadata.url, html: bytes.toString("utf8"), localMedia: localMedia() });
    assert.equal(result.complete, true);
    assert.deepEqual(result.data.sections.map((section) => section.title), editorial.sections.map((section) => section.heading || "Einleitung"));
    for (const [index, section] of editorial.sections.entries()) {
      for (const paragraph of section.paragraphs) assert.ok(result.data.sections[index].text.includes(paragraph.text));
    }
    assert.deepEqual(result.data.media.gallery.map((entry) => canonicalWebsiteImageSource(entry.url)), editorial.gallerySources);
    assert.equal(digest(JSON.stringify(result.data.media.gallery)), metadata.galleryTextSha256);
    assert.equal(new URL(result.data.media.gallery[0].url).pathname.split("/").at(-1), expectedFirst);
    assert.equal(result.evidence.htmlSha256, metadata.sha256);
  });
}
