#!/bin/sh
set -eu

case ${1-} in
  probe|scheduled) mode=$1 ;;
  *) printf '%s\n' 'Bitte probe oder scheduled als Betriebsart angeben.' >&2; exit 2 ;;
esac
[ "$#" -eq 1 ] || exit 2

: "${AE_CONTAINER:?Laufenden Projektdienst angeben}"
: "${AE_IMAGE_ID:?Geprüfte Image-ID angeben}"
: "${AE_ACTIVE_DATA:?Aktiven NAS-Datenordner angeben}"
: "${AE_BACKUP_TOOL:?Pfad zum geprüften Sicherungsmodul angeben}"
: "${AE_BACKUP_TOOL_SHA256:?Prüfsumme des Sicherungsmoduls angeben}"
: "${AE_STAGING:?Getrennte Zwischenablage angeben}"
: "${AE_BACKUP_TARGET:?Geschütztes Sicherungsziel angeben}"
: "${AE_TARGET_UUID:?Kennung des Sicherungsziels angeben}"
: "${AE_PROJECT_UUID:?Kennung des Projekts angeben}"

lightroom_archive=${AE_LIGHTROOM_ARCHIVE-}
lightroom_hash=${AE_LIGHTROOM_TOOL_SHA256-}
if [ -n "$lightroom_archive" ]; then
  : "${AE_LIGHTROOM_TOOL_SHA256:?Prüfsumme des Lightroom-Sicherungsmoduls angeben}"
elif [ -n "$lightroom_hash" ]; then
  printf '%s\n' 'Für die Lightroom-Sicherung fehlt der bestätigte Archivordner.' >&2
  exit 2
fi

docker_cli=${AE_DOCKER_CLI-}
if [ -z "$docker_cli" ]; then
  # DSM scheduled tasks can run without the interactive package PATH.
  for candidate in /var/packages/ContainerManager/target/usr/bin/docker /var/packages/Docker/target/usr/bin/docker /usr/local/bin/docker /usr/bin/docker; do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      docker_cli=$candidate
      break
    fi
  done
  if [ -z "$docker_cli" ]; then docker_cli=$(command -v docker || :); fi
fi
case $docker_cli in
  /*) if [ ! -f "$docker_cli" ] || [ ! -x "$docker_cli" ]; then docker_cli=; fi ;;
  *) docker_cli= ;;
esac
if [ -z "$docker_cli" ]; then
  printf '%s\n' 'Docker-Programm fehlt. Im DSM-Auftrag AE_DOCKER_CLI auf den absoluten, ausführbaren Pfad der Container-Manager-CLI setzen.' >&2
  exit 127
fi

if ! container_state=$("$docker_cli" container inspect --format '{{.State.Running}} {{.Image}} {{.Config.User}}' "$AE_CONTAINER"); then
  printf '%s\n' 'Der DSM-Auftrag konnte den Projektcontainer nicht prüfen. Docker-Dienst und Auftragsbenutzer prüfen.' >&2
  exit 1
fi
case $container_state in
  "true $AE_IMAGE_ID "*) service_user=${container_state#"true $AE_IMAGE_ID "} ;;
  *) printf '%s\n' 'Laufender Projektdienst und erwartete Image-ID stimmen nicht überein.' >&2; exit 1 ;;
esac
case $service_user in
  [1-9]*:[1-9]*)
    uid=${service_user%%:*}; gid=${service_user#*:}
    case $uid$gid in *[!0-9]*) service_user= ;; esac ;;
  *) service_user= ;;
esac
[ -n "$service_user" ] || {
  printf '%s\n' 'Der Projektdienst benötigt eine numerische Benutzer- und Gruppenkennung ohne Rootrechte.' >&2
  exit 1
}
source_mount=$("$docker_cli" container inspect --format '{{range .Mounts}}{{if eq .Destination "/project"}}{{.Type}}:{{.Source}}:{{.RW}}{{end}}{{end}}' "$AE_CONTAINER")
if [ "$source_mount" != "bind:$AE_ACTIVE_DATA:true" ]; then
  printf '%s\n' 'Der bestätigte Datenordner entspricht nicht der Einbindung des laufenden Projektdienstes.' >&2
  exit 1
fi
if [ -n "$lightroom_archive" ]; then
  archive_mount=$("$docker_cli" container inspect --format '{{range .Mounts}}{{if eq .Destination "/lightroom-archive"}}{{.Type}}:{{.Source}}:{{.RW}}{{end}}{{end}}' "$AE_CONTAINER")
  if [ "$archive_mount" != "bind:$lightroom_archive:false" ]; then
    printf '%s\n' 'Das bestätigte Lightroom-Archiv entspricht nicht der lesenden Einbindung des laufenden Projektdienstes.' >&2
    exit 1
  fi
fi

# These are host paths. After bind-mounting they look unrelated inside the container.
set -- "$AE_ACTIVE_DATA" "$AE_STAGING" "$AE_BACKUP_TARGET"
if [ -n "$lightroom_archive" ]; then set -- "$@" "$lightroom_archive"; fi
for directory do
  case $directory in
    /volume[0-9]*/*) ;;
    *) printf '%s\n' 'Daten-, Zwischen- und Sicherungsordner müssen auf der Synology liegen.' >&2; exit 1 ;;
  esac
  if [ "$(cd -P "$directory" && pwd -P)" != "$directory" ]; then
    printf '%s\n' 'Die NAS-Ordner müssen als getrennte, unverknüpfte Pfade vorhanden sein.' >&2
    exit 1
  fi
