// species-hero-layout.js v1.0.8 — native full-bleed photo and responsive species title.
(function () {
  const route = /^\/wildlife\/(heimische-tierwelt|costarica|island|afrika)\/[a-z0-9-]+\/?$/;
  if (!route.test(window.location.pathname)) return;
  const originalPath = window.location.pathname;
  const previewHost = window.location.origin === "https://vanilla-gerbil-jwnp.squarespace.com";
  const region = originalPath.split("/")[2];
  const marker = "full-bleed-responsive-title-v3";
  const markerName = "data-fn-species-hero";
  const heightName = "--fn-species-hero-header-height";
  const ownerKey = Symbol.for("fn.speciesHeroLayout.v1"); // Stable ownership across layout revisions.
  const headingSelector = "h1, h2, h3, h4, h5, h6";
  const inlineTags = new Set(["SPAN", "STRONG", "EM", "B", "I", "U", "S", "SMALL", "SUB", "SUP", "BR", "WBR"]);
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();

  function knownContentOnly(hero, image, heading, link) {
    function visit(node, textAllowed = false) {
      if (node.nodeType === 3) return textAllowed || !normalize(node.nodeValue);
      if (node.nodeType === 8) return true;
      if (node.nodeType !== 1 || node.getAttributeNames().some((name) =>
        /^(?:on|contenteditable$|tabindex$|role$)/i.test(name))) return false;
      if (node === image) return node.childNodes.length === 0
        && node.getAttribute("usemap") === null && node.getAttribute("ismap") === null;
      if (node.tagName === "STYLE" && !textAllowed) return node.children.length === 0;
      const isTextRoot = node === heading || node === link;
      if (!isTextRoot && (textAllowed ? !inlineTags.has(node.tagName) : node !== hero && node.tagName !== "DIV")) return false;
      return Array.from(node.childNodes).every((child) => visit(child, textAllowed || isTextRoot));
    }
    // CMS wrappers and style nodes stay untouched; only the known title and
    // return link may contain text, and the background owns the only image.
    return visit(hero);
  }

  function init() {
    const main = document.querySelector("main#page");
    const header = document.getElementById("header");
    const hero = main?.querySelector("section.page-section[data-section-id]");
    if (!main || !header || !hero || !document.documentElement || hero[ownerKey] || typeof MutationObserver !== "function") return;

    function inspect() {
      if (previewHost && document.body.classList.contains("sqs-edit-mode-active")) return null;
      const pages = document.querySelectorAll("main#page"), headers = document.querySelectorAll("#header");
      if (window.location.pathname !== originalPath || pages.length !== 1 || pages[0] !== main
          || headers.length !== 1 || headers[0] !== header || !main.contains(hero)) return null;
      for (const id of ["species-output", "species-info", "species-taxonomy", "species-status"]) {
        const nodes = document.querySelectorAll("#" + id);
        if (nodes.length !== 1 || !main.contains(nodes[0]) || hero.contains(nodes[0])) return null;
      }
      if (main.querySelector("section.page-section[data-section-id]") !== hero) return null;
      const children = Array.from(hero.children);
      if (children.length !== 2 || !children[0].classList.contains("section-border")
          || !children[1].classList.contains("content-wrapper")) return null;
      const backgrounds = children[0].querySelectorAll(".section-background");
      const grids = children[1].querySelectorAll(".fluid-engine");
      if (backgrounds.length !== 1 || grids.length !== 1 || backgrounds[0].querySelector("video, iframe, form, button, a, p, input, select, textarea")) return null;
      const images = backgrounds[0].querySelectorAll("img");
      if (images.length !== 1 || !normalize(images[0].getAttribute("src") || images[0].getAttribute("data-src"))) return null;
      const blocks = Array.from(grids[0].children);
      if (blocks.length !== 2 || blocks.some((block) => !block.classList.contains("fe-block"))) return null;
      const [titleBlock, buttonBlock] = blocks;
      const titleContents = titleBlock.querySelectorAll(".sqs-html-content");
      const headings = titleBlock.querySelectorAll(headingSelector);
      if (titleBlock.querySelectorAll(".sqs-block-html").length !== 1 || titleContents.length !== 1
          || headings.length !== 1 || !["H1", "H2", "H3"].includes(headings[0].tagName)
          || !titleContents[0].contains(headings[0]) || !normalize(headings[0].textContent)
          || titleContents[0].children.length !== 1 || titleContents[0].children[0] !== headings[0]
          || normalize(titleContents[0].textContent) !== normalize(headings[0].textContent)
          || titleBlock.querySelector("img, a, p, button, form, iframe, input, select, textarea, video")) return null;
      const links = buttonBlock.querySelectorAll("a[href]");
      if (buttonBlock.querySelectorAll(".sqs-block-button").length !== 1 || links.length !== 1
          || !links[0].classList.contains("sqs-block-button-element")
          || normalize(links[0].textContent).toLocaleLowerCase("de") !== "zurück zur übersicht"
          || buttonBlock.querySelector(headingSelector) || buttonBlock.querySelector("img, p, button, form, iframe, input, select, textarea, video")) return null;
      let target;
      try { target = new URL(links[0].getAttribute("href"), document.baseURI); } catch { return null; }
      const localPreview = previewHost
        && target.origin === window.location.origin && links[0].getAttribute("href") === target.pathname;
      if ((!localPreview && target.origin !== "https://www.fnwildlifetravel.de") || target.search || target.hash
          || target.pathname.replace(/\/$/, "") !== "/wildlife/" + region) return null;
      if (!knownContentOnly(hero, images[0], headings[0], links[0])) return null;
      return hero;
    }

    // An unfamiliar page receives neither layout attributes nor observers.
    if (!inspect()) return;
    let override, replacement, failedImage;
    function photo(img, native = false) {
      let path;
      for (const src of [img.getAttribute("data-src"), img.getAttribute("data-image"), img.getAttribute("src"), !native && img.currentSrc]) {
        if (!src) continue;
        const match = /^https:\/\/images\.squarespace-cdn\.com(\/content\/v1\/[\da-f]{24}\/[\da-f-]+\/fn-[\da-f]{24}-[1-9]\d{0,2}\.(?:jpg|png|webp))(?:\?format=\d+w)?$/.exec(src);
        if (!match || path && path !== match[1]) return null;
        path = match[1];
      }
      return path;
    }
    // Only numeric, image-bound framing instructions are accepted. Never change the lightbox.
    const cropsApplied = new Map();
    function cropValues(output) {
      const raw = output?.getAttribute("data-fn-crops");
      if (!raw || raw.length > 32768) return null;
      try { return JSON.parse(decodeURIComponent(raw)); } catch { return null; }
    }
    function tuple(point) {
      return Array.isArray(point) && point.length === 3 && point.every(Number.isFinite)
        && point[0] >= 0 && point[0] <= 1 && point[1] >= 0 && point[1] <= 1 && point[2] >= 1 && point[2] <= 3;
    }
    function applyCrops(img, target, data) {
      const desired = new Map();
      if (target?.point) desired.set(img, target.point);
      if (data?.gallery && typeof data.gallery === "object") {
        const grids = main.querySelectorAll("div.gallery-grid");
        const figures = grids.length === 1 && grids[0].getAttribute("data-controller") === "GalleryGrid"
          ? grids[0].querySelectorAll("figure.gallery-grid-item") : [];
        if (figures.length <= 200) for (const [index, point] of Object.entries(data.gallery)) {
          if (!/^[1-9]\d{0,2}$/.test(index) || !tuple(point)) continue;
          const images = figures[Number(index)-1]?.querySelectorAll("img");
          if (images?.length === 1 && photo(images[0])) desired.set(images[0],point);
        }
      }
      for (const [node, original] of cropsApplied) if (!desired.has(node)) {
        for (const [key,value,priority] of original) node.style.setProperty(key,value,priority);
        cropsApplied.delete(node);
      }
      for (const [node, [x,y,z]] of desired) {
        const pos = x*100+"% "+y*100+"%";
        const styles = { "object-fit":"cover", "transform-origin":pos, transform:"scale("+z+")" };
        if (node !== img) styles["object-position"] = pos;
        if (!cropsApplied.has(node)) cropsApplied.set(node, Object.keys(styles).map(key =>
          [key,node.style.getPropertyValue(key),node.style.getPropertyPriority(key)]));
        for (const [key,val] of Object.entries(styles)) {
          if (node.style.getPropertyValue(key) !== val || node.style.getPropertyPriority(key) !== "important")
            node.style.setProperty(key,val,"important");
        }
      }
    }
    function devicePosition(img, data) {
      const device = window.innerWidth < 768 ? "mobile" : window.innerWidth <= 1024 ? "tablet" : "desktop";
      const landscape = device === "tablet" && window.innerWidth > window.innerHeight;
      const output = document.getElementById("species-output");
      const index = output.getAttribute("data-fn-hero-index");
      const point = (landscape && data?.hero?.tabletLandscape) || data?.hero?.[device] || (landscape && data?.hero?.desktop);
      if (point && !tuple(point)) return;
      const pair = point ? point.slice(0,2).map(String) : output.getAttribute("data-fn-hero-" + device)?.split(",");
      if (!/^[1-9]\d{0,2}$/.test(index) || pair?.length !== 2 ||
          pair.some(v => !(Number(v) >= 0 && Number(v) <= 1) || String(Number(v)) !== v)) return;
      const grids = main.querySelectorAll("div.gallery-grid");
      if (grids.length !== 1 || grids[0].getAttribute("data-controller") !== "GalleryGrid") return;
      const figures = grids[0].querySelectorAll("figure.gallery-grid-item");
      const photos = figures[Number(index) - 1]?.querySelectorAll("img");
      const path = photo(img, true);
      if (!path || figures.length > 200 || photos?.length !== 1 || path !== photo(photos[0])) return;
      const position = pair.map(v => Number(v) * 100 + "%").join(" ");
      const choice = output.getAttribute("data-fn-hero-" + device + "-index");
      if (choice === null) return { position, point };
      if (!/^[1-9]\d{0,2}$/.test(choice)) return;
      const selected = figures[Number(choice) - 1]?.querySelectorAll("img");
      const file = selected?.length === 1 && photo(selected[0]);
      if (!file || file.split("/")[3] !== path.split("/")[3]) return;
      if (file === path) return { position, point };
      const width = window.innerWidth * (window.devicePixelRatio || 1);
      const size = [750, 1000, 1500, 2500].find(n => n >= width) || 2500;
      const url = "https://images.squarespace-cdn.com" + file + "?format=" + size + "w";
      if (failedImage !== url) return { position, url, point };
    }
    function selectPhoto(img, url) {
      if (replacement && (replacement.img !== img || replacement.url !== url)) {
        const old = replacement;
        replacement = null;
        old.img.removeEventListener("error", old.onError);
        if (old.img.getAttribute("srcset") === old.url) {
          if (old.original === null) old.img.removeAttribute("srcset");
          else old.img.setAttribute("srcset", old.original);
        }
      }
      if (!url || replacement) return;
      const onError = () => {
        if (replacement?.img !== img || replacement.url !== url) return;
        failedImage = url;
        focus(null);
      };
      replacement = { img, original: img.getAttribute("srcset"), url, onError };
      img.addEventListener("error", onError);
      img.setAttribute("srcset", url);
    }
    function focus(img) {
      const data = img && cropValues(document.getElementById("species-output"));
      const key = "object-position", target = img && devicePosition(img, data), position = target?.position;
      applyCrops(img, target, data);
      selectPhoto(img, target?.url);
      if (override && (override.img !== img || !position)) {
        override.img.style.setProperty(key, override.value, override.priority);
        override = null;
      }
      if (!position) return;
      const style = img.style;
      override ??= { img, value: style.getPropertyValue(key), priority: style.getPropertyPriority(key) };
      if (override.position !== position || style.getPropertyValue(key) !== override.applied
          || style.getPropertyPriority(key) !== "important") style.setProperty(key, position, "important");
      override.applied = style.getPropertyValue(key);
      override.position = position;
    }
    let paused = true, frame = null;
    function apply() {
      if (paused) return;
      const valid = inspect();
      const height = Math.ceil(header.getBoundingClientRect().height);
      if (!valid || !Number.isFinite(height) || height <= 0) {
        focus(null);
        if (hero.getAttribute(markerName) === marker) hero.removeAttribute(markerName);
        return;
      }
      const value = height + "px";
      focus(hero.querySelector("img"));
      if (hero.style.getPropertyValue(heightName) !== value) hero.style.setProperty(heightName, value);
      if (hero.getAttribute(markerName) !== marker) hero.setAttribute(markerName, marker);
    }
    function schedule() {
      if (paused || frame !== null) return;
      frame = window.requestAnimationFrame(() => { frame = null; apply(); });
    }
    const headerObserver = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    const structureObserver = new MutationObserver((records) => {
      if (records.some((record) => record.type !== "attributes"
          || ![markerName, "style"].includes(record.attributeName) || record.target === override?.img)) schedule();
    });
    function connect() {
      if (!paused) return;
      paused = false;
      apply();
      headerObserver?.observe(header);
      structureObserver.observe(hero, {
        childList: true, subtree: true, characterData: true, attributes: true,
      });
      // Module removal, duplicate IDs and replaced page/header anchors can occur
      // outside the hero. Do not wait for a coincidental resize to revoke it.
      structureObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
        attributeFilter: ["id", "data-fn-crops", "data-fn-hero-index", "data-fn-hero-mobile", "data-fn-hero-tablet",
          "data-fn-hero-mobile-index", "data-fn-hero-tablet-index", "data-src", "src"] });
      if (previewHost) structureObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
      window.addEventListener("resize", schedule, { passive: true });
    }
    function pause() {
      paused = true;
      headerObserver?.disconnect();
      structureObserver.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame !== null) { window.cancelAnimationFrame(frame); frame = null; }
    }
    hero[ownerKey] = { pause };
    header.querySelectorAll("img").forEach((image) => {
      if (!image.complete) image.addEventListener("load", schedule, { once: true });
    });
    document.fonts?.ready.then(schedule);
    window.addEventListener("pagehide", pause);
    window.addEventListener("pageshow", () => { if (paused) connect(); });
    connect();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
