import { createHash, createPublicKey, verify } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { check, ProjectError } from "./errors.mjs";
import { WINDOWS_UPDATE_PROJECT_MANIFEST_PATH, WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH,
  WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX, isWindowsProjectUpdatePackagePath } from "./windows-update-paths.mjs";

const maximumPackageBytes = 4 * 1024 ** 3;
const comparable = value => process.platform === "win32" ? value.toLowerCase() : value;
const statIdentity = stat => [stat.dev, stat.ino, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const unavailable = () => new ProjectError(404, "windows_update_unavailable", "Keine geprüfte Windows-Ausgabe verfügbar.");

export function isWindowsUpdateReadPath(pathname) {
  return pathname === WINDOWS_UPDATE_PROJECT_MANIFEST_PATH || pathname === WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH
    || isWindowsProjectUpdatePackagePath(pathname);
}

export async function openRegularReleaseFile(filename, maximum) {
  // The root is an operator-owned mount. Check all components and the opened
  // file so a symbolic link or an unexpected alternate file cannot be served.
  const parsed = path.parse(filename);
  let current = parsed.root;
  for (const part of path.relative(current, path.dirname(filename)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!(await lstat(current)).isDirectory()) throw unavailable();
  }
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximum)) throw unavailable();
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || statIdentity(stat) !== statIdentity(before)
      || comparable(await realpath(filename)) !== comparable(filename)) throw unavailable();
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readSmallReleaseFile(filename, maximum) {
  const { handle, stat } = await openRegularReleaseFile(filename, maximum);
  try {
    const bytes = Buffer.alloc(Number(stat.size));
    let position = 0;
    while (position < bytes.length) {
      const { bytesRead } = await handle.read(bytes, position, bytes.length - position, position);
      if (!bytesRead) throw unavailable();
      position += bytesRead;
    }
    if (statIdentity(await handle.stat({ bigint: true })) !== statIdentity(stat)) throw unavailable();
    return bytes;
  } finally {
    await handle.close();
  }
}

function readSignedManifest(manifest, signature, keyBytes, sequence) {
  const key = createPublicKey(keyBytes);
  if (key.asymmetricKeyType !== "ed25519" || signature.length !== 64 || !verify(null, manifest, key, signature)) throw unavailable();
  const value = JSON.parse(manifest.toString("utf8"));
  if (value?.schemaVersion !== 1 || value.productId !== "FN.ArtenExplorer" || value.platform !== "win32-x64"
    || value.channel !== "stable" || value.sequence !== sequence
    || Object.hasOwn(value, "version") && (typeof value.version !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(value.version))) {
    throw unavailable();
  }
  const pkg = value.package;
  const url = typeof pkg?.url === "string" ? URL.parse(pkg.url) : null;
  if (!url || url.href !== pkg.url || url.protocol !== "https:" || url.username || url.password
    || pkg.url.includes("?") || pkg.url.includes("#") || !isWindowsProjectUpdatePackagePath(url.pathname)
    || !Number.isSafeInteger(pkg.bytes) || pkg.bytes < 1 || pkg.bytes > maximumPackageBytes
    || typeof pkg.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(pkg.sha256)) throw unavailable();
  const basename = url.pathname.slice(WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX.length);
  if (!basename.includes(`-u${sequence}-`)) throw unavailable();
  const canonical = { schemaVersion: 1, productId: value.productId, platform: value.platform, channel: value.channel,
    sequence, ...(Object.hasOwn(value, "version") && { version: value.version }),
    package: { url: pkg.url, bytes: pkg.bytes, sha256: pkg.sha256 } };
  if (!manifest.equals(Buffer.from(JSON.stringify(canonical)))) throw unavailable();
  return { url, basename, bytes: pkg.bytes, sha256: pkg.sha256 };
}

/** Private release files only. Existing project authentication stays in the router. */
export function createWindowsUpdateReader(root) {
  if (root === undefined) return null;
  check(typeof root === "string" && path.isAbsolute(root) && path.resolve(root) === root && path.parse(root).root !== root
    && !/^(?:\\\\|\/\/)/u.test(root) && !root.includes("\0")
    && (process.platform !== "win32" || /^[a-z]:\\/iu.test(root) && !root.slice(3).includes(":")),
  400, "invalid_windows_update_root", "Für Windows-Updates ist ein eigener lokaler Ordner erforderlich.");
  let packageProof;

  async function checkedFiles(expectedHost) {
    const marker = JSON.parse((await readSmallReleaseFile(path.join(root, "active.json"), 128)).toString("utf8"));
    if (!marker || Object.keys(marker).length !== 1 || !Number.isSafeInteger(marker.sequence) || marker.sequence < 1) throw unavailable();
    const release = path.join(root, `release-${marker.sequence}`);
    const [manifest, signature, key] = await Promise.all([
      readSmallReleaseFile(path.join(release, "manifest.json"), 4096),
      readSmallReleaseFile(path.join(release, "manifest.sig"), 64),
      readSmallReleaseFile(path.join(root, "public-key.pem"), 4096),
    ]);
    const pkg = readSignedManifest(manifest, signature, key, marker.sequence);
    if (pkg.url.host !== expectedHost) throw unavailable();
    const filename = path.join(release, "packages", pkg.basename);
    const { handle, stat } = await openRegularReleaseFile(filename, maximumPackageBytes);
    try {
      if (stat.size !== BigInt(pkg.bytes)) throw unavailable();
      const identity = `${filename}:${statIdentity(stat)}:${pkg.sha256}`;
      if (packageProof?.identity !== identity) {
        // Hold an open descriptor for verification and reuse its result only
        // while the signed digest and filesystem identity both still match.
        const verified = (async () => {
          const hash = createHash("sha256");
          let bytes = 0;
          for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: pkg.bytes - 1 })) {
            hash.update(chunk);
            bytes += chunk.length;
          }
          return bytes === pkg.bytes && hash.digest("hex") === pkg.sha256
            && statIdentity(await handle.stat({ bigint: true })) === statIdentity(stat);
        })();
        packageProof = { identity, verified };
      }
      const proof = packageProof;
      let valid;
      try { valid = await proof.verified; }
      catch (error) {
        if (packageProof === proof) packageProof = undefined;
        throw error;
      }
      if (!valid || statIdentity(await handle.stat({ bigint: true })) !== statIdentity(stat)) throw unavailable();
      return { manifest, signature, handle, pkg };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  return async function respondWindowsUpdate(pathname, request, response, cors) {
    let files;
    try { files = await checkedFiles(request.headers.host); }
    catch { throw unavailable(); }
    try {
      const common = { ...cors, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", Vary: cors.Vary ? "Origin, Authorization" : "Authorization" };
      if (pathname === WINDOWS_UPDATE_PROJECT_MANIFEST_PATH || pathname === WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH) {
        const manifest = pathname === WINDOWS_UPDATE_PROJECT_MANIFEST_PATH;
        const data = manifest ? files.manifest : files.signature;
        response.writeHead(200, { ...common, "Content-Type": manifest ? "application/json; charset=utf-8" : "application/octet-stream",
          "Content-Length": data.length });
        response.end(data);
      } else {
        if (pathname !== files.pkg.url.pathname) throw unavailable();
        response.writeHead(200, { ...common, "Content-Type": "application/octet-stream", "Content-Length": files.pkg.bytes,
          "Content-Disposition": `attachment; filename="${files.pkg.basename}"` });
        await pipeline(files.handle.createReadStream({ autoClose: false, start: 0, end: files.pkg.bytes - 1 }), response);
      }
    } finally {
      await files.handle.close();
    }
  };
}
