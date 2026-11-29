import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createManagedTempSession } from "./temp-session.mjs";
import { promisify } from "node:util";

import { inspectMp3Buffer } from "../scripts/audio-format.mjs";
import { iucnBrowserAccessError } from "../scripts/iucn-map-access.mjs";
import {
  buildPortraitPrompt,
  MAX_PORTRAIT_INSTRUCTIONS_LENGTH,
  portraitPromptSha256,
  validatePortraitOptions,
} from "../scripts/portrait-generator.mjs";
import { resolveFfmpegPath } from "../scripts/spectrogram-renderer.mjs";
import { assertPublicHttpUrl, isPrivateNetworkAddress } from "./request-security.mjs";
import { validateImageDecode } from "../scripts/image-validation.mjs";

const APP_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(APP_DIR, "..");
const MAX_MAP_BYTES = 20 * 1024 * 1024;
const MAP_SOURCE_FETCH_TIMEOUT_MS = 30_000;
const MAP_SOURCE_POWERSHELL_RETRY_ATTEMPTS = 3;
const MAP_SOURCE_POWERSHELL_RETRY_DELAY_MS = 1500;
const MAX_SOUND_BYTES = 50 * 1024 * 1024;
const MAX_PORTRAIT_BYTES = 20 * 1024 * 1024;
export { MAX_PORTRAIT_INSTRUCTIONS_LENGTH };
const execFileAsync = promisify(execFile);

export function inspectJpeg(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new Error("JPEG-Datei ist zu klein oder unlesbar");
  }
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
    throw new Error("Dateisignatur ist kein JPEG");
  }

  const startOfFrameMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
    0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) break;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      throw new Error("JPEG-Struktur ist beschädigt");
    }
    if (startOfFrameMarkers.has(marker)) {
      if (segmentLength < 7) throw new Error("JPEG-Bildinformationen sind unvollständig");
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (!width || !height) throw new Error("JPEG-Abmessungen sind ungültig");
      return { width, height };
    }
    offset += segmentLength;
  }
  throw new Error("JPEG-Abmessungen konnten nicht gelesen werden");
}

export function inspectPng(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (
    !Buffer.isBuffer(buffer)
    || buffer.length < 24
    || !buffer.subarray(0, 8).equals(signature)
    || buffer.subarray(12, 16).toString("ascii") !== "IHDR"
  ) {
    throw new Error("Dateisignatur ist kein gültiges PNG");
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!width || !height) throw new Error("PNG-Abmessungen sind ungültig");
  return { width, height };
}

export function inspectMp3(buffer) {
  return inspectMp3Buffer(buffer);
}

export function inspectWebp(buffer) {
  if (
    !Buffer.isBuffer(buffer)
    || buffer.length < 12
    || buffer.subarray(0, 4).toString("ascii") !== "RIFF"
    || buffer.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    throw new Error("Datei ist kein gültiges WebP");
  }
  const chunk = buffer.subarray(12, 16).toString("ascii");
  let width = 0;
  let height = 0;
  if (chunk === "VP8X" && buffer.length >= 30) {
    width = 1 + buffer.readUIntLE(24, 3);
    height = 1 + buffer.readUIntLE(27, 3);
  } else if (chunk === "VP8L" && buffer.length >= 25 && buffer[20] === 0x2f) {
    width = 1 + buffer[21] + ((buffer[22] & 0x3f) << 8);
    height = 1 + (buffer[22] >> 6) + (buffer[23] << 2) + ((buffer[24] & 0x0f) << 10);
  } else if (
    chunk === "VP8 "
    && buffer.length >= 30
    && buffer[23] === 0x9d
    && buffer[24] === 0x01
    && buffer[25] === 0x2a
  ) {
    width = buffer.readUInt16LE(26) & 0x3fff;
    height = buffer.readUInt16LE(28) & 0x3fff;
  }
  return {
    signature: "RIFF/WEBP",
    ...(width && height ? { width, height } : {}),
  };
}

function inspectPortraitImage(buffer, originalName) {
  const extension = extname(String(originalName ?? "")).toLocaleLowerCase("en");
  if (extension === ".png") {
    return { format: "png", ...inspectPng(buffer) };
  }
  if (extension === ".jpg" || extension === ".jpeg") {
    return { format: "jpeg", ...inspectJpeg(buffer) };
  }
  if (extension === ".webp") {
    const inspected = inspectWebp(buffer);
    if (!inspected.width || !inspected.height) {
      throw new Error("WebP-Abmessungen konnten nicht gelesen werden");
    }
    return { format: "webp", width: inspected.width, height: inspected.height };
  }
  throw new Error("Es sind nur PNG-, JPEG- oder WebP-Dateien erlaubt");
}

