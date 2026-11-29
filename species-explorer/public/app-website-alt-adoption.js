(function initializeWebsiteAltAdoption(global) {
  "use strict";

  const base = "/api/website/alt-texts/shared";
  const websiteOrigin = "https://www.fnwildlifetravel.de";
  const digest = /^[a-f0-9]{64}$/u;
  const pageObjectId = /^website-alt-[a-f0-9]{64}$/u;
  const objectRevision = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  const bindingFields = ["origin", "projectId", "userId", "role", "userVersion"];
  const messages = {
    cancelled: "Die Übernahme wurde angehalten.",
    timeout: "Der Explorer hat die Anfrage nicht rechtzeitig bestätigt.",
    website_alt_binding_changed: "Projekt, Person, Rolle oder Berechtigungsfassung hat sich geändert.",
    website_alt_online_required: "Das gemeinsame Projekt ist derzeit nicht online erreichbar.",
    website_alt_local_changed: "Die gespeicherte lokale Seitenfassung hat sich geändert. Bitte neu vergleichen.",
    website_alt_review_required: "Die Seite braucht eine eigene Prüfung im Bildtextvergleich.",
    website_alt_not_confirmed: "Der Explorer hat die gemeinsame Seitenfassung nicht eindeutig bestätigt.",
    website_alt_busy: "Eine andere Projektaktion läuft noch. Bitte ihren Abschluss abwarten.",
  };

  function check(condition, code) {
    if (!condition) throw Object.assign(new Error(messages[code]), { code });
  }

  function canonicalPageUrl(value) {
    try {
      const url = new URL(value);
      return url.origin === websiteOrigin && url.href === value && !url.username && !url.password && !url.search && !url.hash;
    } catch { return false; }
  }

  function fixedPages(pages) {
    if (!Array.isArray(pages) || !pages.length || pages.length > 500) throw new TypeError("Bitte die gespeicherten Bildtextseiten festlegen.");
    const plan = pages.map(({ pageUrl, pageRevision }) => {
      if (!canonicalPageUrl(pageUrl) || typeof pageRevision !== "string" || !digest.test(pageRevision)) {
        throw new TypeError("Für jede Seite wird eine gültige Adresse mit gespeicherter Revision benötigt.");
      }
      return { pageUrl, pageRevision };
    });
    if (new Set(plan.map(page => page.pageUrl)).size !== plan.length) throw new TypeError("Eine Bildtextseite steht mehrfach in der Auswahl.");
    return plan;
  }

  function fixedBinding(binding) {
    if (!["origin", "projectId", "userId"].every(key => typeof binding?.[key] === "string" && binding[key].length > 0)
      || !["admin", "publisher"].includes(binding.role) || !Number.isSafeInteger(binding.userVersion) || binding.userVersion < 1) {
      throw new TypeError("Eine bestätigte Projektanmeldung mit Freigaberecht ist erforderlich.");
    }
    return Object.fromEntries(bindingFields.map(key => [key, binding[key]]));
  }

  function ensurePermission(permissions) {
    check(permissions?.busy === false, "website_alt_busy");
    check(permissions.canEdit === true && permissions.canCreate === true && permissions.canApprove === true, "website_alt_binding_changed");
  }

  function ensureSnapshot(snapshot, expected) {
    check(snapshot?.available === true && snapshot.busy === false, "website_alt_busy");
    ensurePermission(snapshot.permissions);
    check(["origin", "projectId", "userId"].every(key => snapshot.binding?.[key] === expected[key]), "website_alt_binding_changed");
    check(Array.isArray(snapshot.pages) && snapshot.localStateUnchecked !== true, "website_alt_not_confirmed");
  }

  function assertSavedPage(record, item) {
    ensurePermission(record?.permissions);
    check(record.schemaVersion === 1 && record.pageUrl === item.pageUrl && record.page?.url === item.pageUrl
      && record.pageRevision === item.pageRevision && record.page.inventoryStatus === "current" && !record.page.redirectUrl
      && Array.isArray(record.page.images) && record.page.images.some(image => image.status === "draft" && image.draftSavedAt),
    "website_alt_local_changed");
  }

  function linkedRevision(record, item, journalEntry) {
    const object = record.remote, evidence = object?.websiteAltEvidence;
    const receiptCount = record.page.images.reduce((count, image) => count + Number(Boolean(image.approval)) + Number(Boolean(image.verification)), 0);
    check(record.linked === true && record.state === "linked" && object?.kind === "page"
      && pageObjectId.test(object.id) && objectRevision.test(object.revision)
      && object.data?.type === "website-alt-page" && object.data.schemaVersion === 1
      && object.data.pageUrl === item.pageUrl && object.data.pageRevision === item.pageRevision
      && evidence?.schemaVersion === 1 && evidence.trusted === true && evidence.objectId === object.id
      && evidence.objectRevision === object.revision && evidence.pageRevision === item.pageRevision
      && Array.isArray(evidence.receipts) && evidence.receipts.length === receiptCount
      && journalEntry?.state === "linked" && journalEntry.objectId === object.id
      && journalEntry.remoteRevision === object.revision && journalEntry.localPageRevision === item.pageRevision && journalEntry.localChanged === false,
    "website_alt_not_confirmed");
    return object.revision;
  }

  function createWebsiteAltAdoption({ fetchJson, readAuthority, requestTimeoutMs = 30000 } = {}) {
    if (typeof fetchJson !== "function" || typeof readAuthority !== "function" || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
      throw new TypeError("Der Bildtextabgleich benötigt eine Projektprüfung und eine begrenzte Anfragezeit.");
    }
    let running = false;

    async function call(task, signal) {
      check(!signal?.aborted, "cancelled");
      const controller = new AbortController();
      let timer, onAbort;
      const stopped = new Promise((_, reject) => {
        const stop = code => {
          reject(Object.assign(new Error(messages[code]), { code }));
          controller.abort();
        };
        onAbort = () => stop("cancelled");
        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => stop("timeout"), requestTimeoutMs);
      });
      try { return await Promise.race([Promise.resolve().then(() => task(controller.signal)), stopped]); }
      finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
    }

    async function run({ pages, expectedBinding, confirmed, adoptUnlinkedApprovals, onProgress, signal } = {}) {
      if (confirmed !== true || adoptUnlinkedApprovals !== true) throw new TypeError("Bitte die Seiten und die Mitnahme vorhandener Freigaben ausdrücklich bestätigen.");
      const plan = fixedPages(pages), expected = fixedBinding(expectedBinding);
      check(!running, "website_alt_busy");
      const results = [];
      const report = (status, stop) => ({ status, total: plan.length,
        linked: results.filter(item => item.state === "linked").length,
        unchanged: results.filter(item => item.state === "unchanged").length,
        results: results.map(item => ({ ...item })), ...(stop && { stop }) });

      const read = path => call(requestSignal => fetchJson(`${base}${path}`, { signal: requestSignal }), signal);
      async function checkAuthority() {
        const authority = await call(requestSignal => readAuthority({ signal: requestSignal }), signal);
        check(bindingFields.every(key => authority?.[key] === expected[key]), "website_alt_binding_changed");
        check(authority.online === true, "website_alt_online_required");
      }
      async function observe(item) {
        const record = await read(`/page?pageUrl=${encodeURIComponent(item.pageUrl)}`);
        assertSavedPage(record, item);
        const snapshot = await read("");
        ensureSnapshot(snapshot, expected);
        const entries = snapshot.pages.filter(entry => entry.pageUrl === item.pageUrl);
        check(entries.length <= 1, "website_alt_not_confirmed");
        await checkAuthority();
        return { record, journalEntry: entries[0] };
      }

      running = true;
      try {
        for (const item of plan) {
          let mayHaveLinked = false;
          try {
            await checkAuthority();
            const { record, journalEntry } = await observe(item);
            if (record.state === "linked") {
              const remoteRevision = linkedRevision(record, item, journalEntry);
              results.push({ ...item, remoteRevision, state: "unchanged" });
            } else {
              check(record.state === "unlinked" && record.linked === false && record.remote === null && !journalEntry, "website_alt_review_required");
              const acknowledgement = await call(requestSignal => {
                check(!requestSignal.aborted, "cancelled");
                mayHaveLinked = true;
                return fetchJson(`${base}/link`, { method: "POST", signal: requestSignal, headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ pageUrl: item.pageUrl, expectedPageRevision: item.pageRevision, expectedBinding: expected,
                    confirmed: true, adoptUnlinkedApprovals: true }) });
              }, signal);
              check(acknowledgement?.pageUrl === item.pageUrl && acknowledgement.linked === true
                && acknowledgement.externalPublication === "not-performed", "website_alt_not_confirmed");
              check(acknowledgement.reviewRequired === false, "website_alt_review_required");
              const observed = await observe(item);
              const remoteRevision = linkedRevision(observed.record, item, observed.journalEntry);
              check(remoteRevision === acknowledgement.remoteRevision, "website_alt_not_confirmed");
              results.push({ ...item, remoteRevision, state: "linked" });
              mayHaveLinked = false;
            }
            onProgress?.(report("running"));
          } catch (error) {
            const code = Object.hasOwn(messages, error?.code) ? error.code : "website_alt_not_confirmed";
            return report("stopped", { pageUrl: item.pageUrl, code, message: messages[code], mayHaveLinked });
          }
        }
        return report("complete");
      } finally { running = false; }
    }
    return { run };
  }

  global.SpeciesExplorerWebsiteAltAdoption = Object.freeze({ createWebsiteAltAdoption });
})(globalThis);
