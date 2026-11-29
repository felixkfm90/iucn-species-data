import { createHash, createPrivateKey, createPublicKey, KeyObject, sign } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoTempLinks } from "../species-explorer/temp-session.mjs";
import { verifyWindowsUpdateManifest } from "../species-explorer/desktop/windows-update-candidate.mjs";
import { decodeWindowsUpdatePolicy, WINDOWS_UPDATE_POLICY_PATH } from "../species-explorer/desktop/windows-update-policy.mjs";
import { isCanonicalWindowsUpdateSetupBasename, WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX } from "../species-explorer/shared-project/windows-update-paths.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const productId = "FN.ArtenExplorer";
const updateHostPath = "program/ArtenExplorerUpdateHost.exe";
const qualificationHostCheck = "Installed Windows update host waits on actual bound test processes and checks the next setup";
const qualificationManifestCheck = "Compiled setup extracts its entire bound payload without opening UI";
const sha256 = /^[a-f0-9]{64}$/;
const gitRevision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const jsonLimit = 8 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function requireRelease(condition, message) {
  if (!condition) throw new Error(message);
}

function localPath(value) {
  requireRelease(typeof value === "string" && path.isAbsolute(value) && !value.includes("\0"), "Für die Updatefreigabe sind absolute lokale Pfade erforderlich.");
  const resolved = path.resolve(value);
  requireRelease(resolved !== path.parse(resolved).root && (process.platform !== "win32" || /^[a-z]:\\/i.test(resolved)
    && resolved.slice(3).split("\\").every(part => part.length > 0 && !/[\x00-\x1f:<>"|?*]|[. ]$/.test(part))),
  "Ein Pfad für die Updatefreigabe ist ungültig.");
  return resolved;
}

function samePath(first, second) {
  return process.platform === "win32" ? first.toLowerCase() === second.toLowerCase() : first === second;
}

function sameIdentity(first, second) {
  return first.dev === second.dev && first.ino === second.ino;
}

function sameFile(first, second) {
  return second.isFile() && second.nlink === 1n && sameIdentity(first, second) && first.size === second.size
    && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

async function ordinaryStat(filename) {
  await assertNoTempLinks(filename);
  requireRelease(samePath(filename, await realpath(filename)), "Ein Pfad für die Updatefreigabe wird umgeleitet.");
  return lstat(filename, { bigint: true });
}

async function withBoundFile(filename, maxBytes, read) {
  const before = await ordinaryStat(filename);
  requireRelease(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt(maxBytes),
    "Eine Freigabedatei besitzt keinen zulässigen Typ oder Umfang.");
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const changed = "Eine Freigabedatei wurde während der Prüfung verändert.";
  try {
    requireRelease(sameFile(before, await file.stat({ bigint: true })), changed);
    const result = await read(file, Number(before.size));
    requireRelease(sameFile(before, await file.stat({ bigint: true })) && sameFile(before, await ordinaryStat(filename)), changed);
    return result;
  } finally { await file.close(); }
}

async function readBoundBytes(filename, maxBytes) {
  return withBoundFile(filename, maxBytes, async (file, bytes) => {
    const buffer = Buffer.alloc(bytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    requireRelease(offset === bytes, "Eine Freigabedatei wurde während der Prüfung verändert.");
    return buffer.subarray(0, offset);
  });
}

async function readExecutable(filename, expectedBytes, writeChunk) {
  return withBoundFile(filename, 4 * 1024 ** 3, async (file, length) => {
    requireRelease(length === expectedBytes, "Die Setup-Größe stimmt nicht mit dem Baubericht überein.");
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, end: length })) {
      bytes += chunk.length;
      hash.update(chunk);
      await writeChunk?.(chunk);
    }
    requireRelease(bytes === length, "Die Setup-Datei wurde während der Prüfung verändert.");
    return { bytes, sha256: hash.digest("hex") };
  });
}

function parseJson(bytes) {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Ein Bau- oder Prüfnachweis enthält ungültiges JSON."); }
}

function positiveInteger(value) { return Number.isSafeInteger(value) && value > 0; }

function manifestEntry(files, filename) {
  const matches = files.filter(file => typeof file?.path === "string" && file.path.toLowerCase() === filename.toLowerCase());
  const [entry] = matches;
  requireRelease(matches.length === 1 && entry.path === filename && entry.kind === "program" && positiveInteger(entry.bytes)
    && typeof entry.sha256 === "string" && sha256.test(entry.sha256), "Im Installationsmanifest fehlt eine eindeutige Update-Dateibindung.");
  return entry;
}

function validateBuild({ build, manifest, manifestBytes, policy, policyBytes, executable }) {
  requireRelease(build?.schemaVersion === 1 && build.productId === productId && build.passed === true && build.preview === false
    && Array.isArray(build.changedSourceDuringBuild) && build.changedSourceDuringBuild.length === 0
    && typeof build.revision === "string" && gitRevision.test(build.revision)
    && typeof build.packageId === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(build.packageId)
    && typeof build.sourceSnapshotSha256 === "string" && sha256.test(build.sourceSnapshotSha256)
    && build.packageId.endsWith(`-u${policy.installedSequence}-${build.sourceSnapshotSha256.slice(0, 16)}`),
  "Die signierte Updatebeschreibung benötigt einen unveränderten regulären Setup-Bau mit Update-Richtlinie.");

  const name = `Arten-Explorer-Setup-${build.packageId}-x64.exe`;
  requireRelease(typeof build.executable?.path === "string" && path.basename(build.executable.path) === name
    && path.basename(executable) === name && positiveInteger(build.executable.bytes)
    && typeof build.executable.sha256 === "string" && sha256.test(build.executable.sha256),
  "Die Setup-Datei ist nicht eindeutig an den Baubericht gebunden.");

  const manifestSha256 = digest(manifestBytes);
  requireRelease(manifest?.schemaVersion === 1 && manifest.productId === productId && manifest.preview === false
    && manifest.architecture === "win32-x64" && manifest.packageId === build.packageId && manifest.revision === build.revision
    && (manifest.programRevision ?? manifest.revision) === (build.programRevision ?? build.revision)
    && manifest.privateDataIncluded === false && manifest.credentialsIncluded === false && Array.isArray(manifest.files)
    && manifest.files.length > 0 && manifest.files.every(entry => Number.isSafeInteger(entry?.bytes) && entry.bytes >= 0)
    && build.manifest?.files === manifest.files.length && build.manifest.sha256 === manifestSha256
    && build.manifest.bytes === manifest.files.reduce((total, entry) => total + entry.bytes, 0),
  "Das Installationsmanifest stimmt nicht mit dem regulären Baubericht überein.");

  const policyEntry = manifestEntry(manifest.files, WINDOWS_UPDATE_POLICY_PATH);
  requireRelease(build.windowsUpdatePolicy?.path === WINDOWS_UPDATE_POLICY_PATH && build.windowsUpdatePolicy.sha256 === policyEntry.sha256
    && build.windowsUpdatePolicy.installedSequence === policy.installedSequence && policyEntry.bytes === policyBytes.length
    && policyEntry.sha256 === digest(policyBytes), "Die Update-Richtlinie stimmt nicht mit dem Installationsmanifest überein.");
  return { manifestSha256, updateHostSha256: manifestEntry(manifest.files, updateHostPath).sha256 };
}

function validateQualification(report, build, { manifestSha256, updateHostSha256 }) {
  requireRelease(report?.schemaVersion === 1 && report.passed === true && report.fixtureRemoved === true && report.ownSessionRemoved === true
    && typeof report.executable === "string" && path.basename(report.executable) === path.basename(build.executable.path)
    && report.executableSha256 === build.executable.sha256 && report.executableBytes === build.executable.bytes
    && report.packageManifestSha256 === manifestSha256 && Array.isArray(report.tests) && report.tests.every(test => test?.passed === true),
  "Der bestandene Paketprüfbericht muss genau diese Setup-Datei und ihr entpacktes Manifest binden.");
  const hostChecks = report.tests.filter(test => test.name === qualificationHostCheck);
  const extractionChecks = report.tests.filter(test => test.name === qualificationManifestCheck);
  requireRelease(hostChecks.length === 1 && hostChecks[0].sha256 === updateHostSha256 && positiveInteger(hostChecks[0].checks) && hostChecks[0].checks >= 3
    && hostChecks[0].productionUiOpened === false && extractionChecks.length === 1 && extractionChecks[0].files === build.manifest.files,
  "Die Paketprüfung bestätigt den entpackten Windows-Updatehelfer oder den vollständigen Dateiinhalt nicht eindeutig.");
}

async function ensureOwnedDirectory(directory, identity) {
  const info = await ordinaryStat(directory);
  requireRelease(info.isDirectory() && sameIdentity(identity, info), "Der eigene Ausgabepfad wurde während der Freigabe verändert.");
}

async function writeExclusive(filename, created, write) {
  const file = await open(filename, "wx", 0o600);
  try {
    const identity = await file.stat({ bigint: true });
    created.push({ filename, identity });
    await write(file);
    await file.sync();
    const written = await file.stat({ bigint: true });
    requireRelease(sameIdentity(identity, written) && sameFile(written, await ordinaryStat(filename)),
      "Eine eigene Freigabedatei wurde während der Bereitstellung verändert.");
  } finally { await file.close(); }
}

async function copyQualifiedSetup(filename, setup, created) {
  await writeExclusive(filename, created, async file => {
    const copied = await readExecutable(setup.source, setup.bytes, async chunk => {
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
        requireRelease(bytesWritten > 0, "Das Setup konnte nicht vollständig bereitgestellt werden.");
        offset += bytesWritten;
      }
    });
    requireRelease(copied.sha256 === setup.sha256, "Die Setup-Datei wurde nach der Prüfung verändert.");
  });
}

async function publishRelease(output, manifest, signature, setup) {
  const parent = path.dirname(output);
  const parentIdentity = await ordinaryStat(parent);
  requireRelease(parentIdentity.isDirectory(), "Das übergeordnete Ausgabeverzeichnis fehlt.");
  await mkdir(output, { mode: 0o700 });
  let outputIdentity, stage, stageIdentity, packages, packagesIdentity;
  const created = [];
  try {
    await ensureOwnedDirectory(parent, parentIdentity);
    outputIdentity = await ordinaryStat(output);
    stage = await mkdtemp(path.join(output, ".prepare-"));
    stageIdentity = await ordinaryStat(stage);
    await writeExclusive(path.join(stage, "manifest.json"), created, file => file.writeFile(manifest));
    await writeExclusive(path.join(stage, "manifest.sig"), created, file => file.writeFile(signature));
    if (setup) {
      packages = path.join(stage, "packages");
      await mkdir(packages, { mode: 0o700 });
      packagesIdentity = await ordinaryStat(packages);
      await copyQualifiedSetup(path.join(packages, setup.name), setup, created);
    }
    await ensureOwnedDirectory(output, outputIdentity);
    await ensureOwnedDirectory(stage, stageIdentity);
    if (packagesIdentity) await ensureOwnedDirectory(packages, packagesIdentity);
    const ready = path.join(output, "files");
    const existing = await lstat(ready).catch(error => { if (error.code !== "ENOENT") throw error; });
    requireRelease(!existing, "Das Ziel für die veröffentlichungsfertigen Dateien wurde bereits belegt.");
    await rename(stage, ready);
    return { manifestPath: path.join(ready, "manifest.json"), signaturePath: path.join(ready, "manifest.sig"),
      ...(setup && { packagePath: path.join(ready, "packages", setup.name) }) };
  } catch (error) {
    try {
      if (stageIdentity) {
        await ensureOwnedDirectory(stage, stageIdentity);
        if (packagesIdentity) await ensureOwnedDirectory(packages, packagesIdentity);
        for (const { filename, identity } of created) {
          const info = await ordinaryStat(filename);
          requireRelease(info.isFile() && info.nlink === 1n && sameIdentity(identity, info), "Eine eigene Entwurfsdatei wurde ausgetauscht.");
          await unlink(filename);
        }
        if (packagesIdentity) await rmdir(packages);
        await rmdir(stage);
      }
      if (outputIdentity) {
        await ensureOwnedDirectory(output, outputIdentity);
        await rmdir(output);
      }
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Die lokale Freigabe wurde angehalten. Die eigene Ausgabe muss geprüft werden.");
    }
    throw error;
  }
}

/** Stage detached metadata and, for a private project release, the exact qualified setup. Inputs stay read-only. */
export async function createSignedWindowsUpdateRelease({ executable, buildReportPath, manifestPath, policyPath, qualificationPath,
  packageUrl, privateKey, output } = {}) {
  const exe = localPath(executable), destination = localPath(output);
  const [buildBytes, manifestBytes, policyBytes, qualificationBytes] = await Promise.all([
    readBoundBytes(localPath(buildReportPath), jsonLimit), readBoundBytes(localPath(manifestPath), jsonLimit),
    readBoundBytes(localPath(policyPath), 8192), readBoundBytes(localPath(qualificationPath), jsonLimit),
  ]);
  const build = parseJson(buildBytes), manifest = parseJson(manifestBytes), policy = decodeWindowsUpdatePolicy(policyBytes);
  const binding = validateBuild({ build, manifest, manifestBytes, policy, policyBytes, executable: exe });
  validateQualification(parseJson(qualificationBytes), build, binding);
  requireRelease(privateKey instanceof KeyObject && privateKey.type === "private" && privateKey.asymmetricKeyType === "ed25519"
    && createPublicKey(privateKey).export({ format: "pem", type: "spki" }) === policy.publicKeyPem,
  "Der private Ed25519-Schlüssel gehört nicht zum öffentlichen Schlüssel der gebundenen Update-Richtlinie.");
  requireRelease(typeof packageUrl === "string" && packageUrl !== policy.manifestUrl && packageUrl !== policy.signatureUrl,
    "Die Paketadresse muss sich von der Updatebeschreibung und der Signatur unterscheiden.");
  const setupName = path.basename(exe);
  if (policy.projectAuthentication) {
    requireRelease(isCanonicalWindowsUpdateSetupBasename(setupName)
      && packageUrl === `${policy.allowedPackageOrigin}${WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX}${setupName}`,
    "Die Paketadresse im privaten Update-Kanal muss dem geprüften Setup-Namen entsprechen.");
  }

  const artifact = await readExecutable(exe, build.executable.bytes);
  requireRelease(artifact.sha256 === build.executable.sha256, "Die Prüfsumme der Setup-Datei stimmt nicht mit dem Baubericht überein.");
  const metadata = { schemaVersion: 1, productId, platform: "win32-x64", channel: "stable", sequence: policy.installedSequence,
    version: build.packageId, package: { url: packageUrl, ...artifact } };
  const authoredManifest = Buffer.from(JSON.stringify(metadata));
  const signature = sign(null, authoredManifest, privateKey);
  verifyWindowsUpdateManifest({ manifestBytes: authoredManifest, signature, publicKey: policy.publicKeyPem,
    installedSequence: policy.installedSequence - 1, allowedPackageOrigin: policy.allowedPackageOrigin });
  const paths = await publishRelease(destination, authoredManifest, signature,
    policy.projectAuthentication ? { source: exe, name: setupName, ...artifact } : null);
  return Object.freeze({ ...paths, sequence: metadata.sequence, setupBytes: artifact.bytes, setupSha256: artifact.sha256 });
}

async function readExternalPrivateKey(filename) {
  const target = localPath(filename);
  const relative = path.relative(projectRoot, target);
  requireRelease(relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative), "Die private Schlüsseldatei gehört außerhalb des Projektordners.");
  let bytes;
  try {
    bytes = await readBoundBytes(target, 16 * 1024);
    return createPrivateKey(bytes);
  } catch { throw new Error("Die externe private Schlüsseldatei konnte nicht sicher gelesen werden."); }
  finally { bytes?.fill(0); }
}

function commandOptions(args) {
  const flags = new Map([["exe", "executable"], ["build-report", "buildReportPath"], ["manifest", "manifestPath"],
    ["policy", "policyPath"], ["qualification", "qualificationPath"], ["package-url", "packageUrl"],
    ["private-key", "keyPath"], ["output", "output"]]);
  const result = {};
  for (const arg of args) {
    const match = /^--([a-z-]+)=(.+)$/u.exec(arg);
    const key = match && flags.get(match[1]);
    requireRelease(key && !Object.hasOwn(result, key), "Unbekannte oder mehrdeutige Option für die lokale Updatefreigabe.");
    result[key] = match[2];
  }
  requireRelease(Object.keys(result).length === flags.size,
    "Benötigt werden --exe, --build-report, --manifest, --policy, --qualification, --package-url, --private-key und --output.");
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { keyPath, ...inputs } = commandOptions(process.argv.slice(2));
    const result = await createSignedWindowsUpdateRelease({ ...inputs, privateKey: await readExternalPrivateKey(keyPath) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`Die lokale Updatefreigabe wurde angehalten. ${error.message}\n`);
    process.exitCode = 1;
  }
}