function inspectMapUploadImage(buffer, originalName) {
  const extension = extname(String(originalName ?? "")).toLocaleLowerCase("en");
  if (extension === ".png") {
    return { format: "png", ...inspectPng(buffer) };
  }
  if (extension === ".jpg" || extension === ".jpeg") {
    return { format: "jpeg", ...inspectJpeg(buffer) };
  }
  throw new Error("Es sind nur JPEG- oder PNG-Dateien erlaubt");
}

export async function renderMapJpeg({
  inputPath,
  outputPath,
  ffmpegPath = resolveFfmpegPath(),
}) {
  await mkdir(dirname(outputPath), { recursive: true });
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    inputPath,
    "-frames:v",
    "1",
    "-q:v",
    "2",
    outputPath,
  ];

  const run = await new Promise((resolveRun) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      resolveRun({ status: 1, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (status) => {
      resolveRun({ status: Number.isInteger(status) ? status : 1, stderr });
    });
  });
  if (run.status !== 0) {
    const error = new Error(
      `Karte konnte nicht nach JPEG konvertiert werden: ${run.stderr.trim() || `ffmpeg exit ${run.status}`}`,
    );
    error.code = "MAP_RENDER_FAILED";
    throw error;
  }

  const outputStat = await stat(outputPath);
  return {
    outputBytes: outputStat.size,
    ffmpegPath,
  };
}

export function validatePortraitPreviewPayload(payload, species) {
  const originalName = String(payload?.originalName ?? "").trim();
  const imageBase64 = String(payload?.imageBase64 ?? "").trim();
  const additionalInstructions = String(payload?.additionalInstructions ?? "").trim();
  const portraitOptionValidation = validatePortraitOptions(payload?.portraitOptions);
  const taxonomyClass = String(
    payload?.taxonomyClass ?? species?.taxonomy?.className ?? species?.taxonomyClass ?? "",
  ).trim().slice(0, 120);
  const errors = [];
  errors.push(...portraitOptionValidation.errors);
  if (!originalName) errors.push("Dateiname fehlt");
  if (!imageBase64) errors.push("Bilddatei fehlt");
  if (additionalInstructions.length > MAX_PORTRAIT_INSTRUCTIONS_LENGTH) {
    errors.push(
      `Zusätzliche Hinweise dürfen maximal ${MAX_PORTRAIT_INSTRUCTIONS_LENGTH} Zeichen enthalten`,
    );
  }
  let buffer = Buffer.alloc(0);
  let image = null;
  if (imageBase64) {
    try {
      buffer = Buffer.from(imageBase64, "base64");
      if (!buffer.length) throw new Error("Bilddatei ist leer");
      if (buffer.length > MAX_PORTRAIT_BYTES) {
        throw new Error("Bilddatei darf maximal 20 MB groß sein");
      }
      image = inspectPortraitImage(buffer, originalName);
      if (image.width < 800 || image.height < 1000) {
        throw new Error("Bild muss mindestens 800 × 1000 Pixel groß sein");
      }
      const ratio = image.width / image.height;
      if (Math.abs(ratio - 0.8) > 0.025) {
        throw new Error(
          `Bildformat muss 4:5 sein; erkannt wurden ${image.width} × ${image.height} Pixel`,
        );
      }
    } catch (error) {
      errors.push(error.message);
    }
  }
  const prompt = buildPortraitPrompt({
    germanName: species.germanName,
    scientificName: species.scientificName,
    taxonomyClass,
    portraitOptions: portraitOptionValidation.options,
    additionalInstructions,
  });
  return {
    originalName,
    buffer,
    image,
    additionalInstructions,
    portraitOptions: portraitOptionValidation.options,
    taxonomyClass,
    prompt,
    promptSha256: portraitPromptSha256(prompt),
    errors,
  };
}

export function isNonCommercialLicense(value) {
  const normalized = String(value ?? "").toLocaleLowerCase("de");
  return normalized.includes("/by-nc")
    || normalized.includes("noncommercial")
    || normalized.includes("non-commercial");
}

