const namespace = "/api/v1/windows-updates/";
const setupBasename = /^Arten-Explorer-Setup-0\.1\.0-[a-f0-9]{12}-u[1-9][0-9]{0,15}-[a-f0-9]{16}-x64\.exe(?![\s\S])/u;

export const WINDOWS_UPDATE_PROJECT_MANIFEST_PATH = `${namespace}manifest.json`;
export const WINDOWS_UPDATE_PROJECT_SIGNATURE_PATH = `${namespace}manifest.sig`;
export const WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX = `${namespace}packages/`;

export function isCanonicalWindowsUpdateSetupBasename(value) {
  return typeof value === "string" && setupBasename.test(value);
}

export function isWindowsProjectUpdatePackagePath(value) {
  return typeof value === "string" && value.startsWith(WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX)
    && isCanonicalWindowsUpdateSetupBasename(value.slice(WINDOWS_UPDATE_PROJECT_PACKAGES_PREFIX.length));
}