done
require_separate() {
  case "$1/" in "$2/"*) printf '%s\n' 'Die NAS-Ordner dürfen sich nicht überschneiden.' >&2; exit 1 ;; esac
  case "$2/" in "$1/"*) printf '%s\n' 'Die NAS-Ordner dürfen sich nicht überschneiden.' >&2; exit 1 ;; esac
}
require_separate "$AE_ACTIVE_DATA" "$AE_STAGING"
require_separate "$AE_ACTIVE_DATA" "$AE_BACKUP_TARGET"
require_separate "$AE_STAGING" "$AE_BACKUP_TARGET"
if [ -n "$lightroom_archive" ]; then
  require_separate "$lightroom_archive" "$AE_ACTIVE_DATA"
  require_separate "$lightroom_archive" "$AE_STAGING"
  require_separate "$lightroom_archive" "$AE_BACKUP_TARGET"
fi

set -- "$docker_cli" run --rm --pull=never --network none --read-only --no-healthcheck --cap-drop ALL \
  --security-opt no-new-privileges:true --user "$service_user" \
  --mount "type=bind,src=$AE_BACKUP_TOOL,dst=/app/nas/snapshot.mjs,readonly" \
  --mount "type=bind,src=$AE_ACTIVE_DATA,dst=/active,readonly" \
  --mount "type=bind,src=$AE_STAGING,dst=/staging" \
  --mount "type=bind,src=$AE_BACKUP_TARGET,dst=/backup-target"
if [ -n "$lightroom_archive" ]; then
  set -- "$@" --mount "type=bind,src=$lightroom_archive,dst=/lightroom-archive,readonly"
fi

exec "$@" "$AE_IMAGE_ID" node --no-warnings --input-type=module -e '
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";

const [mode, moduleHash, expectedProjectId, expectedTargetId, lightroomHash] = process.argv.slice(1);
const modulePath = "/app/nas/snapshot.mjs";
if (createHash("sha256").update(await readFile(modulePath)).digest("hex") !== moduleHash) {
  throw new Error("Das eingebundene Sicherungsmodul entspricht nicht der bestätigten Prüfsumme.");
}
const binding = { filename: "/active/project.sqlite", targetRoot: "/backup-target", expectedProjectId, expectedTargetId, localStorageConfirmed: true };
if (lightroomHash) {
  const checkpointPath = "/app/nas/lightroom-checkpoint.mjs";
  if (createHash("sha256").update(await readFile(checkpointPath)).digest("hex") !== lightroomHash) {
    throw new Error("Das Lightroom-Sicherungsmodul entspricht nicht der bestätigten Prüfsumme.");
  }
  const { runScheduledLightroomCheckpoint, createLightroomCheckpoint, restoreLightroomCheckpoint } = await import(checkpointPath);
  const options = { ...binding, sourceArchiveRoot: "/lightroom-archive", scheduled: true };
  if (mode === "scheduled") {
    console.log(JSON.stringify({ checkpoint: await runScheduledLightroomCheckpoint(options) }));
  } else {
    const checkpoint = await createLightroomCheckpoint(options);
    const restoreDirectory = await mkdtemp("/staging/restore-check-");
    const destination = join(restoreDirectory, "project");
    const restore = await restoreLightroomCheckpoint({ ...options, checkpointId: checkpoint.checkpointId,
      expectedCheckpointSha256: checkpoint.checkpointSha256, destination });
    console.log(JSON.stringify({ checkpoint, restore, destination }));
  }
} else {
  const { runScheduledProjectBackup, validateAndRestoreSharedProjectSnapshot } = await import(modulePath);
  const keep = mode === "scheduled" ? 3 : undefined;
  const backup = await runScheduledProjectBackup({ ...binding, stagingRoot: "/staging", keep });
  if (!backup.stagingRemoved) throw new Error("Sicherung geprüft. Die Zwischenkopie konnte nicht aufgeräumt werden.");
  if (mode === "scheduled") {
    console.log(JSON.stringify({ backup }));
  } else {
    const restoreDirectory = await mkdtemp("/staging/restore-check-");
    const destination = join(restoreDirectory, "project.sqlite");
    const restore = await validateAndRestoreSharedProjectSnapshot({ snapshotDirectory: join("/backup-target", backup.runId),
      destination, expectedProjectId, expectedSha256: backup.sha256, localStorageConfirmed: true });
    console.log(JSON.stringify({ backup, restore, destination }));
  }
}
' "$mode" "$AE_BACKUP_TOOL_SHA256" "$AE_PROJECT_UUID" "$AE_TARGET_UUID" "$lightroom_hash"
