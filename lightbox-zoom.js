// lightbox-zoom.js
// Ziel-UX (Android):
// 1) "Vollbild / Zoom" in Squarespace-Lightbox klicken -> Overlay öffnet korrektes Bild
// 2) Pinch zoomt smooth um Mittelpunkt der Finger (rein/raus)
// 3) 1-Finger Pan verschiebt nur, wenn gezoomt
// 4) Pinch -> Pan -> Pinch funktioniert zuverlässig (State-Machine)
// 5) Bild kann nicht "wegfliegen" (Clamp), X bleibt immer oben
// Button erscheint nur, wenn Lightbox wirklich offen ist (itemId + sichtbar), verschwindet sonst.

(function () {
  // =========================
  // Helpers
  // =========================
  function hasItemId() {
    return new URLSearchParams(location.search).has("itemId");
  }

  function getItemIdFromUrl() {
    const p = new URLSearchParams(location.search);
    return p.get("itemId") || "";
  }

  function clamp(v, a, b) {
    return Math.max(a, Math.min(b, v));
  }

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function mid(a, b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  function largestSrcFromImg(img) {
    if (!img) return null;
    const srcset = img.getAttribute("srcset");
    if (srcset) {
      const candidates = srcset
        .split(",")
        .map((s) => s.trim().split(" ")[0])
        .filter(Boolean);
      if (candidates.length) return candidates[candidates.length - 1];
    }
    return img.getAttribute("data-src") || img.currentSrc || img.src;
  }

  function findLightboxRoot() {
    return (
      document.querySelector("[data-test='gallery-lightbox']") ||
      document.querySelector(".gallery-lightbox") ||
      document.querySelector(".sqs-image-lightbox") ||
      document.querySelector(".sqs-lightbox")
    );
  }

  function isOpenVisible(el) {
    if (!el) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;

    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    if (Number(cs.opacity || 1) <= 0.02) return false;

    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return false;

    return true;
  }

  function intersectionArea(r, vp) {
    const left = Math.max(0, r.left);
    const top = Math.max(0, r.top);
    const right = Math.min(vp.w, r.right);
    const bottom = Math.min(vp.h, r.bottom);
    return Math.max(0, right - left) * Math.max(0, bottom - top);
  }

  // Bild in Lightbox finden (itemId bevorzugt; sonst sichtbares/zentriertes)
  function findLightboxImg(root) {
    if (!root) return null;

    const itemId = getItemIdFromUrl();

    if (itemId) {
      const selectors = [
        `[data-item-id="${itemId}"]`,
        `[data-itemid="${itemId}"]`,
        `[data-id="${itemId}"]`,
        `[data-collection-id="${itemId}"]`,
        `[id*="${itemId}"]`,
      ];

      for (const sel of selectors) {
        const node = root.querySelector(sel);
        if (node) {
          const img = node.querySelector("img");
          if (img) return img;
        }
      }

      // broad fallback: any element with attribute containing itemId
      const any = Array.from(root.querySelectorAll("*")).find((el) => {
        for (const a of el.attributes) {
          if (a && typeof a.value === "string" && a.value.includes(itemId)) return true;
        }
        return false;
      });
      if (any) {
        const img = any.querySelector && any.querySelector("img");
        if (img) return img;
      }
    }

    const imgs = Array.from(root.querySelectorAll("img")).filter((img) => img && img.naturalWidth > 0);
    if (!imgs.length) return null;

    const vp = { w: window.innerWidth, h: window.innerHeight };
    const cx = vp.w / 2,
      cy = vp.h / 2;

    let best = null;
    let bestScore = -Infinity;

    for (const img of imgs) {
      const cs = getComputedStyle(img);
      if (cs.display === "none" || cs.visibility === "hidden") continue;

      const opacity = Number(cs.opacity || 1);
      if (opacity <= 0.05) continue;

      const r = img.getBoundingClientRect();
      if (r.width < 60 || r.height < 60) continue;

      const areaInt = intersectionArea(r, vp);
      if (areaInt <= 0) continue;

      const areaImg = Math.max(1, r.width * r.height);
      const visRatio = areaInt / areaImg;
      if (visRatio < 0.35) continue;

      const imgCx = r.left + r.width / 2;
      const imgCy = r.top + r.height / 2;
      const centerDist = Math.hypot(imgCx - cx, imgCy - cy);

      const score = areaInt * (0.5 + opacity) - centerDist * 900;
      if (score > bestScore) {
        bestScore = score;
        best = img;
      }
    }

    if (best) return best;

    return (
      imgs
        .slice()
        .sort(
          (a, b) => Number(getComputedStyle(b).opacity || 1) - Number(getComputedStyle(a).opacity || 1)
        )[0] || imgs[0]
    );
  }

  // =========================
  // Zoom Overlay
  // =========================
  const overlay = document.createElement("div");
  overlay.id = "gz-overlay";
  overlay.hidden = true;
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Vergrößerte Bildansicht");
  overlay.innerHTML = `
    <button id="gz-close" aria-label="Schließen">×</button>
    <img id="gz-img" alt="Vergrößerte Bildansicht">
  `;
  document.body.appendChild(overlay);

  const zoomImg = overlay.querySelector("#gz-img");
  const closeBtn = overlay.querySelector("#gz-close");

  let scale = 1,
    tx = 0,
    ty = 0;
  const minScale = 1,
    maxScale = 6;

  // Pointer-Tracking
  const pointers = new Map();
  let lastTap = 0;

  // Pinch/Pan State-Machine
  let panLast = null; // {x,y}
  let pinch = null; // { startDist, startScale, startTx, startTy, startMid }

  // Basisgröße (bei scale=1) für stabiles Clamping
  let baseW = 0,
    baseH = 0;

  let zoomBtn = null;
  let returnFocus = null;
  let escapePressOwned = false;
  const backgroundInert = new Map();

  function focusCloseButton() {
    closeBtn.focus({ preventScroll: true });
  }

  function suspendBackground() {
    for (const element of document.body.children) {
      if (element === overlay || backgroundInert.has(element)) continue;
      backgroundInert.set(element, element.inert);
      element.inert = true;
    }
  }

  function restoreBackground() {
    for (const [element, previousInert] of backgroundInert) element.inert = previousInert;
    backgroundInert.clear();
  }

  function apply() {
    zoomImg.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }

  function reset() {
    scale = 1;
    tx = 0;
    ty = 0;
    apply();
  }

  function refreshBaseSize() {
    if (!overlay.classList.contains("open")) return;

    const prevScale = scale;
    const prevTx = tx,
      prevTy = ty;

    // neutralisieren zum Messen
    scale = 1;
    tx = 0;
    ty = 0;
    apply();

    const r = zoomImg.getBoundingClientRect();
    baseW = r.width;
    baseH = r.height;

    // restore
    scale = prevScale;
    tx = prevTx;
    ty = prevTy;
    apply();
  }

  function clampTranslate() {
    if (!baseW || !baseH) return;

    const vw = window.innerWidth * 0.95;
    const vh = window.innerHeight * 0.9;

    const scaledW = baseW * scale;
    const scaledH = baseH * scale;

    if (scaledW <= vw) tx = 0;
    else {
      const maxX = (scaledW - vw) / 2;
      tx = clamp(tx, -maxX, maxX);
    }

    if (scaledH <= vh) ty = 0;
    else {
      const maxY = (scaledH - vh) / 2;
      ty = clamp(ty, -maxY, maxY);
    }
  }

  function getBaseCenter() {
    const r = overlay.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }

  function setScaleFromAnchor(start, currentMid, nextScale) {
    const startScale = start.startScale || minScale;
    const ratio = nextScale / startScale;
    const center = getBaseCenter();

    tx = currentMid.x - center.x - ratio * (start.startMid.x - center.x - start.startTx);
    ty = currentMid.y - center.y - ratio * (start.startMid.y - center.y - start.startTy);
    scale = nextScale;
  }

  function openZoom(src, altText) {
    if (!src) return;
    if (!overlay.classList.contains("open")) returnFocus = zoomBtn || document.activeElement;

    // bei neuem Bild Basisgröße neu messen
    zoomImg.onload = () => {
      setTimeout(() => {
        refreshBaseSize();
        clampTranslate();
        apply();
      }, 0);
    };

    zoomImg.alt = altText || "Vergrößerte Bildansicht";
    zoomImg.src = src;
    overlay.hidden = false;
    overlay.classList.add("open");
    suspendBackground();
    reset();

    // reset gesture state
    pointers.clear();
    panLast = null;
    pinch = null;

    document.documentElement.classList.add("gz-noscroll");
    document.body.classList.add("gz-noscroll");
    if (zoomBtn) zoomBtn.style.display = "none";
    focusCloseButton();
  }

  function closeZoom() {
    overlay.classList.remove("open");
    overlay.hidden = true;
    restoreBackground();
    zoomImg.src = "";
    zoomImg.alt = "Vergrößerte Bildansicht";
    document.documentElement.classList.remove("gz-noscroll");
    document.body.classList.remove("gz-noscroll");

    pointers.clear();
    panLast = null;
    pinch = null;

    updateButtonVisibility();
    if (returnFocus?.isConnected !== false) returnFocus?.focus?.({ preventScroll: true });
    returnFocus = null;
  }

  closeBtn.addEventListener("click", closeZoom);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeZoom();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && escapePressOwned) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!overlay.classList.contains("open")) return;
    // Capture before the underlying Squarespace lightbox receives the key.
    e.stopImmediatePropagation();
    if (e.key === "Escape") {
      escapePressOwned = true;
      e.preventDefault();
      closeZoom();
    } else if (e.key === "Tab") {
      e.preventDefault();
      focusCloseButton();
    }
  }, true);
  window.addEventListener("keyup", (e) => {
    if (e.key !== "Escape" || !escapePressOwned) return;
    // The release still belongs to this zoom, even though closeZoom hid it.
    e.preventDefault();
    e.stopImmediatePropagation();
    escapePressOwned = false;
  }, true);
  window.addEventListener("blur", () => { escapePressOwned = false; });
  window.addEventListener("focusin", (e) => {
    if (!overlay.classList.contains("open")) return;
    e.stopImmediatePropagation();
    if (!overlay.contains(e.target)) focusCloseButton();
  }, true);

  window.addEventListener("resize", () => {
    refreshBaseSize();
    clampTranslate();
    apply();
  });

  // =========================
  // Gesten: Pinch -> Pan -> Pinch zuverlässig
  // =========================
  zoomImg.style.touchAction = "none";

  function beginPinch() {
    const pts = Array.from(pointers.values());
    if (pts.length < 2) {
      pinch = null;
      return;
    }

    const startDist = dist(pts[0], pts[1]);
    if (startDist < 1) {
      pinch = null;
      return;
    }

    const m = mid(pts[0], pts[1]);
    pinch = {
      startDist,
      startScale: scale,
      startTx: tx,
      startTy: ty,
      startMid: m,
    };
  }

  zoomImg.addEventListener("pointerdown", (e) => {
    zoomImg.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Double-tap toggle
    if (e.pointerType === "touch" && pointers.size === 1) {
      const now = Date.now();
      if (now - lastTap < 300) {
        if (scale <= 1.02) scale = 2;
        else reset();
        clampTranslate();
        apply();
        lastTap = 0;
        return;
      }
      lastTap = now;
    } else if (e.pointerType === "touch") {
      lastTap = 0;
    }

    // 1 Finger => Pan start
    if (pointers.size === 1) {
      panLast = { x: e.clientX, y: e.clientY };
      pinch = null;
    }

    // 2 Finger => Pinch start (WICHTIG: jedes Mal neu)
    if (pointers.size === 2) {
      panLast = null;
      beginPinch();
    }
  });

  zoomImg.addEventListener(
    "pointermove",
    (e) => {
      if (!pointers.has(e.pointerId)) return;

      const prev = pointers.get(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      // PAN (1 Finger)
      if (pointers.size === 1) {
        if (scale <= 1) return;

        const last = panLast || prev;
        const dx = e.clientX - last.x;
        const dy = e.clientY - last.y;

        tx += dx;
        ty += dy;

        panLast = { x: e.clientX, y: e.clientY };

        clampTranslate();
        apply();

        e.preventDefault();
        return;
      }

      // PINCH (2 Finger)
      if (pointers.size === 2) {
        if (!pinch) beginPinch();
        if (!pinch) return;

        const pts = Array.from(pointers.values());
        const m = mid(pts[0], pts[1]);
        const d = dist(pts[0], pts[1]);

        const nextScale = clamp(pinch.startScale * (d / pinch.startDist), minScale, maxScale);
        if (!Number.isFinite(nextScale)) return;

        setScaleFromAnchor(pinch, m, nextScale);

        clampTranslate();
        apply();

        e.preventDefault();
        return;
      }
    },
    { passive: false }
  );

  zoomImg.addEventListener("pointerup", (e) => {
    pointers.delete(e.pointerId);

    // 2 -> 1: neu pan initialisieren
    if (pointers.size === 1) {
      const p = Array.from(pointers.values())[0];
      panLast = p ? { x: p.x, y: p.y } : null;
      pinch = null;
    }

    // 1/2 -> 0: Ende, ggf. snap-back
    if (pointers.size === 0) {
      panLast = null;
      pinch = null;

      if (scale < 1.02) {
        reset();
        apply();
      } else {
        clampTranslate();
        apply();
      }
    }
  });

  zoomImg.addEventListener("pointercancel", (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size === 0) {
      panLast = null;
      pinch = null;
      clampTranslate();
      apply();
    }
  });

  // Desktop wheel zoom
  overlay.addEventListener(
    "wheel",
    (e) => {
      if (!overlay.classList.contains("open")) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.08 : 0.92;
      scale = clamp(scale * factor, minScale, maxScale);
      clampTranslate();
      apply();
    },
    { passive: false }
  );

  // =========================
  // Zoom Button (body)
  // =========================
  function ensureZoomButton() {
    if (zoomBtn) return;

    zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "gz-zoom-btn";
    zoomBtn.textContent = "Vollbild / Zoom";
    zoomBtn.style.display = "none";
    document.body.appendChild(zoomBtn);

    zoomBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();

      const r = findLightboxRoot();
      if (!r) return;

      const img = findLightboxImg(r);
      const src = largestSrcFromImg(img);
      const altText = img?.getAttribute("alt") || "";
      openZoom(src, altText);
    });
  }

  function updateButtonVisibility() {
    ensureZoomButton();

    if (overlay.classList.contains("open")) {
      zoomBtn.style.display = "none";
      return;
    }

    const root = findLightboxRoot();
    const open = hasItemId() && isOpenVisible(root);
    zoomBtn.style.display = open ? "" : "none";
  }

  // Observe DOM + URL changes
  const obs = new MutationObserver(updateButtonVisibility);
  obs.observe(document.documentElement, { childList: true, subtree: true });

  let lastSearch = location.search;
  setInterval(() => {
    if (location.search !== lastSearch) {
      lastSearch = location.search;
      updateButtonVisibility();
    }
  }, 200);

  setInterval(updateButtonVisibility, 250);

  updateButtonVisibility();
})();

