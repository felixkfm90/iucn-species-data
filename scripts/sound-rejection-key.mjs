function decodeComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeCommonsTitle(value) {
  let title = decodeComponent(String(value ?? "").trim())
    .replace(/[?#].*$/, "")
    .replaceAll(" ", "_")
    .normalize("NFC");
  const fileIndex = title.toLocaleLowerCase("de").lastIndexOf("file:");
  if (fileIndex >= 0) title = title.slice(fileIndex + 5);
  title = title.replace(/^\/+|\/+$/g, "");
  return title ? `File:${title}` : "";
}

function commonsTitleFromValue(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    const pathname = decodeComponent(url.pathname);
    const wikiMatch = pathname.match(/\/wiki\/(?:File|Datei):(.+)$/i);
    if (wikiMatch) return normalizeCommonsTitle(wikiMatch[1]);
    const finalSegment = pathname.split("/").filter(Boolean).pop();
    if (finalSegment) return normalizeCommonsTitle(finalSegment);
  } catch {
    // Der Wert kann bereits ein Commons-Titel statt einer URL sein.
  }
  return normalizeCommonsTitle(raw);
}

export function normalizeSoundRejectionKey(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const separator = raw.indexOf(":");
  if (separator < 0) return raw;
  const source = raw.slice(0, separator).trim().toLocaleLowerCase("de");
  const identity = raw.slice(separator + 1).trim();
  if (source === "wikimedia-commons") {
    const title = commonsTitleFromValue(identity);
    return title ? `${source}:${title}` : "";
  }
  return `${source}:${identity}`;
}

export function commonsSoundRejectionKey(hit = {}) {
  const identity = hit.title || hit.descriptionUrl || hit.fileUrl || hit.mp3Url || "unknown";
  return normalizeSoundRejectionKey(`wikimedia-commons:${identity}`);
}

export function knownSoundRejectionKey(credits) {
  const explicit = normalizeSoundRejectionKey(credits?.rejectionKey);
  if (explicit) return explicit;
  const source = String(credits?.source ?? "").toLowerCase();
  const url = String(credits?.url ?? "").trim(), notes = String(credits?.notes ?? "");
  const xenoMatch = url.match(/xeno-canto\.org\/(\d+)/i) || notes.match(/xeno-canto\.org\/(\d+)/i);
  if (source.includes("xeno") && xenoMatch) return `xeno-canto:${xenoMatch[1]}`;
  if (source.includes("wikimedia") && (url || notes.trim())) return normalizeSoundRejectionKey(`wikimedia-commons:${url || notes}`);
  if (source.includes("inaturalist")) {
    const observation = notes.match(/Observation=([^|\s]+)/i)?.[1] ?? "";
    const sound = notes.match(/sound=([^|\s]+)/i)?.[1] ?? "";
    if (observation || sound) return `inaturalist:${observation}:${sound || url}`;
  }
  return "";
}

export function currentSoundSourceRejected(credits, rejectedSources) {
  const key = knownSoundRejectionKey(credits);
  return Boolean(key && Array.isArray(rejectedSources) && rejectedSources.some(entry => normalizeSoundRejectionKey(entry?.key) === key));
}

export function proposedSoundRejectionKey(credits) {
  const key = knownSoundRejectionKey(credits);
  return key.length <= 1000 && /^(xeno-canto|wikimedia-commons|inaturalist):.+/u.test(key) ? key : "";
}