export function validateSoundPreviewPayload(payload, species) {
  const originalName = String(payload?.originalName ?? "").trim();
  const audioBase64 = String(payload?.audioBase64 ?? "").trim();
  const reason = String(payload?.reason ?? "").trim();
  const creditsInput = payload?.credits ?? {};
  const credits = {
    scientific_name: species.scientificName,
    german_name: species.germanName,
    recordist: String(creditsInput.recordist ?? "").trim(),
    country: String(creditsInput.country ?? "").trim(),
    location: String(creditsInput.location ?? "").trim(),
    quality: String(creditsInput.quality ?? "").trim(),
    license: String(creditsInput.license ?? "").trim(),
    source: String(creditsInput.source ?? "").trim(),
    url: String(creditsInput.url ?? "").trim(),
    notes: String(creditsInput.notes ?? "").trim(),
  };
  const errors = [];
  if (!/\.mp3$/i.test(originalName)) errors.push("Es sind nur MP3-Dateien erlaubt");
  if (!audioBase64) errors.push("MP3-Datei fehlt");
  if (reason.length < 5) errors.push("Pflegegrund muss mindestens 5 Zeichen enthalten");
  if (reason.length > 500) errors.push("Pflegegrund darf maximal 500 Zeichen enthalten");
  for (const [key, label, maxLength] of [
    ["recordist", "Aufnahme/Urheber", 500],
    ["source", "Quelle", 500],
    ["url", "Original-URL", 2000],
    ["license", "Lizenz", 2000],
  ]) {
    if (!credits[key]) errors.push(`${label} ist erforderlich`);
    if (credits[key].length > maxLength) errors.push(`${label} ist zu lang`);
  }
  for (const [key, label, maxLength] of [
    ["country", "Land", 240],
    ["location", "Ort", 500],
    ["quality", "Qualität", 120],
    ["notes", "Notizen", 2000],
  ]) {
    if (credits[key].length > maxLength) errors.push(`${label} ist zu lang`);
  }
  for (const [key, label] of [["url", "Original-URL"], ["license", "Lizenz"]]) {
    if (!credits[key]) continue;
    try {
      const parsed = new URL(credits[key]);
      if (!["http:", "https:"].includes(parsed.protocol)) {
        errors.push(`${label} muss mit http:// oder https:// beginnen`);
      }
    } catch {
      errors.push(`${label} ist ungültig`);
    }
  }
  if (errors.length) return { errors };

  let buffer;
  try {
    buffer = Buffer.from(audioBase64, "base64");
  } catch {
    errors.push("MP3-Datei konnte nicht gelesen werden");
    return { errors };
  }
  if (!buffer.length) errors.push("MP3-Datei ist leer");
  if (buffer.length > MAX_SOUND_BYTES) errors.push("MP3-Datei darf maximal 50 MB groß sein");
  let inspection = null;
  if (!errors.length) {
    try {
      inspection = inspectMp3(buffer);
    } catch (error) {
      errors.push(error.message);
    }
  }
  return {
    errors,
    originalName,
    reason,
    credits,
    buffer,
    inspection,
    isNc: isNonCommercialLicense(credits.license),
  };
}

function mapOriginalNameFromSource(source) {
  try {
    const parsed = new URL(source);
    const name = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "");
    return /\.jpe?g$/i.test(name) ? name : "source-url.jpg";
  } catch {
    return "source-url.jpg";
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function isIucnDistributionMapUrl(source) {
  try {
    const parsed = new URL(source);
    return process.platform === "win32"
      && (parsed.hostname.toLowerCase() === "iucnredlist.org" || parsed.hostname.toLowerCase() === "www.iucnredlist.org")
      && parsed.pathname.includes("/api/v4/assessments/")
      && parsed.pathname.endsWith("/distribution_map/jpg");
  } catch {
    return false;
  }
}

function isJpegBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length >= 3
    && buffer[0] === 0xff
    && buffer[1] === 0xd8
    && buffer[2] === 0xff;
}

