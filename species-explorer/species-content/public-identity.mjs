export const PUBLIC_SPECIES_ALIASES_FILE = "species-public-aliases.json";

const host = "https://www.fnwildlifetravel.de";
const segment = "[a-z0-9]+(?:-[a-z0-9]+)*";
const slugPattern = new RegExp(`^${segment}$`, "u");
const artPath = new RegExp(`^/wildlife/(?:${segment}/)?${segment}$`, "u");
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isSlug = value => typeof value === "string" && value.length <= 120 && slugPattern.test(value);
const mediaSlots = new Set(["map.jpg", "portrait.webp", "portrait.json", "sound.mp3", "credits.json", "spectrogram.webp"]);

export function safePublicAssetFolder(value) {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 255
    && value === value.trim() && !/[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(value)
    && !/[. ]$/u.test(value) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value)
    && !["__proto__", "prototype", "constructor"].includes(value.toLowerCase());
}

const folded = name => name.normalize("NFC").toLocaleLowerCase("de");

function checked(condition, message) {
  if (!condition) throw new Error(message);
}

function publicArtUrl(value, slug) {
  checked(typeof value === "string" && value.length <= 420, "Die öffentliche Artadresse ist ungültig.");
  const url = new URL(value);
  checked(url.origin === host && value === `${host}${url.pathname}` && artPath.test(url.pathname)
    && (!slug || url.pathname.split("/").at(-1) === slug), "Die öffentliche Artadresse gehört nicht zur geprüften FN-Art.");
  return url.href;
}

/** Public-only history. Each present and former slug belongs to exactly one catalog identity. */
export function validatePublicSpeciesAliases(value = { version: 1, species: {} }) {
  checked(isObject(value) && Object.keys(value).every(key => ["version", "species", "media"].includes(key))
    && value.version === 1 && isObject(value.species)
    && Object.keys(value.species).length <= 20000, "Das öffentliche Artadressenregister ist ungültig.");
  const owners = new Set();
  const species = Object.fromEntries(Object.entries(value.species).map(([id, entry]) => {
    checked(isSlug(id) && isObject(entry) && Object.keys(entry).length === 4 && isSlug(entry.slug)
      && Array.isArray(entry.aliases) && entry.aliases.length <= 100
      && entry.aliases.every(isSlug) && !entry.aliases.includes(id) && !entry.aliases.includes(entry.slug)
      && new Set(entry.aliases).size === entry.aliases.length,
    "Eine Art hat mehrdeutige oder ungültige öffentliche Kennungen.");
    const catalogUrl = publicArtUrl(entry.catalogUrl, id), url = publicArtUrl(entry.url, entry.slug);
    for (const alias of new Set([id, entry.slug, ...entry.aliases])) {
      checked(!owners.has(alias), "Eine öffentliche Artkennung ist mehreren Arten zugeordnet.");
      owners.add(alias);
    }
    return [id, { slug: entry.slug, aliases: [...entry.aliases], url, catalogUrl }];
  }));
  if (!Object.hasOwn(value, "media")) return { version: 1, species };
  checked(isObject(value.media) && Object.keys(value.media).length <= 20000, "Das öffentliche Register früherer Medienordner ist ungültig.");
  const previousFolders = new Set();
  const media = Object.fromEntries(Object.entries(value.media).map(([name, entry]) => {
    checked(safePublicAssetFolder(name) && isObject(entry) && Object.keys(entry).length === 2 && safePublicAssetFolder(entry.folder)
      && !previousFolders.has(folded(name)) && isObject(entry.files) && Object.keys(entry.files).length > 0,
    "Ein früherer Artmedienordner ist mehrdeutig oder ungültig.");
    previousFolders.add(folded(name));
    const files = Object.fromEntries(Object.entries(entry.files).map(([filename, file]) => {
      checked(mediaSlots.has(filename) && isObject(file) && Object.keys(file).length === 2
        && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/u.test(file.sha256)
        && Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= 20 * 1024 * 1024,
      "Eine frühere Artdatei besitzt keinen gültigen Größen- und Hashbeleg.");
      return [filename, { bytes: file.bytes, sha256: file.sha256 }];
    }));
    return [name, { folder: entry.folder, files }];
  }));
  checked(Object.values(media).every(entry => !previousFolders.has(folded(entry.folder))),
    "Ein früherer Medienordner darf nur auf die aktuelle Medienablage derselben Art verweisen.");
  return { version: 1, species, media };
}

/** Verify the first hop only. Requests remain on the fixed public FN site. */
export async function verifyWebsiteSpeciesAlias(record, { fetchImpl = globalThis.fetch } = {}) {
  const prior = publicArtUrl(record.catalogUrl), target = publicArtUrl(record.url);
  if (prior === target) return true;
  const response = await fetchImpl(prior, { redirect: "manual", credentials: "omit", cache: "no-store",
    headers: { Accept: "text/html", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(8000) });
  try {
    const destination = response.headers.get("location");
    return [301, 308].includes(response.status) && !response.redirected && (!response.url || response.url === prior)
      && Boolean(destination) && new URL(destination, prior).href === target;
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

/** Export consumed the canonical URL. Keep the installed app's ID and functional original link. */
export function bindPublicSpeciesCatalogIdentity(entry, id, record) {
  checked(entry.id === record.slug && entry.websiteUrl === record.url,
    "Die exportierte Art passt nicht zur bestätigten neuen Website-Adresse.");
  for (const file of [entry.media.portrait, entry.media.map, ...entry.media.sounds, entry.media.spectrogram, ...entry.media.gallery]) {
    if (!file) continue;
    checked(file.id.startsWith(`${entry.id}:`), "Ein öffentliches Medium ist der falschen Art zugeordnet.");
    file.id = `${id}${file.id.slice(entry.id.length)}`;
  }
  entry.id = id;
  entry.websiteUrl = record.catalogUrl;
}
