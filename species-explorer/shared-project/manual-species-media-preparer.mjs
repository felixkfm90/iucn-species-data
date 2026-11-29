import { readFile, writeFile } from "node:fs/promises";
import { inspectJpeg, inspectPng, inspectWebp } from "../../scripts/image-header.mjs";
import { validateImageDecode } from "../../scripts/image-validation.mjs";
import { inspectCompleteMp3Buffer } from "../../scripts/audio-format.mjs";
import { validateAudioDecode } from "../../scripts/audio-validation.mjs";
import { renderPortrait } from "../../scripts/portrait-renderer.mjs";
import { renderSpectrogram, resolveFfmpegPath } from "../../scripts/spectrogram-renderer.mjs";
import { probeSoundDuration, renderSoundSegments } from "../../scripts/sound-segment-editor.mjs";
import { normalizeMapUploadToJpeg } from "../media-assets.mjs";
import { createManagedTempSession } from "../temp-session.mjs";
import { check } from "./errors.mjs";
import { NORMAL_MEDIA_LIMITS, NORMAL_MEDIA_MIMES } from "./normal-media.mjs";
import { digest } from "./security.mjs";

async function preparePortrait(buffer, repoRoot) {
  const format = [["webp", inspectWebp], ["png", inspectPng], ["jpeg", inspectJpeg]]
    .find(([, inspect]) => inspect(buffer).valid)?.[0];
  check(format, 400, "invalid_manual_species_image", "Bitte eine gültige JPEG-, PNG- oder WebP-Datei auswählen.");
  const original = await validateImageDecode(buffer, { format, repoRoot });
  const session = await createManagedTempSession({ repoRoot });
  try {
    const inputPath = await session.filePath(`source.${format}`);
    const outputPath = await session.filePath("portrait.webp");
    await writeFile(inputPath, buffer, { flag: "wx" });
    await renderPortrait({ inputPath, outputPath, ffmpegPath: resolveFfmpegPath({ repoRoot }) });
    const portrait = await readFile(outputPath);
    const product = await validateImageDecode(portrait, { format: "webp", repoRoot });
    return { buffer: portrait, originalFormat: format, originalWidth: original.width, originalHeight: original.height,
      productWidth: product.width, productHeight: product.height };
  } finally {
    await session.close();
  }
}

function selectedFile(originalName, base64, maxBytes) {
  check(typeof originalName === "string"
    && originalName.length > 0 && originalName.length <= 255 && !/[\/\\\u0000-\u001f\u007f]/u.test(originalName)
    && typeof base64 === "string" && base64.length <= Math.ceil(maxBytes / 3) * 4,
  400, "invalid_manual_species_media", `Bitte eine einzelne Datei bis ${maxBytes / (1024 * 1024)} MB auswählen.`);
  const buffer = Buffer.from(base64, "base64");
  check(buffer.length > 0 && buffer.length <= maxBytes && buffer.toString("base64") === base64,
    400, "invalid_manual_species_media", "Die ausgewählte Datei ist leer, unvollständig oder zu groß.");
  return buffer;
}

export function preparedFile(slot, buffer) {
  const mimeType = slot === "credits.json" ? "application/json" : NORMAL_MEDIA_MIMES[slot];
  return { slot, buffer, metadata: { sha256: digest(buffer), bytes: buffer.length, mimeType } };
}

export async function prepareManualSpeciesMedia({ slot, originalName, imageBase64, repoRoot }) {
  check(["portrait.webp", "map.jpg"].includes(slot), 400, "invalid_manual_species_image", "Bitte eine Karte oder ein Artporträt auswählen.");
  const source = selectedFile(originalName, imageBase64, NORMAL_MEDIA_LIMITS.imageBytes);
  try {
    if (slot === "map.jpg") {
      const { buffer } = await normalizeMapUploadToJpeg({ buffer: source, originalName, repoRoot });
      return preparedFile(slot, buffer);
    }
    const { buffer, ...portraitDimensions } = await preparePortrait(source, repoRoot);
    return { ...preparedFile(slot, buffer), portraitDimensions };
  } catch (error) {
    check(false, 400, "invalid_manual_species_image", error.message || "Die ausgewählte Bilddatei konnte nicht verarbeitet werden.");
  }
}