async function fetchMapPreviewSourceWithPowerShell(source) {
  if (!isIucnDistributionMapUrl(source)) return null;

  const script = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$Uri = $env:IUCN_MAP_URL
$OutFile = $env:IUCN_MAP_OUTFILE
if (-not $Uri -or -not $OutFile) {
  throw 'IUCN_MAP_URL oder IUCN_MAP_OUTFILE fehlt.'
}
$headers = @{
  Accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7'
  'Accept-Language' = 'de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7'
  'Cache-Control' = 'max-age=0'
  'Upgrade-Insecure-Requests' = '1'
  'Sec-Fetch-Dest' = 'document'
  'Sec-Fetch-Mode' = 'navigate'
  'Sec-Fetch-Site' = 'none'
  'Sec-Fetch-User' = '?1'
  'User-Agent' = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
}
try {
  $request = [System.Net.HttpWebRequest]::Create($Uri)
  $request.AllowAutoRedirect = $false
  $request.Timeout = 30000
  $request.ReadWriteTimeout = 30000
  $request.Accept = $headers.Accept
  $request.UserAgent = $headers.'User-Agent'
  foreach ($key in $headers.Keys) {
    if ($key -notin @('Accept', 'User-Agent')) { $request.Headers[$key] = $headers[$key] }
  }
  $response = $request.GetResponse()
  $status = [int]$response.StatusCode
  if ($status -ne 200) { throw "Kartenantwort ist nicht freigegeben (HTTP $status)." }
  $limit = 20 * 1024 * 1024
  if ($response.ContentLength -gt $limit) { throw 'JPEG-Datei darf maximal 20 MB gross sein.' }
  $inputStream = $response.GetResponseStream()
  $outputStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  $buffer = New-Object byte[] 65536
  $received = 0
  while (($read = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
    $received += $read
    if ($received -gt $limit) { throw 'JPEG-Datei darf maximal 20 MB gross sein.' }
    $outputStream.Write($buffer, 0, $read)
  }
  [pscustomobject]@{ status = $status; length = [int64]$received } | ConvertTo-Json -Compress
  exit 0
} catch {
  $status = $null
  if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
  elseif ($response) { $status = [int]$response.StatusCode }
  [pscustomobject]@{ status = $status; error = $_.Exception.Message } | ConvertTo-Json -Compress
  exit 1
} finally {
  if ($outputStream) { $outputStream.Dispose() }
  if ($inputStream) { $inputStream.Dispose() }
  if ($response) { $response.Dispose() }
  if ($request) { $request.Abort() }
}
`.trim();

  let lastMessage = "";
  for (let attempt = 1; attempt <= MAP_SOURCE_POWERSHELL_RETRY_ATTEMPTS; attempt++) {
    const session = await createManagedTempSession({ repoRoot: REPO_ROOT });
    const tempFile = await session.filePath("map.jpg");
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        {
          env: {
            ...process.env,
            IUCN_MAP_URL: source,
            IUCN_MAP_OUTFILE: tempFile,
          },
          maxBuffer: 1024 * 1024,
          timeout: 60_000,
          windowsHide: true,
          encoding: "utf8",
        },
      );
      const info = JSON.parse(String(stdout || "{}"));
      const buffer = existsSync(tempFile) ? await readFile(tempFile) : Buffer.alloc(0);
      if (info.status === 200 && buffer.length >= 10_000 && isJpegBuffer(buffer)) {
        return buffer;
      }
      throw Object.assign(new Error(`IUCN-Kartenantwort ist keine gültige JPEG-Datei (HTTP ${info.status ?? "unbekannt"}).`),
        { code: "IUCN_MAP_INVALID_RESPONSE" });
    } catch (error) {
      if (error.code === "IUCN_MAP_INVALID_RESPONSE") throw error;
      const output = String(error.stdout || error.stderr || "").trim();
      lastMessage = error.message;
      if (output) {
        let parsed;
        try {
          parsed = JSON.parse(output);
          lastMessage = parsed.error || lastMessage;
        } catch {
          lastMessage = output.slice(0, 200);
        }
        if (parsed?.status) {
          throw iucnBrowserAccessError(source, Number(parsed.status)) || new Error(lastMessage);
        }
      }
    } finally {
      await session.close();
    }
    if (attempt < MAP_SOURCE_POWERSHELL_RETRY_ATTEMPTS) {
      await sleep(MAP_SOURCE_POWERSHELL_RETRY_DELAY_MS * attempt);
    }
  }
  throw new Error(
    `IUCN-Karte konnte auch über den Windows-WebRequest-Fallback nicht geladen werden: ${lastMessage || "unbekannter Fehler"}`,
  );
}

async function readMapResponseBody(response, controller, signal) {
  if (!response.body?.getReader) throw new Error("Kartenantwort besitzt keinen lesbaren Downloadstream.");
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0, rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const onAbort = () => {
    rejectAbort(Object.assign(new Error("Kartenabruf wurde abgebrochen."), { name: "AbortError" }));
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      received += value.byteLength;
      if (received > MAX_MAP_BYTES) {
        controller.abort();
        throw new Error("JPEG-Datei darf maximal 20 MB groß sein");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, received);
  } finally {
    signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function requestPublicMapSource(url, { headers, signal }) {
  // Validate the addresses supplied to the actual socket, in addition to
  // validating the initial URL and each redirect before requesting them.
  const lookup = (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, verbatim: true }).then(addresses => {
      if (!addresses.length || addresses.some(({ address }) => isPrivateNetworkAddress(address))) {
        callback(new Error("Private, lokale, Link-Local- oder Metadatenziele sind nicht erlaubt"));
      } else if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    }, callback);
  };
  return new Promise((resolveResponse, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const pending = request(url, { headers, signal, agent: false, lookup }, response => {
      resolveResponse({ status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300,
        headers: new Headers(response.headers), body: Readable.toWeb(response) });
    });
    pending.once("error", reject);
    pending.end();
  });
}

export async function fetchMapPreviewSource(source, {
  fetchImpl = fetch, validateUrl = assertPublicHttpUrl, powerShell = fetchMapPreviewSourceWithPowerShell,
  timeoutMs = MAP_SOURCE_FETCH_TIMEOUT_MS, signal: externalSignal, headers,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAP_SOURCE_FETCH_TIMEOUT_MS) {
    throw new TypeError("Ungültige Zeitgrenze für den Kartenabruf.");
  }
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(Object.assign(new Error("Kartenabruf wurde abgebrochen."), { name: "AbortError" }));
  signal.addEventListener("abort", onAbort, { once: true });
  let receivedHttpResponse = false;
  let transportFailure = false;
  let response;
  try {
    signal.throwIfAborted();
    let parsed = await Promise.race([validateUrl(source), aborted]);
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      try {
        response = await Promise.race([fetchImpl(parsed, {
          redirect: "manual",
          signal,
          headers: headers ?? {
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
            "Accept-Language": "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7",
            "Cache-Control": "max-age=0",
            "Upgrade-Insecure-Requests": "1",
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
          },
        }), aborted]);
      } catch (error) {
        const code = String(error.cause?.code || error.code || "");
        transportFailure = ["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT",
          "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "ERR_SSL_WRONG_VERSION_NUMBER",
          "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR"].includes(code);
        throw error;
      }
      receivedHttpResponse = true;
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      if (!location) throw new Error("Karten-URL lieferte eine Weiterleitung ohne Ziel");
      if (redirects === 5) throw new Error("Karten-URL enthält zu viele Weiterleitungen");
      await response.body?.cancel();
      parsed = await Promise.race([validateUrl(new URL(location, parsed)), aborted]);
    }
    if (!response.ok) {
      throw iucnBrowserAccessError(source, response.status) || iucnBrowserAccessError(parsed, response.status)
        || new Error(`Karten-URL konnte nicht geladen werden (HTTP ${response.status}).`);
    }
    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > MAX_MAP_BYTES) {
      throw new Error("JPEG-Datei darf maximal 20 MB groß sein");
    }
    const buffer = await readMapResponseBody(response, controller, signal);
    if (isIucnDistributionMapUrl(source) && !isJpegBuffer(buffer)) {
      throw new Error("IUCN-Karten-URL lieferte keine gültige JPEG-Datei.");
    }
    return buffer;
  } catch (error) {
    if (error.code === "IUCN_BROWSER_REQUIRED") throw error;
    if (error.name === "AbortError") {
      throw new Error("Karten-URL hat nicht rechtzeitig geantwortet");
    }
    // A different transport may recover an initial network/TLS failure, but
    // must never retry a denied HTTP response or an untrusted redirect chain.
    if (powerShell && transportFailure && !receivedHttpResponse && !signal.aborted) {
      const fallback = await powerShell(source);
      if (fallback) return fallback;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
    await response?.body?.cancel().catch(() => {});
  }
}

/** Download only public JPEG sources, without browser headers, credentials or alternate transports. */
export async function fetchSharedMapLink(source, {
  signal, repoRoot = REPO_ROOT, fetchImpl = requestPublicMapSource, validateUrl = assertPublicHttpUrl,
} = {}) {
  const buffer = await fetchMapPreviewSource(source, { signal, fetchImpl, validateUrl, powerShell: null,
    headers: { Accept: "image/jpeg, image/*;q=0.8, */*;q=0.1", "Accept-Encoding": "identity" } });
  signal?.throwIfAborted();
  await validateImageDecode(buffer, { format: "jpeg", repoRoot });
  signal?.throwIfAborted();
  const originalName = mapOriginalNameFromSource(source);
  return { buffer, originalName: /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(originalName) || originalName.length > 255 ? "source-url.jpg" : originalName };
}

export async function normalizeMapUploadToJpeg({
  buffer,
  originalName,
  repoRoot,
  mapImageRenderer = renderMapJpeg,
}) {
  const inspected = inspectMapUploadImage(buffer, originalName);
  await validateImageDecode(buffer, { ...inspected, repoRoot });
  if (inspected.format === "jpeg") {
    return {
      buffer,
      dimensions: { width: inspected.width, height: inspected.height },
      inputFormat: "jpeg",
      converted: false,
    };
  }

  const session = await createManagedTempSession({ repoRoot });
  const inputPath = await session.filePath("source.png");
  const outputPath = await session.filePath("map.jpg");
  try {
    await writeFile(inputPath, buffer);
    await mapImageRenderer({
      inputPath,
      outputPath,
      ffmpegPath: resolveFfmpegPath({ repoRoot }),
    });
    const convertedBuffer = await readFile(outputPath);
    const dimensions = inspectJpeg(convertedBuffer);
    await validateImageDecode(convertedBuffer, { format: "jpeg", ...dimensions, repoRoot });
    return {
      buffer: convertedBuffer,
      dimensions,
      inputFormat: inspected.format,
      converted: true,
    };
  } finally {
    await session.close();
  }
}

export async function validateMapPreviewPayload(payload, {
  repoRoot = REPO_ROOT,
  mapImageRenderer = renderMapJpeg,
} = {}) {
  const reason = String(payload?.reason ?? "").trim();
  const source = String(payload?.source ?? "").trim();
  let originalName = String(payload?.originalName ?? "").trim();
  const imageBase64 = String(payload?.imageBase64 ?? "").trim();
  const errors = [];

  if (reason.length < 5) errors.push("Pflegegrund muss mindestens 5 Zeichen enthalten");
  if (reason.length > 500) errors.push("Pflegegrund darf maximal 500 Zeichen enthalten");
  if (source) {
    try {
      const parsed = new URL(source);
      if (!["http:", "https:"].includes(parsed.protocol)) {
        errors.push("Quellen-URL muss mit http:// oder https:// beginnen");
      }
    } catch {
      errors.push("Quellen-URL ist ungültig");
    }
  }
  if (source.length > 2000) errors.push("Quellen-URL darf maximal 2000 Zeichen enthalten");
  if (imageBase64 && !/\.(jpe?g|png)$/i.test(originalName)) {
    errors.push("Es sind nur JPEG- oder PNG-Dateien erlaubt");
  }
  if (!imageBase64 && !source) errors.push("JPEG-/PNG-Datei oder direkter JPEG-Link fehlt");
  if (errors.length) return { errors };

  let buffer;
  let dimensions = null;
  let inputFormat = "";
  let converted = false;
  if (imageBase64) {
    try {
      buffer = Buffer.from(imageBase64, "base64");
    } catch {
      errors.push("Karten-Datei konnte nicht gelesen werden");
      return { errors };
    }
    try {
      const normalized = await normalizeMapUploadToJpeg({
        buffer,
        originalName,
        repoRoot,
        mapImageRenderer,
      });
      buffer = normalized.buffer;
      dimensions = normalized.dimensions;
      inputFormat = normalized.inputFormat;
      converted = normalized.converted;
    } catch (error) {
      errors.push(error.message || "Karten-Datei konnte nicht verarbeitet werden");
    }
  } else {
    try {
      buffer = await fetchMapPreviewSource(source);
      originalName = mapOriginalNameFromSource(source);
    } catch (error) {
      errors.push(error.message || "Karten-URL konnte nicht geladen werden");
      return { errors };
    }
  }
  if (!buffer?.length) errors.push("Karten-Datei ist leer");
  if (buffer?.length > MAX_MAP_BYTES) errors.push("Karten-Datei darf maximal 20 MB groß sein");
  if (!errors.length && !dimensions) {
    try {
      dimensions = inspectJpeg(buffer);
      await validateImageDecode(buffer, { format: "jpeg", ...dimensions, repoRoot });
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { errors, reason, source, originalName, buffer, dimensions, inputFormat, converted };
}