// Travel portraits are separate links. The native gallery anchors still open the lightbox.
(() => {
  const site = window.location;
  if (!site || !/^(?:www\.)?fnwildlifetravel\.de$/.test(site.hostname) || window.self !== window.top) return;
  const travel = /^\/reisen\/(uebersicht|\d{4}-[a-z0-9-]+)(?:\/([a-z0-9-]+))?\/?$/.exec(site.pathname);
  if (!travel || document.body.matches('.sqs-edit-mode,.sqs-edit-mode-active')) return;
  const page = travel[1] + (travel[2] ? '/' + travel[2] : '');
  // Visually verified overview images without descriptive alt text. Require the exact CDN asset.
  const overview = {
    uebersicht: ['f0fc9044-9f48-4068-8aea-b8d9eca56fd9/_7R54757.JPG', 'pharomachrusmocinno'],
    '2024-costarica': ['35bc1048-a48b-4173-9f98-29d13fd145cd/_7R54411-Verbessert-RR-Bearbeitet.JPG', 'agalychniscallidryas'],
  }[page];
  // Evidence of additional animals on a page. These terms never generate links.
  const pending = {
    '2020-wendtorf/haithabu': ['Skudden'],
    '2025-island/reykjavik': ['Seevögel'],
    '2019-griechenland/delphi': ['Katze'],
    '2019-griechenland/meteora': ['Katze'],
    '2020-sizilien/sonstige': ['Ziegen'],
    '2020-kreta/cretamaris': ['Katze'],
    '2021-neapel/vesuv': ['Eidechse'],
    '2021-neapel/capri': ['Ziegen', 'Katze'],
    '2025-island/sonstige': ['Regenbrachvogel', 'Seeschwalbe', 'Zwergmöwen', 'Zaunkönig', 'Rotdrossel', 'Islandpferd', 'Schaf'],
    '2025-nordthailandlaos/chiangmai': ['Eisenschmiedbartvogel', 'Rotohrbülbül', 'Asienkoel', 'Grünrücken-Nektarvogel', 'Schönhörnchen', 'Rotflecken-Isabel'],
    '2025-nordthailandlaos/chiangrai': ['Purpurnektarvogel', 'Schwarzhalsstar'],
    '2025-nordthailandlaos/vangvieng': ['Rotstirnschneidervogel', 'Wasserbüffel', 'Rinder'],
    '2024-costarica/vulkanirazu': ['Großschwanzgrackel'],
    '2024-costarica/cordillera-de-talamanca': ['Vulkanelfe', 'Glitzerbrillantkolibri', 'Berg-Veilchenohr', 'Orangekehl-Elfe', 'Weißkehlnymphe', 'Grünstirn-Brillantkolibri', 'Montezuma-Oropendola'],
    '2024-costarica/corcovado': ['Weißbauchtölpel', 'Schlankdelfin', 'Schneesichler', 'Krabbenreiher', 'Krabbenbussard', 'Tapir', 'Dreifingerfaultier', 'Weißrüsselnasenbär', 'Sackfledermaus', 'Landeinsiedlerkrebs', 'Nacktkehlreiher', 'Amazonasfischer', 'Urutau-Tagschläfer', 'Schwefelmaskentyrann', 'Bischofstangare', 'Streifenbasilisk', 'Helmbasilisk', 'Morphofalter'],
    '2024-costarica/puntarenas': ['Weißwedelhirsch', 'Spitzkrokodile', 'Hühnerfresser', 'Basilisk', 'Schwarzkehltrogon', 'Schlangenhalsvogel', 'Weißstirnamazone', 'Amazonasfischer', 'Zwergsultanshuhn', 'Grünreiher', 'Großschwanzgrackel'],
    '2024-costarica/rincondelavieja': ['Jamaika-Fruchtfledermaus', 'Weißkehl-Elsternhäher', 'Mangroven-Greischeule', 'Langschwanzpipra', 'Ameisenbär', 'Bunthörnchen'],
    '2024-costarica/riobebedero': ['Weißrüsselnasenbär', 'Spitzkrokodil', 'Helmbasilisk', 'Nasenfledermäuse', 'Tovisittiche', 'Nacktkehlreiher', 'Bronzekiebitz', 'Schwarznacken-Stelzenläufer'],
    '2024-costarica/vulkanarenal': ['Zimtflügelspecht', 'Tuberkelhokko', 'Buntkehlsaltator', 'Weißkehl-Würgertangare', 'Schwefelmaskentyrann', 'Passerinitangare', 'Rostbauchguan', 'Greifschwanz', 'Zimtbrustmotmot', 'Lachfalke'],
    '2024-costarica/bocatapada': ['Sanduhr-Laubfrosch', 'Stirnlappenbasilisk', 'Amerikanische Erdschildkröte', 'Schlangenhalsvogel', 'Sommertangare', 'Azurnaschvogel', 'Südoppossum', 'Beutelratte', 'Schieferschwanztrogon', 'Bischofstangare', 'Grauwangenpapagei', 'Amazonasfischer', 'Rallenkranich', 'Silberreiher', 'Moschusente', 'Kahnschnabel', 'Trauertyrann', 'Schläfenfleckspecht', 'Kappennaschvogel', 'Montezuma-Oropendola'],
    '2024-costarica/gandocamanzanillo': ['Zweifingerfaultier', 'Dreifingerfaultier', 'Königs-Schwalbenschwanz', 'Gelbkopfgecko'],
    '2024-costarica/tirimbina': ['Io-Motte', 'Blattschneiderameise', 'Fangschrecke', 'Seidenspinne', 'Glasflügelschmetterling', 'Stirnlappenbasilisk', 'Schlankanolis', 'Rostbauchguan'],
    '2024-costarica/tortuguero': ['Brillenkaiman', 'Stirnlappenbasilisk', 'Nacktkehlreiher', 'Königsspecht', 'Sanderlinge', 'Soldatenara', 'Kahnschnabel', 'Schlangenhalsvogel', 'Rotbrustfischer', 'Zweifarbenfischer', 'Eichhornkuckuck', 'Cayenne-Ralle', 'Montezuma-Oropendola', 'Rallenkranich', 'Silberreiher', 'Grünreiher', 'Schieferschwanztrogon', 'Schwarzbussard', 'Gelbstirn-Blatthühnchen'],
  }[page] || [];
  // The text on these photographs describes the trip, not the pictured animals.
  const pendingPhotos = {
    '2025-nordthailandlaos/sonstige': ['_1230070-Verbessert-RR.JPG'], // grünes Insekt
    '2025-nordthailandlaos/luangprabang': [
      '_7R59635-Verbessert-RR.JPG', // Küken
      '_1200121-Verbessert-RR.JPG', // Wasserbüffel
      '_7R59782-Verbessert-RR.JPG', // Libelle
    ],
    '2025-nordthailandlaos/mekong': [
      '_7R57978-Verbessert-RR.JPG', // Rinder
      '_7R57851-Verbessert-RR.JPG', // Vögel auf den Felsen, Art ungeklärt
    ],
  }[page] || [];
  const pictures = {
    '2025-island/sonstige': { '_1M28985.JPG': 'motacillaalba' },
    '2025-island/dyrholaey': { '_8020813.JPG': 'fraterculaarctica' },
    '2025-island/reykjavik': { '_7311732.JPG': 'megapteranovaeangliae' },
    '2024-costarica/cordillera-de-talamanca': { '_7R54911.JPG': 'pharomachrusmocinno' },
    '2024-costarica/corcovado': {
      '_7R56270.JPG': 'saimirioerstedii', '_7R57054-Verbessert-RR.JPG': 'cebusimitator', 'DSC04106.JPG': 'atelesgeoffroyi',
      'DSC_8380.JPG': 'aramacao', 'DSC_8752.JPG': 'iguanaiguana',
    },
    '2024-costarica/puntarenas': { '_7R58613-Verbessert-RR.JPG': 'ctenosaurasimilis', '_7R58442-Verbessert-RR.JPG': 'aramacao' },
    '2024-costarica/riobebedero': {
      '_7R51186-Verbessert-RR.JPG': 'iguanaiguana', 'S3_20240323_1654T01-Verbessert-SR.JPG': 'ctenosaurasimilis',
      '_7R50921-Verbessert-RR.JPG': 'eumomotasuperciliosa',
    },
    '2024-costarica/rincondelavieja': { '_7R50280-Verbessert-RR.JPG': 'alouattapalliata', 'DSC04668-Verbessert-RR.JPG': 'eumomotasuperciliosa' },
    '2024-costarica/vulkanarenal': {
      '_7R52855-Verbessert-RR.JPG': 'amazonaautumnalis', 'DSC04988-Verbessert-RR.JPG': 'oophagapumilio',
      '_7R51720.JPG': 'ramphastosambiguus',
    },
    '2024-costarica/bocatapada': {
      '_7R54402-Verbessert-RR.JPG': 'agalychniscallidryas', '_7R53945-Verbessert-RR.JPG': 'iguanaiguana',
      '_7R54255-2.JPG': 'atelesgeoffroyi', '_7R54167-2-Verbessert-RR.JPG': 'pteroglossustorquatus',
    },
    '2024-costarica/tirimbina': {
      '_7R54496-2-Verbessert-RR.JPG': 'alouattapalliata', 'DSC06080.JPG': 'dendrobatesauratus', '_7R54550-2-Verbessert-RR.JPG': 'oophagapumilio',
      '_7R54633-2-Verbessert-RR.JPG': 'iguanaiguana', '_7R54478-2.JPG': 'amazonaautumnalis',
      '_7R54666-2.JPG': 'ramphastossulfuratus', '_7R54595-2.JPG': 'ramphastosambiguus',
    },
    '2024-costarica/tortuguero': {
      '_7R55614-2-Verbessert-RR.JPG': 'iguanaiguana', 'DSC_0069-2.JPG': 'atelesgeoffroyi',
      '_7R55948-Verbessert-RR.JPG': 'pteroglossustorquatus', '_7R55844-2-Verbessert-RR.JPG': 'cebusimitator',
    },
  }[page] || {};
  if (!overview && !pending.length && !pendingPhotos.length && !Object.keys(pictures).length) return;
  const labels = {
    motacillaalba: 'Bachstelze', saimirioerstedii: 'Mittelamerikanischer Totenkopfaffe', alouattapalliata: 'Mantelbrüllaffe',
    fraterculaarctica: 'Papageientaucher', megapteranovaeangliae: 'Buckelwal', pharomachrusmocinno: 'Quetzal',
    cebusimitator: 'Panama-Kapuzineraffe', atelesgeoffroyi: 'Geoffroy-Klammeraffe', aramacao: 'Scharlachara',
    iguanaiguana: 'Grüner Leguan', ctenosaurasimilis: 'Schwarzer Leguan', eumomotasuperciliosa: 'Brauenmotmot',
    amazonaautumnalis: 'Rotstirnamazone', oophagapumilio: 'Erdbeerfröschchen', ramphastosambiguus: 'Goldkehltukan',
    agalychniscallidryas: 'Rotaugenlaubfrosch', pteroglossustorquatus: 'Halsbandarassari',
    dendrobatesauratus: 'Goldbaumsteiger', ramphastossulfuratus: 'Fischertukan',
  };
  const main = document.querySelector('main#page');
  if (!main || main.querySelector('[data-fn-travel-portraits]')) return;
  const found = new Map();
  let missing = false;
  const aliases = { iguanaiguana: 'grüne leguan', ctenosaurasimilis: 'schwarze leguan',
    saimirioerstedii: 'totenkopfäffchen', alouattapalliata: 'brüllaffe' };
  for (const image of main.querySelectorAll(overview ? 'img' : 'a.gallery-grid-lightbox-link img')) {
    const url = (image.getAttribute('data-src') || image.src || '').split('?')[0];
    if (overview) {
      const href = '/wildlife/costarica/' + overview[1];
      if (url === 'https://images.squarespace-cdn.com/content/v1/67556be0338df718ea064210/' + overview[0]
          && !main.querySelector('a[href="' + href + '"]')) found.set(labels[overview[1]], href);
      continue;
    }
    const alt = (image.alt || '').toLowerCase();
    if (pending.some(term => alt.includes(term.toLowerCase()))) missing = true;
    const file = url.split('/').pop();
    if (pendingPhotos.includes(file)) missing = true;
    if (!Object.hasOwn(pictures, file)) continue;
    const slug = pictures[file], label = labels[slug];
    const term = aliases[slug] || label.toLowerCase();
    const region = slug === 'motacillaalba' ? 'heimische-tierwelt'
      : ['fraterculaarctica', 'megapteranovaeangliae'].includes(slug) ? 'island' : 'costarica';
    const href = '/wildlife/' + region + '/' + slug;
    if (alt.includes(term) && !main.querySelector('a[href="' + href + '"]')) found.set(label, href);
  }
  if (!found.size && !missing) return;
  const nav = document.createElement(found.size ? 'nav' : 'div');
  nav.setAttribute('data-fn-travel-portraits', '');
  if (found.size) nav.setAttribute('aria-label', 'Tierporträts zur Reise');
  nav.style.cssText = 'background:#fff;color:#161616;padding:2rem 5%;text-align:center';
  const heading = document.createElement('strong');
  heading.textContent = 'Tiere dieser Reise im Porträt';
  if (found.size) nav.append(heading);
  const links = document.createElement('div');
  links.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:center;gap:.5rem 1.5rem;margin-top:.75rem';
  for (const [label, href] of [...found].sort(([a],[b]) => a.localeCompare(b, 'de'))) {
    const link = document.createElement('a');
    link.href = href;
    link.textContent = label;
    link.style.cssText = 'color:#165746;text-decoration:underline;padding:.5rem 0;overflow-wrap:anywhere';
    links.append(link);
  }
  if (found.size) nav.append(links);
  if (missing) {
    const note = document.createElement('p');
    note.textContent = found.size ? 'Weitere Arten werden ergänzt, sobald ihre Artporträts veröffentlicht sind.'
      : 'Die hier gezeigten Tiere verlinken wir, sobald ihre Artporträts veröffentlicht sind.';
    nav.append(note);
  }
  main.append(nav);
})();