export async function prepareManualSpeciesSound({ originalName, audioBase64, repoRoot, signal }) {
  const sound = selectedFile(originalName, audioBase64, NORMAL_MEDIA_LIMITS.soundBytes);
  check(/\.mp3$/iu.test(originalName), 400, "invalid_manual_species_audio", "Bitte eine MP3-Aufnahme auswählen.");
  return prepareSpeciesSoundFiles({ sound, repoRoot, signal });
}

/** Render a new WebP from the checked MP3 while keeping the supplied recording bytes. */
export async function prepareSpeciesSoundFiles({ sound, repoRoot, signal }) {
  check(Buffer.isBuffer(sound) && sound.length > 0 && sound.length <= NORMAL_MEDIA_LIMITS.soundBytes,
    400, "invalid_manual_species_audio", "Die Aufnahme ist leer oder überschreitet die zulässige Größe.");
  try {
    inspectCompleteMp3Buffer(sound);
    await validateAudioDecode(sound, { repoRoot, signal });
  } catch (error) {
    check(!signal?.aborted, 409, "species_enrichment_cancelled", "Die Artvorbereitung wurde abgebrochen.");
    check(false, 400, "invalid_manual_species_audio", error.message || "Die ausgewählte Aufnahme konnte nicht gelesen werden.");
  }
  const session = await createManagedTempSession({ repoRoot });
  try {
    const inputPath = await session.filePath("sound.mp3"), outputPath = await session.filePath("spectrogram.webp");
    await writeFile(inputPath, sound, { flag: "wx" });
    await renderSpectrogram({ inputPath, outputPath, ffmpegPath: resolveFfmpegPath({ repoRoot }), signal });
    const spectrum = await readFile(outputPath);
    await validateImageDecode(spectrum, { format: "webp", repoRoot });
    return [preparedFile("sound.mp3", sound), preparedFile("spectrogram.webp", spectrum)];
  } finally {
    await session.close();
  }
}

export async function prepareTrimmedSpeciesSound({ original, segments, repoRoot, signal }) {
  check(Buffer.isBuffer(original) && original.length > 0 && original.length <= NORMAL_MEDIA_LIMITS.soundBytes, 409,
    "species_sound_trim_source_changed", "Die gebundene Originalaufnahme ist unvollständig.");
  inspectCompleteMp3Buffer(original);
  const session = await createManagedTempSession({ repoRoot });
  try {
    const inputPath = await session.filePath("original.mp3");
    const outputPath = await session.filePath("cut.mp3");
    const spectrumPath = await session.filePath("spectrogram.webp");
    const ffmpegPath = resolveFfmpegPath({ repoRoot });
    await writeFile(inputPath, original, { flag: "wx" });
    const durationSeconds = await probeSoundDuration({ inputPath, ffmpegPath, signal });
    let result;
    try {
      const selection = segments.map(({ start, end }) => ({ start, end: end ?? durationSeconds }));
      result = await renderSoundSegments({ inputPath, outputPath, durationSeconds, segments: selection, ffmpegPath, signal });
    } catch (error) {
      check(!signal?.aborted, 409, "species_enrichment_cancelled", "Die Schnittvorschau wurde abgebrochen.");
      check(false, 400, "invalid_species_sound_trim", error.message);
    }
    await renderSpectrogram({ inputPath: outputPath, outputPath: spectrumPath, ffmpegPath, signal });
    const [sound, spectrum] = await Promise.all([readFile(outputPath), readFile(spectrumPath)]);
    inspectCompleteMp3Buffer(sound);
    await validateAudioDecode(sound, { repoRoot, signal });
    await validateImageDecode(spectrum, { format: "webp", repoRoot, signal });
    return { media: [preparedFile("sound.mp3", sound), preparedFile("spectrogram.webp", spectrum)],
      originalDuration: durationSeconds, outputDuration: result.outputDuration, segments: result.segments };
  } finally {
    await session.close();
  }
}
