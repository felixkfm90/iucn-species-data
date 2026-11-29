# Windows-11-Paketierung

Stand: 28. November 2026. Implementierter lokaler Paketbau und geprüfte Dateieinrichtung,
noch keine Abnahme auf einem frisch eingerichteten Windows-PC.

Der Setupstarter und der Appstarter sind native x64-Windows-Programme mit dem angenommenen
Arten-Explorer-Symbol. Gebaut wird mit dem bereits vorhandenen .NET-Framework-Compiler;
es wird kein zusätzliches Installerframework installiert. Der Setup benötigt keine eigenen
Administratorrechte und verändert weder den System-PATH noch vorhandene Node-, Git-, Adobe-
oder Explorer-Installationen. Jeder Windows-Benutzer besitzt seine eigene Geräteinstallation.
Die verwendete .NET-Framework-Laufzeit gehört zum normalen Windows-11-Bestand;
[Microsoft beschreibt die enthaltenen Versionen](https://learn.microsoft.com/en-us/dotnet/framework/install/on-windows-10).

## Ordner und Integration

Standardbasis: `%LOCALAPPDATA%\Programs\FN Wildlife Travel\Arten-Explorer`.
Bei der Erstinstallation kann man den lokalen Zielordner eintippen oder über **Durchsuchen …**
wählen. Erkennt das Setup eine registrierte Installation, bietet es **Aktualisieren** an und zeigt
deren festen Ordner. Der Arten-Explorer erscheint unter **Einstellungen → Apps → Installierte Apps**.

| Pfad unter der Installationsbasis | Bedeutung |
| --- | --- |
| `program/Arten-Explorer.exe` | Nativer Starter mit dem korrekten Logo |
| `program/install-engine.mjs` | Dateieinrichtung und datenerhaltende Deinstallation |
| `program/maintain.ps1` | Bewusst gestartete Windows-Deinstallation |
| `installation.json` | Gebundener Paket-/Eigentumsnachweis; keine Anmeldedaten |
| `workspace/` | Vollständige beschreibbare Projektkopie mit bisherigen relativen Quellen-/Frontendpfaden |
| `workspace/runtime/node/node.exe` | Gebundene eigenständige Node-Laufzeit für Lightroom und Hilfsprozesse |
| `workspace/runtime/git/cmd/git.exe` | Gebündeltes MinGit als Rückfall; kein eingerichteter Benutzerzugang |
| `workspace/runtime/java/` | Gebundene Java-Laufzeit für die lokale Sprachprüfung |
| `workspace/runtime/languagetool/` | Geprüfter deutscher Sprachprüfkern einschließlich Wörterbüchern und Lizenzbeilagen |
| `workspace/node_modules/electron/dist/` | Gebundene Electron-Laufzeit mit Original-Lizenzbeilagen |
| `workspace/local-tools/ffmpeg/bin/` | FFmpeg und FFprobe; FFplay wird nicht mitgeliefert |
| `workspace/local-tools/ffmpeg/sources/` | Gebundene Medienquellen, Bauanweisungen und Paketversionen |
| `workspace/lightroom-plugin/FNWildlifeTaxonomy.lrplugin/` | Bereitgestelltes Lightroom-Plug-in |
| `workspace/data/` | Künftige private Arbeitsdaten; kein heutiger Bestand wird mitgeliefert |
| `workspace/installer-runtime.json` | Lokale Bindung mit `workspaceRoot`, `nodePath`, `gitPath`, `launcherPath` |

Der Appstarter führt Electron mit dem Hauptmodul aus `workspace/species-explorer/desktop/main.mjs`
und diesem Arbeitsverzeichnis aus. Die vorhandene Modul-/Dateistruktur bleibt erhalten;
ein ausschließlich schreibgeschütztes `app.asar` wird nicht als Ersatz für das Projekt ausgegeben.
Nur im gestarteten Prozess wird die Node-Laufzeit dem PATH vorangestellt und MinGit als
Rückfall angefügt. Bereits funktionierende Git-Zugänge bleiben damit bevorzugt. Der Starter setzt
`FN_EXPLORER_INSTALLED=1` und `FN_EXPLORER_INSTALL_ROOT`, erzwingt aber keinen Datenpfad über
eine gültige spätere `storage-path.json` hinweg.

Das öffentliche Git-HEAD wird als eigenständig prüfbarer flacher Objektbestand exportiert.
Entwicklerkonfiguration, Zugangsdaten, Hooks, Reflogs und ältere Geschichte werden nicht kopiert.
Bei einem Prüfpaket kommen aktuelle Quelländerungen als sichtbare Arbeitsänderungen hinzu.
Eine Programmaktualisierung erhält den bisherigen Git-Arbeitsstand. Der spätere fachliche Abgleich
mit dem gemeinsamen Dienst beziehungsweise dem veröffentlichten Projektstand ist eine eigene
Aufgabe; der Installer führt keinen versteckten Pull, Commit oder Push aus.
Prüfpaketkennungen enthalten zusätzlich einen Digest der tatsächlich kopierten Produkt-/Installerquellen
und des verwendeten Compilers. Zwei verschiedene Arbeitsstände unter demselben Git-HEAD erhalten
dadurch unterschiedliche Kennungen. Reparatur bleibt zusätzlich an den exakten Manifesthash gebunden.

Die Integrationspunkte für die Hauptanwendung sind:

- Lightroom sucht zunächst `runtime/node/node.exe` im Projekt; bestehende Suchwege bleiben erhalten.
- Der installierte Lightroom-Korrekturrückweg verwendet den gebundenen `launcherPath` statt den
  nativen Starter über einen direkten Electron-Aufruf zu umgehen.
- Ein neuer Gerätebestand zeigt fehlende Dienstverbindung, Anmeldung und private Referenzdaten
  ehrlich an. Die lokale Installation allein ist keine Anmeldung am gemeinsamen Projekt.
- Vor dem Start kann man **Lightroom Classic-Plug-in installieren** auswählen. Das Setup richtet
  eine verwaltete Ordnerverknüpfung unter `%APPDATA%\Adobe\Lightroom\Modules` zur gebündelten
  Plug-in-Dateiablage ein. Lightroom Classic lädt sie beim nächsten Start. Bei Explorer-Updates
  verweist dieselbe Verknüpfung auf die aktualisierten Dateien. Lightroom Classic selbst kommt
  von Adobe. Die Projektanmeldung und der Taxonomiebestand werden je Gerät eingerichtet.

## Installieren, aktualisieren und entfernen

Der folgende Setup-Quellstand zeigt während der Einrichtung einen Fortschrittsbalken.
Beim Entpacken basiert der Prozentwert auf den geschriebenen Paketbytes. Für die Prüfung
des Zielordners, das Einspielen der Programmdateien und die Windows-Registrierung zeigt
das Setup den jeweiligen Schritt mit einem laufenden Balken. Der vollständige Balken
kennzeichnet die erfolgreich abgeschlossene Einrichtung. Die Anzeige ist für den nächsten
Paketbau vorgesehen.

Der Setup prüft vor dem Kopieren alle Paketdateien gegen Größe und SHA-256. Quellen und Ziele mit
Verzeichnisverknüpfungen, mehrdeutigen Windows-Dateinamen oder Pfadüberschreitungen werden abgewiesen.
Ein bereits laufender nativer Appstarter oder eine bestehende Installersperre stoppt die Einrichtung.
Während der Einrichtung bleibt das Fenster bis zum Abschluss geöffnet. Das gilt auch für den
Schließknopf in der Titelleiste und Alt+F4.
Anfangsinhalte werden nur im neuen Bestand angelegt. Private Datenbanken, Anmeldungen, `.env`,
`storage-path.json`, lokale Einstellungen und aktuelle private Belege sind vom Paket ausgeschlossen.

Bei Update und Reparatur werden ausschließlich gebundene Programmdateien ersetzt, die noch dem
bisherigen Paket entsprechen. Fachliche Arten-/Assetdateien und Git-Metadaten bleiben erhalten.
Abweichende Programmdateien stoppen das Update vor dem ersten Kopieren. Fehlende Programmdateien
werden wiederhergestellt; gelöschte Fachinhalte werden nicht erfunden. Reparatur verlangt dasselbe
Paketmanifest, nicht lediglich denselben sichtbaren Versionsnamen. Entfallene unveränderte
Programmdateien werden entfernt, eigene Änderungen an Altdateien erhalten.

Die bearbeitbare Datei `taxonomy-reference-corrections.json` gehört zum fachlichen Bestand.
Das Setup legt sie bei der Ersteinrichtung an. Programmupdates erhalten den vorhandenen Inhalt
und respektieren frühere Löschungen, auch beim Wechsel von älteren Paketen. Selbst Korrekturen
aus dem alten Lieferstand können an die bereits aktive Taxonomie gebunden sein. Namensänderungen
werden über die Taxonomiepflege geprüft und gemeinsam für Explorer und Lightroom aktiviert.

### Git- und Kataloggrundlage der installierten Arbeitskopie

Eine frische Installation richtet `main` mit `origin/main` als Veröffentlichungsziel ein.
Das Katalogpaar stammt bytegenau aus dem Git-Commit des Setups. Eine Vorschau mit lokalen
Änderungen verwendet für das Katalogpaar ebenfalls diesen Commit. Die Prüfroutinen für
Katalog und Artadressen gehören zum Programm. Git-Anmeldung und persönliche Git-Identität
werden am Zielgerät eingerichtet.

Die Artanlage kann den ersten Git-Transfer vorbereiten, sobald der ausgecheckte Zweig ein
entferntes Ziel hat. Der Explorer bestätigt den Transfer erst, wenn die genaue lokale
Referenz des entfernten Zweigs den übertragenen Commit belegt.

Bei einem Update eines älteren Setups desselben Git-Stands darf die Einrichtung die fehlende
Branch-Zuordnung in der ursprünglichen Git-Konfiguration ergänzen. Ein bisher fehlendes Katalogpaar
wird für denselben unveränderten `main`-Stand übernommen, wenn das frühere Paket keinen Katalog
mitbrachte und der Zielordner leer ist. Bearbeitete Git-Einstellungen, vorhandene Katalogdateien
und später gelöschte Initialdateien behalten ihren jeweiligen Zustand.

### Update-Hinweis im Explorer

Eine regulär registrierte Windows-Installation mit gebundener Update-Richtlinie prüft beim Öffnen
einmal die signierte Updatebeschreibung. Erst **Jetzt aktualisieren** startet den Download. Im
folgenden Quellstand stehen Version und Build im Angebot. Der Fortschritt erscheint im Explorer und
im Windows-Taskleistensymbol. Der Explorer zeigt danach die Paketprüfung und die Übergabe an das Setup.
Nach der Prüfung schließt er sich regulär und das gebundene Setup startet die Aktualisierung automatisch.
Wenn das Beenden länger dauert, zeigt ein separates Fenster **Arten-Explorer schließen** an, dass es
auf den Arten-Explorer wartet. Ein noch offenes Fenster **Arten-Explorer** kann regulär geschlossen werden.
Das Setup startet erst, wenn der Arten-Explorer samt Starter beendet ist. **Abbrechen** oder der Ablauf
der Wartefrist beendet die wartende Aktualisierung.
Beim regulären Schließen während des Downloads bricht der Explorer den Abruf ab und wartet auf das
Aufräumen seiner eigenen Ablage. Offene Eingaben halten die Installationsübergabe auf.
**Explorer anschließend öffnen** ist standardmäßig aus. Bei gesetztem Haken öffnet das Setup den
Explorer nach erfolgreicher Aktualisierung und Registrierung. Ein manuell geöffnetes Setup wartet
auf die Auswahl und Bestätigung im eigenen Fenster.
Ab Ausgabe 8 schließt sich das Setup nach bestätigtem Öffnen des Arten-Explorers automatisch.
Kann der Start nicht bestätigt werden, bleibt der Abschluss mit dem Hinweis auf das Startmenü
sichtbar. Bei abgewähltem automatischem Start bleibt die Erfolgsmeldung bis **Fertig** sichtbar.
Der [private Prüfbau mit vollständigem Updateablauf](#privater-prüfbau-mit-vollständigem-updateablauf)
enthält die Setup-Option, den nativen Helfer und den Startablauf. Das Prüfpaket besitzt keine
reguläre Update-Richtlinie. Der automatische Hinweis bleibt in dieser Installation inaktiv.

Bei **Später** läuft die installierte Version weiter. Solange sie mit dem Projektdienst kompatibel
ist, kann Niko bearbeiten und abgleichen. Bereits gespeicherte Änderungen bleiben auf dem NAS.
Lokal vorgemerkte Änderungen bleiben bis zum erfolgreichen Abgleich auf dem Gerät und sind nach
dem Update wieder verfügbar. Der Explorer-Quellstand zeigt eine vom Projektdienst bestätigte
Inkompatibilität an und hält den Abgleich zurück. Lesen und der Erhalt einer wartenden Änderung
über Neustart und erneuten Abgleich sind in der lokalen Probe bestätigt. Die
[Mindestanforderung](../species-explorer/shared-project/README.md#bearbeitung-mit-älteren-explorer-versionen)
ist am laufenden NAS nicht aktiviert. Die [Übergabeprüfung](#schutz-bei-der-übergabe-an-das-setup)
und der automatische Hinweis sind lokal geprüft. Die konkrete Paketquelle und die sichtbare
Geräteabnahme bei Niko stehen aus.

### Wechsel von Nikos Prüfinstallation zu regulären Programmupdates

Nikos gezeigtes Prüfpaket vom 22. November mit der Endung `ff15c47ff6d019c3-preview-x64.exe`
enthält keine Update-Richtlinie. Auch der spätere Prüfbau mit Ordnerauswahl und Lightroom-Option
enthält keine. Für den ersten Wechsel braucht Niko deshalb einmal ein reguläres Setup mit
freigegebener Update-Richtlinie. Dieses erkennt die registrierte Installation und bietet
**Aktualisieren** im vorhandenen Ordner an. Die angemeldete Arbeitskopie und gespeicherte
Änderungen bleiben am bisherigen Ort. Das automatische Angebot beginnt ab der ersten
erfolgreich registrierten regulären Ausgabe. Neue Artdaten erhält der Explorer weiterhin
über den gemeinsamen Abgleich.

Die lokale Zweitrechnerprobe führt denselben Wechsel mit synthetischen Paketen durch.
Danach erkennt die umgestellte Arbeitskopie eine signierte Folgeversion, während die andere
Arbeitskopie **Später** wählen kann. Bereits gespeicherte Änderungen bleiben auf beiden
Arbeitskopien erhalten. Ein später manuell gestartetes Setup aus dem aktuellen Quellstand
kann eine bestehende reguläre Installation nur mit derselben gebundenen Ausgabe oder einer
neueren regulären Ausgabe aktualisieren. Die Paketquelle und ihr Herausgeberschlüssel sind
für den tatsächlichen Wechsel noch einzurichten.

### Schutz bei der Übergabe an das Setup

Die lokale Paketprüfung akzeptiert ausschließlich eine neuere reguläre Windows-x64-Ausgabe. Sie
prüft die signierte Beschreibung mit einem konfigurierten öffentlichen Ed25519-Schlüssel und
bindet die Datei an die freigegebene HTTPS-Herkunft, ihre Länge und SHA-256. Die Tests verwenden
eigene Prüfschlüssel und eine synthetische Datei. Die konkrete Paketquelle und ihr Schlüssel sind
noch festzulegen. Der reguläre Paketbau übernimmt eine freigegebene Richtlinie über
`--windows-update-policy=<absoluter Pfad>` als `program/windows-update-policy.json`. Die Richtlinie
enthält nur den öffentlichen Ed25519-Schlüssel, die HTTPS-Adressen für Beschreibung und Signatur,
den zulässigen Paketursprung und die installierte Ausgabenummer `installedSequence`.
Prüfaufbauten ohne Richtlinie zeigen das Angebot nicht an.

Der vorbereitete Desktop-Ablauf reagiert auf **Später** ohne Änderungen. Für **Jetzt aktualisieren**
prüft er das eigene sichtbare Fenster nach Sperre neuer Eingaben und laufender Schreibzugriffe.
Offene Formulare, unklarer Status oder aktive Arbeiten halten ihn an. Gespeicherte lokale Entwürfe
dürfen bleiben. Das Ziel und die Prüfsumme des bestehenden Installationsnachweises werden gebunden.
Das Setup prüft dieselbe Bindung beim Öffnen, nach dem Klick auf **Aktualisieren** und im
Installationsvorgang. Die im Paket gebundene Ausgabenummer muss mit der zuvor bestätigten
Ausgabenummer übereinstimmen und neuer als die vorhandene sein. Eine zwischenzeitlich fehlende
oder geänderte Installation wird abgewiesen.

Der native Wartehelfer `program/ArtenExplorerUpdateHost.exe` prüft Dateigröße, SHA-256 und den
Installationsnachweis. Er hält die geprüfte Datei und ihre übergeordneten Ordner während des
Wartens gegen den Austausch geschützt. Der Explorer erhält eine Bestätigung der Übergabe, bevor
er seinen Prozess beendet. Erst nach dem Ende des gebundenen Explorer-Prozesses und seines
Windows-Starters öffnet der Helfer das Setup. Vor der Freigabe beendet eine Abwahl den Vorgang.
Die native Probe verwendet eigene Prozessdateien und eine harmlose EXE, die ihre Argumente festhält.

Jeder gestartete Explorer hält Zugriff auf die leere Datei `.fn-explorer-installation-gate`.
Setup und registrierte Deinstallation benötigen für ihre Änderungen exklusiven Zugriff auf diese
Datei. Windows gibt die Sperre bei Prozessende frei. Die vorhandene Laufdateiprüfung bleibt für
ältere Programme und bisherige Installationen erhalten. Die Sperrprobe hat zwei gleichzeitige
Starter, ein Setup, die Wartung und die Freigabe nach Prozessende geprüft.

Die lokalen Tests prüfen Abwahl ohne Setup-Download, Downloadabbruch, unveränderte Entwurfsdatei
und Wiederaufnahme nach einem Fehler. Eine ankommende Lightroom-Korrekturanfrage hält die laufende
Programmübergabe an. Die freigegebene Paketquelle, die Betriebsprüfung mit den tatsächlichen
Freigabepaketen und der erste echte Lauf auf Nikos PC stehen aus.

Nach dem nächsten Start mit einer registrierten Folgeversion prüft der Explorer seine eigene
Downloadablage auch offline. Er entfernt den Download erst, wenn die installierte Ausgabenummer
die für dieses Paket bestätigte Nummer erreicht hat und Pfadbindung, Dateikennung, Größe und
Prüfsumme übereinstimmen. Gesperrte oder geänderte Dateien und Downloads anderer Installationen
bleiben liegen. Der Explorer entfernt nur die bekannten Dateien des jeweiligen Downloads.

### Lokale Freigabevorbereitung für Windows-Updates

Felix hat am 28. November 2026 die Freigabe geprüfter Windows-Testbuilds im bestehenden
privaten NAS-Updatekanal generell erteilt. Das umfasst das Signieren mit dem vorhandenen
Freigabeschlüssel, die Übertragung zur DiskStation und die Aktivierung des Builds nach
bestandener Paketprobe. Wenn DSM beim Speichern des Auftrags eine Anmeldung oder ein
Kennwort anfordert, übernimmt Felix diese Eingabe direkt in DSM.

`installer/windows-update-release.mjs` erstellt die signierte Updatebeschreibung aus einer
regulären Setup-Datei, ihrem Baubericht, dem Dateimanifest, der eingebetteten Update-Richtlinie
und einem bestandenen Paketprüfbericht. Der Paketprüfbericht enthält die Größe und SHA-256 der
geprüften EXE und die SHA-256 des daraus entpackten Dateimanifests. Das Freigabewerkzeug prüft
diese Bindungen erneut und übernimmt die Ausgabenummer aus der Richtlinie. Es erwartet die
Argumente `--exe`, `--build-report`, `--manifest`, `--policy`, `--qualification`, `--package-url`,
`--private-key` und `--output` jeweils im Format `--name=wert`. Der private Ed25519-Schlüssel
liegt außerhalb des Projektordners und muss zum hinterlegten öffentlichen Schlüssel passen.
Für `--policy` die im Bauordner ausgegebene Datei `<Paketkennung>-windows-update-policy.json`
verwenden. Sie enthält exakt die im Setup gebundenen Bytes.
Der neue Ausgabeordner enthält `files/manifest.json` und `files/manifest.sig`. Bei der
Richtlinie `projectAuthentication: true` enthält `files/packages/` zusätzlich die geprüfte
Setup-Datei mit ihrem ursprünglichen Namen. Der lokale Freigabeaufruf akzeptiert dafür als
Paketadresse genau `/api/v1/windows-updates/packages/<Setup-Dateiname>` am Ursprung der
Richtlinie. Er prüft die kopierten Bytes beim Schreiben erneut und gibt den Ordner `files`
erst nach der vollständigen Prüfung frei. Der [NAS-Dienst](../nas/README.md) verwendet den
Inhalt dieses Ordners als eine Fassung `release-<Ausgabenummer>`. Schlüsseldatei, Bau- und
Prüfbericht bleiben bei der Freigabestelle.

Für eine reguläre Ausgabe benötigt der Paketbau eine saubere integrierte Arbeitskopie mit
eigenem Git-Objektbestand, dem freigegebenen App-Katalog und den gebundenen Laufzeitbelegen.
Die Richtlinie für diesen Bau liegt außerhalb der Arbeitskopie. Für die Abnahme des Übergangs
von Nikos Prüfpaket erhält der Pakettest dessen Setup-Datei über `--previous-exe`.

Die lokale Probe mit zwei Arbeitskopien bestätigt die unabhängige Abwahl und Zustimmung, den Erhalt
beider gespeicherten Entwürfe und das Aufräumen erst nach der im Test bestätigten Registrierung
der Folgeversion. Die Prüfquelle und die Schlüssel dieser Probe sind synthetisch.

Am 28. November hat eine getrennte HTTPS-Probe die Anmeldung eines Testkontos, den Download
der signierten Beschreibung und des gebundenen Testpakets sowie den Entzug des Zugriffs
nach der Sperrung geprüft. Der eigene Ed25519-Schlüssel für die spätere Freigabe ist
außerhalb des Projektverzeichnisses abgelegt und seine Dateirechte sind geprüft. Seine
Signatur bindet den Update-Abruf an die Freigabe und ist unabhängig von einer
Windows-Herausgebersignatur. Für den Betrieb fehlen der integrierte reguläre Setup-Bau,
die Abnahme mit den tatsächlichen Paketen und die Umstellung auf der DiskStation.
Die getrennte Baukopie von GitHub-`main` enthält den veröffentlichten Katalog. Im Vergleich
zum gebundenen November-Prüfpaket fehlen dort noch bereits ausgelieferte Programmteile,
darunter die neue Lightroom-Anbindung und die Bearbeitung bestehender Squarespace-Galerien.
Der integrierte Bau muss die geprüften Programmteile und den geschützten Update-Abruf gemeinsam
enthalten. Erst dieser Stand kommt für Nikos einmalige manuelle Aktualisierung infrage.

Die Einrichtung hält ersetzte Programmdateien bis zum erfolgreichen Abschluss in einer eigenen
Transaktion vor. Ein behandelter Kopierfehler nimmt die Dateischritte zurück. Nach Prozessabbruch
oder fehlgeschlagener Rücknahme bleiben die Sicherungen und die Sperre zur Prüfung erhalten.
Eine offene Transaktion aus einem früheren Setup blockiert auch dann weitere Installationen,
Reparaturen und Deinstallationen, wenn die zugehörige Sperrdatei fehlt. Die Rücknahme einer gesperrten
Programmdatei und die Erkennung eines solchen älteren Ordners sind im isolierten Dateitest geprüft.
Die Wiederherstellung nach einem echten Stromausfall steht als Geräteabnahme aus.

Der Setup prüft vor der Dateieinrichtung die Windows-Registrierung und die gewünschten
Verknüpfungen. Zeigt ein Eintrag auf einen anderen Explorer, stoppt er vor dem Kopieren in den
Zielordner. Nach der Dateieinrichtung prüft er die Einträge erneut und registriert das Programm
für den aktuellen Benutzer im Startmenü und auf Wunsch auf dem Desktop. Scheitert diese letzte
Registrierung, zeigt der Setup den Fehler an und der Windows-Installationsabschluss bleibt offen.

Deinstallation über **Installierte Apps** entfernt die unveränderten setup-eigenen Starter, die
eigene Windows-Registrierung und die von diesem Setup angelegte Lightroom-Verknüpfung.
Der **gesamte beschreibbare Projektordner einschließlich Daten, Einstellungen, Plug-in und Laufzeiten**
bleibt für Wiederaufnahme/Wiederherstellung erhalten. Eine erneute Installation an diesem gebundenen
Ort stellt die Starter wieder her. Der Installer bietet kein pauschales Löschen der Nutzerdaten an.

## Paketbau und Prüfungen

Auf dem vorhandenen Windows-x64-Entwicklungsrechner:

```powershell
node --test --test-isolation=none installer/install-engine.test.mjs
node installer/build.mjs --preview --output=D:/Arten-Explorer/data/website/checks/installer-implementation-20261031/package
```

Für ein Veröffentlichungspaket `--preview` weglassen; dafür muss der integrierte Git-Stand sauber sein.
Beim privaten Windows-Updatepaket kann `--public-workspace-revision=<Commit>` den veröffentlichten
Git-Ausgangspunkt des installierten Katalogs festlegen. Der angegebene Commit muss ein Vorfahr des
integrierten Programmstands sein. Der Bau prüft die öffentlichen Ausgangsdateien auf Gleichheit
und erfasst beide Git-Kennungen im Dateimanifest und im Baubericht. Bei einem Update bleibt die
bestehende Arbeitskopie samt ihrer Git-Fassung erhalten.
Der Build lädt die in `dependencies.lock.json` gebundenen offiziellen Electron-, MinGit- und Java-Archive
sowie das im [Sprachprüfmodul](../species-explorer/language-check/README.md) gebundene LanguageTool-Archiv.
Liegt das gebundene LanguageTool-Originalarchiv bereits im Downloadordner der lokalen Sprachprüfung,
verwendet der Build diese Datei und protokolliert ihre Herkunft im Buildbericht.
Die Größe und der Hash jedes Archivs werden geprüft, bei LanguageTool zusätzlich der vollständige
entpackte Dateibaum. Der Installer übernimmt Node aus dem gebundenen Herstellerbezug.
FFmpeg und FFprobe stammen aus dem eigenen Windows-Prüfbau. Der Paketbau prüft die kopierten
Programme, Quellarchive, Bauanweisungen und Lizenzbeilagen gegen den Dependency-Lock.
Alle Downloads und Arbeitskopien entstehen in einer eigenen `scripts/test-temp.mjs`-Sitzung und
werden nach dem Bau entfernt. Nur das fertige EXE, sein Dateimanifest und der Buildbericht bleiben
im ausdrücklich angegebenen Ausgabeverzeichnis erhalten. Das EXE ist derzeit nicht signiert.
Die gebundene MinGit-Distribution enthält auch Git Credential Manager mit Lizenzbeilage.
Dessen Vorhandensein richtet keine Anmeldung ein; kein Credential- oder Kontozugang wird vorausgesetzt.

Der tatsächliche Pakettest arbeitet ebenfalls ausschließlich in eigenen Testordnern:

```powershell
node installer/package-smoke.mjs --exe=<absoluter-Pfad-zum-Setup.exe> --report=<neuer-absoluter-Pruefbericht.json>
```

Er entpackt das kompilierte EXE mit dessen gesondertem `--extract-test`-Einstieg, prüft die wirklichen
Laufzeiten ohne GUI und führt echte Installations-, Update-, Reparatur- und Deinstallations-Dateifälle
mit synthetischen Änderungen aus. Er öffnet keine Explorer-/Adobe-/Browserfenster und registriert
keine realen Benutzerverknüpfungen oder Registryeinträge. Das Test-Flag ersetzt ausschließlich diese
native Registrierung; die Kopier-/Hash-/Erhaltungslogik ist die tatsächliche Installationslogik.
Für FFmpeg gleicht die Probe den Inhalt des entpackten Setups mit dem Dependency-Lock ab.
In der isolierten Windows-Einrichtung prüft sie mit leerem System-PATH die reguläre Explorer-Auflösung
von FFmpeg und FFprobe, den Schnitt eines synthetischen MP3s und das gerenderte WebP-Spektrogramm.
Die Lightroom-Paketprobe überträgt ein synthetisches Taxonomiepaar in eine frische Einrichtung.
In der Testinstallation führt der mitgelieferte Node außerdem den regulären Vergleich und Folgeimport
aus. Der installierte Lightroom-Suchhelfer findet den geänderten Namen mit derselben Master-ID.
Der veröffentlichte Zeiger führt das erste Paar weiterhin als Vorgänger. Der
[Zweit-PC-Nachweis](../docs/lightroom-search-package.md) führt den Ablauf.
Die Paketprobe gleicht den öffentlichen Katalog mit dem Git-Commit der Installation ab und
prüft seine dekodierte Artenzahl. Der mitgelieferte Node prüft außerdem die installierte
Website-Vorschau für Texte, Galeriereihenfolge, Titelbild und Regionskachel.
Zusätzlich werden alle sieben Bildgrößen des angenommenen ICO bytegenau mit den tatsächlich
eingebetteten Windows-Iconressourcen von Setup und Appstarter verglichen; dies benötigt keinen Desktop.
Mit `--previous-exe=<absoluter-Pfad-zum-vorherigen-Setup.exe>` kann die Prüfung zusätzlich ein anhand
seines Buildberichts geprüftes Vorgängerpaket installieren und den Wechsel zum neuen Paket nachweisen. Die Probe vergleicht
die veränderten Programmbytes mit dem neuen Manifest und prüft den Erhalt eines eigenen Arteintrags,
privater Testdateien und des bisherigen Git-Standes. Sie startet Electron vor und nach dem Update
fensterlos und liest die tatsächlichen Laufzeitversionen. Zwei Testkonten arbeiten über einen
isolierten Projektserver. Das bisherige Setup speichert eine Offlineänderung. Währenddessen
überträgt das zweite Profil eine konkurrierende Fassung. Nach dem Update öffnet der installierte
Client dieselbe private SQLite-Datei und gleicht den Auftrag ab. Die Probe bestätigt den sichtbaren
Konflikt über die Clientantwort, die ausdrücklich zusammengeführte Fassung und denselben Stand auf
beiden Profilen. Die Testinstallation des Vorgängers wird
vor der anschließenden Erstinstallationsprobe abgebaut. Der Ablauf hält jeweils nur ein entpacktes
Paket und eine Testinstallation vor.

## Herkunft und verbleibende Abnahme

Gebundene Stände: Node **24.22.1**, Electron **45.2.3**, MinGit **2.56.0.windows.4**,
FFmpeg/FFprobe **8.1.1**, Temurin JRE **17.0.21+9** und LanguageTool **6.6**.
Electron bringt Node **24.22.2** eingebettet mit. npm und Fengari werden
als Entwicklungs-/Abhängigkeitsinstallationswerkzeuge nicht zusätzlich mitgeliefert; die benötigten
Endanwender-Laufzeiten liegen bereits vollständig vor. Eine lokale KI-Modellauswahl oder mehrere
Gigabyte Modellbeigaben gehören nicht in diesen Pflichtinstaller.

Primärquellen: [Node-Prüfsummen](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt),
[Electron-Release](https://github.com/electron/electron/releases/tag/v45.2.3),
[Git-für-Windows-Release](https://github.com/git-for-windows/git/releases/tag/v2.56.0.windows.4),
[FFmpeg-Quellstand](https://github.com/FFmpeg/FFmpeg/commit/239f2c733de417201d7ad3b3b8b0d9b63285b2b1),
[Temurin-Anbieterrelease](https://github.com/adoptium/temurin17-binaries/releases/tag/jdk-17.0.21%2B9),
[gebundenes LanguageTool-Archiv](https://languagetool.org/download/LanguageTool-6.6.zip),
[Electron-Paketierung](https://www.electronjs.org/docs/latest/tutorial/application-distribution).
Der Paketbau nutzt Original-Lizenzbeilagen; dies ist keine rechtliche Vertriebsfreigabe.

Vor Übergabe als regulär abgenommenes Paket bleiben separat nachzuweisen:

- tatsächliche Windows-/Startmenü-/Deinstallationsbedienung und erste Starts auf einem frischen
  vorgesehenen Windows-11-PC; ARM64 wurde nicht als Ziel umgesetzt;
- erste Dienstanmeldung und freigegebener privater Datenbezug, Git-Anmeldung sowie reguläre
  Lightroom-Plug-in-Einrichtung auf dem zweiten Gerät;
- vollständige erforderliche Quell-/Lizenzbereitstellung der aktivierten GPL-Drittbibliotheken vor
  externer Weitergabe; ein Link auf den FFmpeg-Hauptquellstand allein bestätigt dies nicht;
- Schutzfälle mit tatsächlich laufenden Anwendungen, abgebrochener Windows-Einrichtung und
  Stromausfall. Die isolierten injizierten Fehler sind keine solche Geräteabnahme.

Die bisherigen privaten Build-/Prüfberichte stehen unter
`data/website/checks/installer-implementation-20261031*`. Sie enthalten ausdrücklich die jeweils
eingepackten Quellhashes und während des parallelen Entwicklungsbaus festgestellten Änderungen.
Ein älteres Prüfpaket wird durch spätere Quelländerungen nicht still zum aktuellen Release erklärt.

Der abschließende Nachlauf vom **1. November** liegt unter
`data/website/checks/installer-implementation-20261101/package-final/`.
Das tatsächlich gebaute private Prüfpaket `0.1.0-40a766a41acd-preview` enthält den veröffentlichten
Ausgangsstand plus die sichtbaren Arbeitsänderungen des neuen Bildtext-/Sicherungsanschlusses.
Alle **1603 Paketdateien** sind manifestgebunden; während des Baus änderte sich keine gebundene Quelle.
Das EXE umfasst **536.290.816 Bytes**, SHA-256
`0552bab637d49a2ad328e1383a0fbcaa3808b08437790d4b476dde1fa4791081`.
Alle **14 tatsächlichen Paketproben** bestehen, einschließlich beider vollständiger Iconressourcen,
Start der Laufzeiten, eigenständiger Git-Prüfung, Unicode-/Leerzeichenpfad, Reparatur, Update und
datenerhaltender Deinstallation. Eigene Prüffiles und Sitzung sind regulär entfernt.
Spätere Dokumentationsänderungen sind keine nachträgliche Änderung dieses gebundenen Pakets.
Auch die danach ergänzte gemeinsame Artenansicht mit Grunddaten-, Konflikt- und internem
Freigabeweg ist in diesem früheren Prüfpaket noch nicht enthalten. Ihre Quellen und lokale
Integration sind getrennt geprüft; ein neuer gebundener Paketbau und Gerätebetrieb bleiben nötig.
Es bleibt ein privates Prüfpaket ohne native Benutzerregistrierung oder frische Windows-Geräteabnahme.

Der neue gebundene Nachlauf vom **2. November** liegt unter
`data/website/checks/installer-implementation-20261031/windows-reader-20261102-30f82fd5/`.
Das private Paket **`0.1.0-1f4bc22bff9e-preview`** enthält **1.710 manifestgebundene Dateien**,
einschließlich der aktuellen gemeinsamen Art-/Konflikt-/Freigabewege, des Artseiteneditors und des
Windows-Anschlusses für normale Artdateien. Das Setup umfasst **537.095.168 Bytes**, SHA-256
`a1cf13763e950f25424d033ecbacabbad0f60664abb9a6a6edec0e6d7ead85a7`.
Während des Baus hat sich keine gebundene Produktquelle verändert.

Zunächst bestehen dieselben **14 tatsächlichen Paketproben**. Der ergänzte, vollständig wiederholte
Paketnachlauf besteht mit **16/16**: Zusätzlich importieren sowohl die mitgelieferte Node-Laufzeit
24.22.1 als auch Electrons tatsächlicher eingebetteter Node 24.19.0 den ausgelieferten Explorer samt
neuen Medienmodulen und legen ausschließlich eine eigene frische Schema-6-Testdatenbank an.
Beide Prüfungen laufen ohne Fenster; die bestehenden Icon-, Reparatur-, Update- und
datenerhaltenden Deinstallationsprüfungen bestehen ebenfalls. Alle eigenen Testinstallationen und
Sitzungen sind regulär entfernt. Der tatsächliche Benutzerbetrieb auf einem frischen Windows-PC,
die native Registrierung, Lightroom-Ladung und der NAS-/Zweitgeräteabgleich bleiben offen.

Das Paket ist ein privates Prüfpaket mit sichtbaren Arbeitsänderungen zum gebundenen Git-HEAD.
Der vollständige Projekt-Qualitätslauf wurde für diesen Paketnachlauf nicht erneut ausgeführt;
die betroffenen Funktionsserien und tatsächlichen Paketprüfungen sind getrennt belegt.
Der danach ergänzte Quellanschluss für Cache 4, Offlineauswahl, vollständige Quellen, CMS-Rücklesevertrag 2
und dessen Explorer-/Browsersteuerung ist in diesem älteren Paket nicht enthalten.

Der Prüfpaketbau vom **2. November** liegt unter
`data/website/checks/installer-implementation-20261031/windows-core-20261102-e876d79d/`.
Das Paket **`0.1.0-1f4bc22bff9e-35cf50a26ee0ea5a-preview`** enthält diese Ergänzungen und
**1.724 manifestgebundene Dateien**. Das EXE umfasst **537.177.600 Bytes**, SHA-256
`83a8796f25d427dc07d83f88d5043d50479b0f255b0795ad49914c52bc78a30c`.
Alle **1.248 Produktquellen und neun Installerquellen** sind an ihre tatsächlich kopierten Bytes
gebunden; keine gebundene Quelle änderte sich während des Baus. Auch das kompilierte Symbol stammt
aus dieser eingefrorenen Kopie. Der Quellsnapshot besitzt SHA-256
`35cf50a26ee0ea5a6c2707801032bf9474b47721cfecd872894659b63cddd687`.

Die **13/13 Installer-Verhaltenstests** und **18/18 tatsächlichen Paketproben** bestehen.
Die beiden neuen Paketproben laden die dynamische Artseiten-/Sicherungskette aus dem entpackten
Payload unter Node **24.22.1** und Electrons tatsächlichem Node **24.19.0**. Beide erhalten einen
synthetischen offenen Seitenentwurf samt Personenbindung über Schließen/Wiederöffnen des Cache 4,
prüfen dessen Normalmedientabellen/Fremdschlüssel und legen ein eigenes frisches Artseitenjournal an.
Der vollständige synthetische CMS-Rücklesevertrag akzeptiert passende Beobachtungen und verwirft
eine aktivierte Seite. Das ist keine tatsächliche CMS-Anlage oder Bestätigung einer veröffentlichungsreifen
Seite. Die bisherigen Laufzeit-, Icon-, Installations-, Reparatur-, Update- und Erhaltungsproben bestehen
ebenfalls. Eigene Prüfinstallationen und Sitzungen sind regulär entfernt.

Die anschließende Aktualisierung dieser Anleitung und der Roadmap ist bewusst nicht nachträglich
Bestandteil des gebauten Pakets. Auch die danach ergänzten objektiven Prüfungen widersprüchlicher
Sprachbefundarten und ihre konkrete Fehlermeldung sind darin noch nicht enthalten. Der versuchsweise
veränderte Sprachprompt wurde nach einer unzureichenden nativen Gegenprobe wieder zurückgenommen;
Einzelheiten stehen im [KI-Modulvertrag](../species-explorer/local-ai/README.md).
Der danach ergänzte gemeinsame Artanlageadapter samt atomarer Duplikat-/Personenprüfung und der
anschließende Oberflächen-/Recoveryanschluss sind ebenfalls noch nicht Bestandteil dieses gebundenen Prüfpakets.
Auch der anschließend ausgelagerte Fach-/Sound-/Einartkern liegt bislang nur im Quellstand vor.
Es bleibt ein **unsigniertes privates Prüfpaket**; die oben genannten
frischen Windows-/Lightroom-/Mehrgeräteabnahmen und die vollständige Hersteller-Quellbereitstellung
sind weiter offen. Die laufende Entwicklerinstallation, NAS-Dienst und Play-Version wurden nicht geändert.

Am **3. November** wurde der Quellstand einschließlich gemeinsamer Artvorschläge, normaler geschützter
Medienansicht und aktualisierter Artseitenkette als **`0.1.0-1f4bc22bff9e-e28acca1a9cfda27-preview`**
gebaut. Alle **19 Paketproben** bestehen. Beide gebündelten Node-Laufzeiten wechseln in einer
synthetischen Projektdatenbank beim Anwenden eines Artvorschlags von Schema 6 auf 7. Die bisherige
Leserfreigabe bleibt erhalten. Die Aktualisierung vom tatsächlichen Prüfpaket des Vortags schrieb
153 Dateien und erhielt einen geänderten Arteintrag, private Testdaten und den bisherigen Git-Stand.
Der Bau und die Prüfung stehen unter `data/website/checks/installer-implementation-20261031/windows-core-20261103/`.
Dieser Zwischenstand war der Ausgangspunkt für den anschließenden Einbau von Java und LanguageTool.

Das erweiterte Paket **`0.1.0-1f4bc22bff9e-19bde56e9f8be413-preview`** liegt unter
`data/website/checks/installer-implementation-20261031/windows-full-20261103/`. Das EXE umfasst
**833.329.664 Bytes**, SHA-256 `630d8457fa357773a88711171a5550ebe4def1283541d6009386f85bd6e86f64`.
Die **3.885 manifestgebundenen Dateien** enthalten den vollständigen Hersteller-Dateibaum der
Sprachprüfung. Alle **1.304 Produktquellen und neun Installerquellen** stimmen mit den kopierten Bytes
überein. Die persönliche Java-/LanguageTool-Einrichtung auf dem Entwicklungs-PC ist davon getrennt.

Der abschließende Testbericht `package-qualified-20261103.json` belegt **20/20 Paketproben**.
Das Upgrade vom Prüfpaket des 2. November schrieb 2.259 Dateien und erhielt den geänderten Arteintrag,
private Testbytes und den Git-Stand. Die frische isolierte Installation startete LanguageTool aus
Electrons eingebettetem Node mit dem enthaltenen Java und beendete den eigenen Prozess regulär.
Großschreibung von „vogel“, Komma vor „weil“ und die kurze Bildunterschrift ohne Schlusspunkt wurden
korrekt behandelt. Die erste Probe mit fest erwarteter Erstkorrektur scheiterte. LanguageTool markiert
„Vogeel“ als Tippfehler und schlägt „Vögel“ vor. Im Prüfsatz ist „Vogel“ die richtige Korrektur.
Der Abschlussbericht hält Erkennung und tatsächlichen Vorschlag getrennt fest. Die redaktionelle
Ergebnisqualität bleibt offen.
Der folgende Quellstand ergänzt die lokale Gegenprobe für doppelte Buchstaben. Die nächste
Paketprüfung erwartet „Vogel“ im Einzahlsatz und „Vögel“ im Mehrzahlsatz. Sie prüft auch das
Relativsatz-Komma in einer kurzen Beschriftung und den Genitiv ohne Komma. Das hier dokumentierte
EXE stammt aus dem vorherigen Quellstand.

Das aktuelle private Prüfpaket **`0.1.0-1f4bc22bff9e-6e0ee88674f4ffbd-preview`** liegt unter
`data/website/checks/installer-implementation-20261031/windows-current-20261103/`.
Es umfasst **833.354.752 Bytes** mit SHA-256
`882bc1960ce392513a42635192f81c7e5590a03d2b42d73dba93a3f2663cd0b0` und **3.885 gebundene Dateien**.
Während des Baus gab es keine Abweichung bei den 1.304 Produkt- und neun Installerquellen.
Der Bericht `package-qualified-current-20261103.json` bestätigt **21/21 Paketproben**. Die frische
Einrichtung unter einem Pfad mit Leerzeichen und Umlaut enthält das Lightroom-Plug-in **0.4.24.43**.
Die Suchhilfe antwortet mit der gebündelten Node-Laufzeit ohne System-PATH. Die Sprachprüfung besteht
die Einzahl-, Mehrzahl-, Großschreibungs- und Kommaproben einschließlich der kurzen Beschriftungen.
Das Update vom oben genannten Vorgänger schreibt 46 Dateien. Der geänderte Testarteintrag, private
Testdaten und der bisherige Git-Stand bleiben erhalten. Beide Testinstallationen sind entfernt.
Die tatsächliche Windows-Bedienung und das Laden in Lightroom Classic stehen für dieses Paket aus.

## Privates Prüfpaket mit Rücknahmeschutz

Der Vorgängerbau vom **9. November** liegt in
`data/website/checks/installer-implementation-20261031/windows-current-20261109-164105-d6ad27/`.
Paket **`0.1.0-58b6b5a11874-a241d9361d7f925b-preview`** enthält **3.922 manifestgebundene Dateien**.
Die Setup-EXE hat **810.571.264 Bytes** und SHA-256
`e42a74692223eb67e6752f458d89b4ccc695928a7fd0bd582636d629b100e4f1`.
Die Vorprüfung der Windows-Registrierung ist in diesem Paket enthalten. Der Baubeleg bindet den
Setupstarter und das Integrationsskript an die geprüften Quellbytes und weist keine Änderungen
der kopierten Quellen während des Baus aus.

**24/24 Paketproben** bestehen laut `package-qualified-20261109.json`. Die Erstinstallation
lief in einem neuen Pfad mit Leerzeichen und Umlaut. Das Update vom Paket des 4. November
meldet 60 Änderungen an Programmdateien. Eigene Artänderungen, private Testbytes und der
bisherige Git-Stand blieben erhalten. Beide Node-Laufzeiten prüften die Erweiterung
eines synthetischen gemeinsamen Bestands von Schema 6 auf 7 bei erhaltener Lesefreigabe.
Die enthaltenen Medienprogramme, die Sprachprüfung und der Lightroom-Suchhelfer antworteten
aus der isolierten Installation. Die Testinstallation und ihre Sitzung sind entfernt.
Die Vorprüfung ist separat mit simulierten Windows-Einträgen getestet. Die tatsächliche
Windows-Registrierung und das Laden des Plug-ins in Lightroom Classic gehören zur
Zielgeräteabnahme.

Der Bau vom **4. November** mit eigenem FFmpeg liegt in
`data/website/checks/installer-implementation-20261031/windows-ffmpeg-20261104-175351/`.
Paket **`0.1.0-1f4bc22bff9e-5c4b2707525fde86-preview`** enthält **3.912 manifestgebundene Dateien**.
Die Setup-EXE hat **808.903.680 Bytes** und SHA-256
`8ea27f5de4525e1d57b534df31885f589701b30662460c50015999fde9f47b06`.
Der Buildbericht bestätigt das hashgebundene lokale LanguageTool-Originalarchiv und unveränderte
Quellen während des Baus. Der Bericht `package-qualified-ffmpeg.json` dokumentiert **24/24 Paketproben**.
In der isolierten Installation erzeugten FFmpeg und FFprobe 8.1.1 einen MP3-Schnitt und ein WebP-Spektrogramm.
Der Lightroom-Suchhelfer zu Plug-in 0.4.24.43 und die gebündelte Sprachprüfung antworteten.
Das Update vom folgenden Vorgänger schrieb 59 Dateien und erhielt den geänderten Testarteintrag,
private Testbytes und den Git-Stand. Die native Windows-Registrierung und Lightroom-Ladung
auf dem vorgesehenen Zielgerät bleiben getrennte Abnahmen.

Der Vorgängerbau vom **3. November** liegt in
`data/website/checks/installer-implementation-20261031/windows-rollback-20261103/`.
Paket **`0.1.0-1f4bc22bff9e-90ecfd70cb8f39a5-preview`** enthält **3.888 manifestgebundene Dateien**.
Die Setup-EXE hat **833.397.248 Bytes** und SHA-256
`9695a2a649946f91812849d40ddd7371a08821831136d09e151e2cc3fd52c786`.
Während des Baus änderte sich keine gebundene Quelle. Der Herstellerabruf für LanguageTool
gelang im Nachlauf mit `node --use-system-ca installer/build.mjs --preview --output=<Zielordner>`.
Archivgrößen, Prüfsummen und der entpackte LanguageTool-Dateibaum wurden wie bisher geprüft.

**15/15 Installer-Tests** und **22/22 Paketproben** sind bestanden. Die Paketprobe umfasst das
Vorgängerupdate einschließlich Testdaten, Artenänderungen und Git-Stand sowie den Stopp bei
einer offenen alten Transaktion. Die Dateioperationen dieser Paketprobe verwendeten die
bytegleiche Quellfassung der Installationslogik. Zusätzlich wurde die aus der EXE entnommene
Fassung direkt importiert und bestätigte den Stopp für Installation, Reparatur und Deinstallation.
Die Testinstallationen wurden entfernt. Die native Windows-Registrierung und die Lightroom-Ladung
auf einem frischen Windows-PC bleiben getrennte Abnahmen.

## FFmpeg-Quellbeilage zum Setup

Für das Setup vom 9. November liegt im selben privaten Bauordner das ZIP
`Arten-Explorer-FFmpeg-Quellen-0.1.0-58b6b5a11874-a241d9361d7f925b-preview.zip`.
Es hat **31 Dateien**, **249.301.855 Bytes** und SHA-256
`8fc25ab843e0a2bcfe8d2c81ca345218cedc696d3545919ef85ce2149ab66a79`.
Die Beilage enthält die Quellen für FFmpeg, LAME, WebP, zlib, GCC, MinGW-CRT und winpthreads,
die gebundenen Signaturdateien, Bauanweisungen und Lizenztexte. `source-manifest.json` bindet
das genaue Setup, dessen Dateimanifest, beide FFmpeg-Programme und die Dateien der Quellbeilage.
Die Archive wurden aus den bereits geprüften Quellen übernommen. Alle gepackten Dateien wurden
aus dem ZIP in einer getrennten Sitzung zurückgelesen und gegen die Prüfsummen geprüft.

Der Baubefehl nimmt den Bericht eines bereits erstellten Setups entgegen. Setup und Dateimanifest
müssen danebenliegen. Er prüft deren Bytes sowie die für dieses Setup gebundenen FFmpeg-Dateien
und erstellt die Beilage separat. Vorhandene Archive werden nicht überschrieben.

```powershell
node installer/build.mjs --ffmpeg-source-for=<absoluter-Pfad-zum-build.json> --output=<absoluter-Ausgabeordner>
```

Die Beilage betrifft den eigenen FFmpeg-Bau. Die MinGit-Beilage wird separat erzeugt.

## MinGit-Quellbeilage zum Setup

Für dasselbe Setup vom 9. November liegt im privaten Bauordner auch das ZIP
`Arten-Explorer-MinGit-Quellen-0.1.0-58b6b5a11874-a241d9361d7f925b-preview.zip`.
Es hat **138 Dateien**, **718.814.713 Bytes** und SHA-256
`95585746a5dd077e95aeac5dde01ad07dcfdfe0b7f8855d78456cb7a1124fa4a`.
Alle **375** mitgelieferten MinGit-Dateien wurden gegen die Herkunftsnachweise verglichen.
Das ZIP enthält die **51** signierten Quellarchive einschließlich ihrer Signaturdateien,
die zugehörigen Schlüssel, historischen Verpackungseingaben und die Dateizuordnung.
`source-manifest.json` bindet das Setup, sein Manifest, den offiziellen MinGit-Bezug und
jede MinGit-Datei. Alle gepackten Dateien wurden aus dem ZIP zurückgelesen und geprüft.

```powershell
node installer/build.mjs --mingit-source-for=<absoluter-Pfad-zum-build.json> --output=<absoluter-Ausgabeordner>
```

Der Befehl verweigert die Ausgabe bei einem abweichenden Setup, einer abweichenden MinGit-Datei
oder fehlender Quellenzuordnung. Das ZIP dokumentiert die vorhandenen Herstellerquellen und
Paketrezepte. Ein eigener Nachbau von MinGit und die übrigen Quellen für die Weitergabe des
vollständigen Installers bleiben getrennte Arbeiten.

## Quellen für Node, Temurin, LanguageTool und Electron

Zum privaten Setup vom 9. November liegt `runtime-source-evidence-20261110/source-evidence.json`
im Bauordner. Der Nachweis bindet Setup und Dateimanifest per SHA-256. Die 17 heruntergeladenen
Quelldateien und Herstellerbelege umfassen rund 341 MB.

| Laufzeit im Setup | Geprüfter Herkunftsnachweis |
| --- | --- |
| Node **24.22.1** und Electrons Node-Basis **24.19.0** | Die beiden Quellarchive entsprechen den mit dem offiziellen Node-Schlüsselring geprüften Prüfsummenlisten. Die Liste für 24.22.1 bestätigt außerdem den Hash der eingebauten `node.exe`. [Node-Release](https://github.com/nodejs/node/releases/tag/v24.22.1) · [Herstellerschlüssel](https://github.com/nodejs/release-keys/tree/481637f813e912c4aa3622d7964ab426c97b8e8d) |
| Temurin **17.0.21+9** | Signiertes OpenJDK-Quellarchiv, Baurezept und Hersteller-SBOM liegen bei. Die Metadaten des Quellarchivs und der tatsächlich verwendeten Windows-x64-JRE nennen denselben OpenJDK-Commit und dasselbe Baurezept. Die Archivsignatur ist gegen den von Adoptium genannten Schlüssel geprüft. [Herstellerrelease](https://github.com/adoptium/temurin17-binaries/releases/tag/jdk-17.0.21%2B9) · [Signaturprüfung](https://adoptium.net/es/news/2022/07/gpg-signed-releases) |
| LanguageTool **6.6** | Quellbaum des Releases `f13e71a7` einschließlich des deutschen Sprachmoduls. `languagetool/jar-inventory.json` bindet alle **141** JAR-Dateien aus dem Original-ZIP an die Dateien des Setups. **99** enthalten eingebettete Maven-Metadaten. Die **42** übrigen Dateien sind im Folgepaket durch den unten beschriebenen Bytevergleich zugeordnet. [LanguageTool-Release](https://github.com/languagetool-org/languagetool/releases/tag/v6.6) |
| Electron **42.11.18** | Herstellerquellen einschließlich Electron-Patches, Chromium-Commit `bfe29217d60b6ee25ce4e4b2c0abcd6361ae6eb6` und Chromium-Abhängigkeitsdatei sind gebunden. Der vollständige Chromium-Quell- und Drittanbieterbaum steht separat aus. [Electron-Release](https://github.com/electron/electron/releases/tag/v42.11.18) · [Electron-Abhängigkeiten](https://raw.githubusercontent.com/electron/electron/v42.11.18/DEPS) |

## Unterstützter Electron-Folgestand

Der Hersteller führt Electron 42 außerhalb des Supports. Am 10. November wurde der offizielle
Windows-x64-Download von **Electron 45.2.3** gegen die Release-Prüfsumme geprüft. Die entpackte
Laufzeit meldet **Node 24.22.2** und **Chromium 156.0.8078.80**. Sie hat SQLite verwendet und den
Explorer-Servercode importiert. Zwei getrennte Electron-Prozesse haben synthetische Zugangsdaten
im eigenen Profil verschlüsselt geschrieben, gelesen und entfernt. Der private Nachweis heißt
`electron-45.2.3-candidate-credential-20261110.json`.

Das anschließend gebaute private Prüfpaket
**`0.1.0-58b6b5a11874-014f11b16f9f0b34-preview`** liegt in
`data/website/checks/installer-implementation-20261031/windows-electron45-20261110-1435/`.
Die Setup-EXE hat **819.359.232 Bytes**, **3.920 manifestgebundene Dateien** und SHA-256
`63ca72c7e536a7116a9b7269735da0beb85e1173209519e0f1c66389a61c5fed`.
Der Baubericht bestätigt unveränderte gebundene Quellen während des Baus. Die Entwicklungsabhängigkeit
und das Installer-Laufzeitarchiv sind jeweils exakt auf Electron 45.2.3 festgelegt.

**24/24 Paketproben** sind in `package-qualified-electron45-20261110.json` bestätigt. Das Update des
Prüfpakets vom 9. November schrieb 99 Dateien und wechselte von Electron 42.11.18 auf 45.2.3. Es
erhielt den geänderten Testarteintrag, private Testbytes und den Git-Stand. Die frische Testinstallation
bestand einschließlich SQLite, Medienverarbeitung, Lightroom-Suchhelfer und der gebündelten
Sprachprüfung. Die Testinstallation wurde entfernt. Die native Windows-/Lightroom-Abnahme auf
einem frischen Zielgerät und die Projektanmeldung bleiben offen. Die FFmpeg- und MinGit-Archive
oben sind an das Vorgänger-Setup gebunden. Der neue Buildbericht bindet dieselben Herstellerbytes
für diese Komponenten an das neue Setup.
Der erneute Abgleich des Setup-Hashs und der Dateiliste bestätigt auch die **141 LanguageTool-JARs**
bytegenau gegen das Original-ZIP und die vorhandene JAR-Inventarliste. Alle **42** Bibliotheken ohne
eingebettete Maven-Kennung stimmen bytegenau mit den jeweiligen Veröffentlichungen in Maven Central
überein. Der private Nachweis `languagetool-external-sources-20261110/evidence.json` im Bauordner bindet
42 Paketbeschreibungen und 39 angebotene Quellen-JARs. 37 enthalten Dateien außerhalb der Metadaten.
`grpc-context` enthält bereits im Binärpaket ausschließlich das Manifest. Für `grpc-netty-shaded`
liegen die gebundenen Quellbäume für gRPC Java, Netty, Netty-tcnative und BoringSSL sowie das
gRPC-Baurezept vor. Alle sieben eingebetteten nativen Dateien stimmen bytegenau mit den
veröffentlichten Netty-Artefakten überein. Für die Wörterbücher für Belarussisch, Krimtatarisch
und Ukrainisch fehlen die genauen Quellstände. Die Quellenabdeckung der übrigen Bibliotheken
und der vollständige Chromium-Quellbaum bleiben vor einer Weitergabe gesondert zu prüfen.
[Maven-Central-Suche](https://central.sonatype.org/search/rest-api-guide/) ·
[gRPC-Baurezept](https://github.com/grpc/grpc-java/blob/v1.68.0/netty/shaded/build.gradle) ·
[BoringSSL-Stand](https://boringssl.googlesource.com/boringssl/+/1b7fdbd9101dedc3e0aa3fcf4ff74eacddb34ecc)
[Electron 45.2.3](https://github.com/electron/electron/releases/tag/v45.2.3) ·
[Support-Zeiträume](https://releases.electronjs.org/schedule)

### Privater Prüfbau vom 21. November

Das Prüfpaket `0.1.0-cb153965fbf4-5660c9c66ed8cc04-preview` und seine Nachweise liegen in
`data/website/checks/installer-implementation-20261031/windows-20261121-current-preview/`.
Die Setup-EXE hat 833.226.752 Bytes, 3.988 manifestgebundene Dateien und SHA-256
`2b1187a88898b2af7056e5d31757a2c75927034eff8d70f46929a77508d387ab`.

`package-qualified-20261121.json` bestätigt **25 von 25 Paketproben** aus dem entpackten Setup.
Das Update vom tatsächlichen Prüfpaket des 10. November erhielt die privaten Testbytes, die
bearbeiteten Artenwerte und den Git-Stand. Die frische Einrichtung bestand einschließlich
gebundener Projektmedien, Offlineänderungen, Sprachprüfung und Lightroom-Taxonomietransfer bis
zum gefundenen korrigierten Artnamen. Reparatur und Deinstallation erhielten die Testdaten.
Die eigenen temporären Installationen und Prüfdateien waren beim Abschluss entfernt.

Die Dateimanifeste bestätigen bytegleiche Bäume für Node, Electron, MinGit, Java, LanguageTool,
FFmpeg und das Lightroom-Plug-in gegenüber dem Prüfpaket vom 10. November. Die dort dokumentierten
Quellennachweise gehören damit weiterhin zu denselben Komponenten. Die vollständige
Quellenbereitstellung, Signierung und native Windows-/Lightroom-Abnahme auf dem zweiten PC bleiben
eigenständige Schritte.

### Privater Prüfbau mit Zweit-PC-Updateprobe

Das Prüfpaket `0.1.0-cb153965fbf4-629184e638d860e7-preview` vom 21. November 2026 liegt
mit seinen Belegen unter `data/website/checks/installer-implementation-20261031/windows-20261121-two-workstations-preview/`.
Die Setup-EXE hat 833.433.600 Bytes, 4.023 manifestgebundene Dateien und SHA-256
`dd31d212b96b3b4c4931cd13a6a61e706abae08e8c584eef2dc4903fd9f36f98`.
Der Baubericht bestätigt unveränderte gebundene Quellen während des Baus.

Alle **26 Paketproben** bestanden. Das Update des vorigen Prüfpakets vom selben Tag schrieb
88 Dateien und erhielt eigene Testdaten und den Git-Stand. Vier fensterlose Prozesse aus den
beiden Installationsständen prüften zwei Admin-Profile an einem gemeinsamen Testdienst.
Die vorgemerkte Offlineänderung blieb bis zum Wiederöffnen der privaten SQLite-Datei bytegleich.
Die konkurrierende Serverfassung blieb erhalten. Der aktualisierte Client erkannte den Konflikt.
Nach der ausdrücklichen Zusammenführung lasen beide Profile dieselbe bestätigte Revision.
Der Lightroom-Suchhelfer fand nach dem Testtransfer den korrigierten Artnamen mit identischer
Masterkennung. Beide isolierten Testeinrichtungen wurden anschließend entfernt.

Bei diesem Prüfpaket fehlten noch die Git-Zielzuordnung und die vollständige Katalog- und
Adressprüfung in der installierten Arbeitskopie. Der Folgebau ergänzt sie.

### Privater Prüfbau mit Veröffentlichungsprobe

Das Prüfpaket `0.1.0-cb153965fbf4-9e0b357823ef9138-preview` vom 21. November 2026 und sein Bericht
`package-qualified-publication.json` liegen in
`data/website/checks/installer-implementation-20261031/windows-20261121-first-transfer-preview/`.
Die EXE hat 833.610.240 Bytes, 4.027 manifestgebundene Dateien und SHA-256
`3411777a864547d4ca8bfaad66c7bd56de83c4d47024ed4533cdde45be3d9bbe`.
Die Paketdatei enthält den geprüften Stand der Korrektur für den ersten Git-Transfer.

Alle **28 Paketproben** bestanden. Die frische Installation und die Aktualisierung des obigen
Vorgängerpakets enthielten beide das zum lokalen Git-Ausgangspunkt `cb15396` passende Katalogpaar
und die Zuordnung zu `origin/main`. Die installierte Anwendung bereitete einen geprüften
Website-Transfer gegen ein getrenntes lokales Test-Repository vor. Sie übernahm den neuen
Katalogstand nach der bestätigten Übertragung und erhielt eine unabhängige lokale Änderung.
Offlineentwurf, Konfliktlösung zwischen zwei Profilen und Lightroom-Suche bestanden erneut.
Die isolierten Testinstallationen wurden entfernt. Zusätzlich bestanden 59 Tests für die
Installation und Artanlage und 33 für die Veröffentlichungs- und Pages-Prüfung.

Der Startkatalog gehört zum älteren lokalen Git-Ausgangspunkt. Die Produktionsprobe braucht
den integrierten Git-Stand und die Freigabe für einen echten Transfer. Installation,
Projektanmeldung am zweiten Standort und die Suche in Lightroom Classic mit dem FN-Suchpaket
auf Nikos PC stehen aus. Signierung und der automatische Windows-Updatehinweis bleiben offen.

### Privater Prüfbau mit Windows-Updatehelfer

Das Prüfpaket `0.1.0-cb153965fbf4-046a489455ef8e9a-preview` vom 21. November 2026 und sein Bericht
`package-qualified-native-update.json` liegen in
`data/website/checks/installer-implementation-20261031/windows-20261121-native-update-preview/`.
Die EXE hat 833.805.312 Bytes, 4.035 manifestgebundene Dateien und SHA-256
`0793a330e3b56abf8c191803221f8737901ba60a8cf7fc50264a40f51b8cc02e`.

**28 Paketproben** und **87 Installer- und Übergabeprüfungen** bestanden. Der im Setup enthaltene
Wartehelfer wurde nach der getrennten Installation bytegleich in eine geschützte Testumgebung
kopiert und ausgeführt. Er wartete auf beide Testprozesse, stoppte bei Abwahl oder geänderter
Bindung und startete ausschließlich die dafür gebaute Testdatei. Die Aktualisierung vom
vorherigen Prüfpaket erhielt einen gespeicherten Offlineentwurf. Konfliktlösung, vorbereitete
Veröffentlichung an ein lokales Git-Test-Repository und Lightroom-Suche waren erneut erfolgreich.
Die Testinstallationen wurden entfernt. Der gebundene Git-Ausgangspunkt bleibt `cb15396`.

Die Windows-Registrierung, der automatische Updatehinweis mit freigegebener Paketquelle und
die tatsächliche Installation mit persönlicher Projektanmeldung auf Nikos PC stehen aus.

### Privater Prüfbau mit vollständigem Updateablauf

Das Prüfpaket `0.1.0-cb153965fbf4-f24ce4421a38e916-preview` vom 21. November 2026 und der
Bericht `package-qualified-update-flow.json` liegen in
`data/website/checks/installer-implementation-20261031/windows-20261121-update-flow-preview/`.
Die EXE hat 833.831.424 Bytes, 4.042 manifestgebundene Dateien und SHA-256
`3d106f49903232c98ee12989f348af53f9518c1ed6d075d6a7f8c71b1dc2ed36`.
Die SHA-256 des entpackten Dateimanifests lautet
`166b83d0a22cdea1c9d3216353e9b2628c7afd3cd664fb46c3903b5072577875` und stimmt mit dem
Baubericht überein.

**28 Paketproben** und **160 Installer- und Updateprüfungen** bestanden. Der native Helfer aus der
entpackten Datei wurde erneut mit eigenen Windows-Testprozessen ausgeführt. Die Probe mit zwei
Arbeitskopien bestätigt den getrennten Updateablauf, den Erhalt der Entwürfe und das Aufräumen nach
der simulierten Windows-Registrierung. Die tatsächliche Windows-Registrierung, HTTPS-Paketquelle,
Herausgeberschlüssel und Installation auf Nikos PC bleiben Betriebsabnahmen. Der Prüfbau enthält
den an den lokalen Git-Ausgangspunkt `cb15396` gebundenen Startkatalog.

### Privater Prüfbau mit Lightroom-Folgeimport

Die isolierte Probe vom 21. November 2026 verwendet `Arten-Explorer-Setup-0.1.0-cb153965fbf4-5cf97116ba080319-preview-x64.exe`
aus `data/website/checks/installer-implementation-20261031/windows-20261121-lightroom-followup-preview/`.
Diese EXE umfasst 833.846.784 Bytes und 4.043 manifestgebundene Dateien. Ihr SHA-256 ist
`103c62060467a261676e643ab94315757dddfd9765c8f544d6359f12e7689c33`.
`Get-FileHash -Algorithm SHA256 -LiteralPath <Pfad-zur-EXE>` liest die Prüfsumme vor einer Übergabe
oder der Installation am Ziel-PC. Der Baubericht und `package-qualified-lightroom-followup.json`
bestätigen dieselbe Setup-Datei. Die SHA-256 des entpackten Manifests lautet
`9d32000f3d39385cd3dcb8fe31543638482bdb97bd5415b4f901c2f5044c5f08`.

Alle **28 Paketproben** und **42 Installertests** bestanden. Der installierte Suchhelfer meldete
die andere Master- und Suchpaketfassung und fand den geänderten Namen mit derselben Master-ID.
Die Testinstallation erhielt beim Vollpaketupdate die eigene Korrekturdatei bytegenau, obwohl das
Paket andere Vorgaben enthielt. Auch der Wechsel vom vorherigen privaten Setup ist erneut mit
einem Offlineentwurf und einer konkurrierenden Fassung geprüft. Die Testinstallation wurde entfernt.
Die EXE ist ein unsignierter Prüfbau. Die native Windows-Registrierung, Nikos persönliche
Projektanmeldung und seine Suche in Lightroom Classic bleiben eigene Abnahmen.

### Privater Prüfbau für gemeinsamen Bestand und Artseiten

Am 21. November 2026 wurde der aktuelle Windows-Prüfbau
`Arten-Explorer-Setup-0.1.0-cb153965fbf4-30c20939b19ddc41-preview-x64.exe` in
`data/website/checks/installer-implementation-20261031/windows-20261121-artseiten-preview/`
gebaut. Die EXE umfasst 833.940.480 Bytes und bindet 4.057 Dateien. SHA-256 der EXE ist
`b34677946e62862ce281d9651ff744c975b76a4970ff81d4958387204bc7f626`; SHA-256 des
Dateimanifests ist `34210914015f1f4dd9ff289ee6c02cc9f295eb41f0e1426089f768d06d478f08`.
Der Baubericht bestätigt die enthaltenen Dateien für Bestandsvergleich, Artbedienung,
Squarespace-Fortsetzung und persönliche Journalsicherung. Die Startdateien des Explorers aus dem
damaligen Arbeitsstand enthalten 66 Arten einschließlich des Löwen. Das getrennte App-Katalogpaar
für den Veröffentlichungsvergleich stammt aus Git-Stand `cb15396` und enthält 65 Arten.

Alle **28 Paketproben** und **165 Installer- und Updateprüfungen** bestanden. Die getrennte
Paketprobe `package-qualified-artseiten.json` aktualisierte das vorherige private Paket
`0.1.0-cb153965fbf4-5cf97116ba080319-preview`. Ein Offlineentwurf blieb erhalten. Zwei
simulierte Projektprofile lasen nach einer ausdrücklich geprüften Konfliktlösung dieselbe
Revision. Die Lightroom-Suche und der Folgeimport fanden den geänderten Namen mit derselben
Master-ID. Der Prüfbereich wurde bereinigt. Dieses private, unsignierte Paket ist für die
Geräteabnahme vorbereitet. Windows-Registrierung, persönliche Anmeldung und Lightroom Classic
auf Nikos PC brauchen ihre echten Gegenproben.

### Privater Prüfbau mit Wiederanlauf der Website-Übertragung

Am 21. November 2026 wurde für die Windows-Abnahme das Paket
`Arten-Explorer-Setup-0.1.0-cb153965fbf4-9bbc02e69655ca14-preview-x64.exe` in
`data/website/checks/installer-implementation-20261031/windows-20261121-website-recovery-preview/`
gebaut. Die EXE umfasst 833.963.008 Bytes und 4.059 gebundene Dateien. SHA-256 der EXE ist
`28db03a03cd48eb5b8d2ac7f4ccf5b55faf2823131cfe0c2d0fc4dc9a0809a42`, SHA-256 des Dateimanifests
ist `581e71717e138d50d5bb4c1b1bba212056de4dc5c8c1b2011ee2cbd6e702d191`. Elf Programmdateien für
Website-Import, Freigabe und Wiederanlauf stimmen mit dem geprüften Quellstand überein.

Der Bericht `package-qualified-website-recovery.json` bestätigt 29 Paketproben. Die isolierte
Installation vom vorherigen Artseiten-Prüfbau erhielt eigene Daten und einen Offlineentwurf;
beide Testprofile bestätigten die abgeglichene Artfassung. In der aktualisierten und der frischen
Installation prüften zwei getrennte Prozesse mit dem mitgelieferten Node und MinGit einen bereits
angenommenen Transfer. Der zweite Prozess glich ihn lokal ab und sendete keinen weiteren Push.
Zwei spätere lokale Dateiänderungen blieben bytegleich erhalten. Die getrennte Prüfung der
Laufzeiten, der Lightroom-Folgeimport und 165 Installer- und Updateprüfungen bestanden.
Der Prüfbau ist privat und unsigniert. Auf Nikos PC stehen der echte Windows-Setupabschluss,
die persönliche Projektanmeldung und die Probe in Lightroom Classic noch aus.

### Privater Prüfbau mit erhaltenen Medieneingaben

Am 21. November 2026 wurde der private Windows-Prüfbau
`Arten-Explorer-Setup-0.1.0-cb153965fbf4-1c881144b9900b3c-preview-x64.exe` in
`data/website/checks/installer-implementation-20261031/windows-20261121-shared-media-preview/`
gebaut. Die EXE umfasst 834.009.600 Bytes und bindet 4.066 Dateien.
SHA-256 der EXE ist `553d7ad8f3461268c45b6c0f19e67fbea47f848fc6706e833e9b98e31b2dcc87`.
SHA-256 des entpackten Manifests ist `bd27841916c6503c7178f7482f1ea8c8368b30f8f407f041a8845caac2b72695`.
13 Programmdateien für die aktuelle gemeinsame Bedienung, den Artassistenten und die lesende
Squarespace-Rasterprüfung wurden gegen Arbeitsstand, Baubericht und Manifest abgeglichen.
Die Explorer-Startdateien enthalten 66 Arten einschließlich Löwe. Das App-Katalogpaar für den
Veröffentlichungsvergleich ist separat an den Git-Stand `cb15396` mit 65 Arten gebunden.

Alle **29 Paketproben**, **165 Installer- und Updateprüfungen**, **75 Prüfungen für den
Update-Abschluss** und **188 gezielten Oberflächentests und Rückprüfungen** bestanden.
`package-qualified-shared-media.json` bindet die geprüfte EXE und das Manifest. Die isolierte
Probe aktualisierte den vorherigen privaten Prüfbau `0.1.0-cb153965fbf4-9bbc02e69655ca14-preview`.
Zwei Testprofile bestätigten den Erhalt eines Offlineentwurfs und die Auflösung eines Konflikts.
Der mitgelieferte Lightroom-Suchhelfer fand nach dem Folgeimport dieselbe Master-ID.
Die Prüfbereiche wurden bereinigt. Dieser unsignierte Prüfbau ist für eine private Installation
per Setup vorgesehen. Nikos Windows-Einrichtung, persönliche Anmeldung, gemeinsame
Mehrgeräteprobe und die Suche im tatsächlich verwendeten Lightroom Classic stehen aus.

### Privater Prüfbau mit Toneditor im Artassistenten

Der private Windows-Prüfbau vom 21. November 2026 liegt unter
`data/website/checks/installer-implementation-20261031/windows-20261121-guided-sound-preview/`.
Die EXE `Arten-Explorer-Setup-0.1.0-cb153965fbf4-1a0bcc0f667efc35-preview-x64.exe`
umfasst 834.013.696 Bytes und bindet 4.066 Dateien.
SHA-256 der EXE ist `6a5fce80d232e9813ee9662d5596e1fc1bb083e6e511fc4806aabc522a641371`.
SHA-256 des entpackten Manifests ist `b501b18c5cabf4d68a5c93aafbad417db3360a66b1ef85e3f167c3728221c247`.
Beide geänderten Programmdateien des [Tonschritts](../docs/add-species-workflow.md) stimmen
zwischen Arbeitsstand, Baubericht und Dateimanifest überein.

Alle 29 Paketproben sind bestanden. `package-qualified-guided-sound.json` bindet die geprüfte EXE
und das tatsächliche entpackte Manifest. Die getrennte Erstinstallation und das Update vom vorherigen
privaten Prüfbau mit erhaltenen Medieneingaben liefen erfolgreich. Zwei Testprofile behielten eine
vorgemerkte Offlineänderung und lösten einen Konflikt mit einem abweichenden Serverstand. Der
mitgelieferte Lightroom-Suchhelfer in Version 0.4.24.43 fand nach dem Folgeimport dieselbe Master-ID.
Alle temporären Prüfablagen sind entfernt. Das Paket ist unsigniert und für die private Abnahme
vorgesehen. Die Installation mit sichtbarer Bedienung und persönlicher Anmeldung auf Nikos PC,
der Abgleich zwischen den tatsächlichen Rechnern und die Suche in Lightroom Classic stehen aus.

### Privater Prüfbau mit öffentlichem Katalog und aktuellem Lightroom-Transfer

Der private Bau vom 21. November 2026 liegt unter
`data/website/checks/installer-implementation-20261031/windows-20261121-current-catalog-preview/`.
Die EXE `Arten-Explorer-Setup-0.1.0-06c91c280839-265aa608f22cdd2c-preview-x64.exe`
umfasst 834.032.128 Bytes und bindet 4.066 Dateien.
SHA-256 der EXE ist `518651e45d1c48119be8d496757d2ca9a4104bc387aa10958019dac1224c9049`.
SHA-256 des entpackten Manifests ist `b7b07061ecd65ef98ad85d154c198e155b80b27dfe5964864feb832ab7392b21`.

Die getrennte Baukopie kombiniert GitHub-`main` bei `06c91c28` mit dem lokalen Programmstand.
Sie bindet den öffentlich ausgelieferten Katalog mit 66 Arten für die Erstinstallation.
Die aktuellen Dateien des Lightroom-Paartransfers und der Website-Übernahmevorschau stimmen
bytegenau zwischen Arbeitsstand, Baubericht und Paketmanifest überein. Die mitgelieferten
Laufzeiten und das Lightroom-Plug-in 0.4.24.43 stimmen mit dem vorherigen Prüfpaket überein.

`package-qualified-current-catalog-windows.json` belegt **30 bestandene Paketproben**.
Bei der Erstinstallation las das Programm den zugehörigen Git-Katalog mit 66 Arten.
Beim Update blieben der bisherige Git-Stand, private Testdateien und die vorgemerkte Offlineänderung
erhalten. Der installiert geprüfte Website-Vergleich beschreibt Text, Reihenfolge der Galeriefotos,
Titelbild und Regionskachel in neun Testfällen. Nach dem Lightroom-Folgeimport traf die Suche
mit dem aktualisierten deutschen Namen dieselbe Master-ID. Die geprüfte EXE, das entpackte
Manifest und der entfernte Testordner sind im Bericht gebunden. Der erste Prüflauf
`package-probe-isolated-git-blocked.json` endete an einer Windows-Beschränkung für MinGit.
Die vollständige Wiederholung lief im normalen Windows-Kontext mit getrennten Testdaten.

Im selben Ordner liegen die gegen dieses Setup gebundenen Quellbeilagen. Der Bau las jeweils alle
Dateien aus dem fertigen ZIP zurück und prüfte ihre Hashes.

| Beilage | Dateien | SHA-256 |
| --- | ---: | --- |
| FFmpeg | 31 | `d1f5aec28dd133afaed9618ad38541f0e6cd479dec1c65a1b7bd59e92961cee0` |
| MinGit | 138 | `6dd634e8857d8f1833efbbf1937711b3406fcdaf0c4526d0c28e7a2b04bfbacb` |

Das Paket ist ein unsignierter privater Prüfbau. Auf Nikos Rechner stehen die sichtbare
Installation mit Windows-Registrierung, die persönliche Projektanmeldung und die Suche
in Lightroom Classic aus. Reguläre signierte Verteilung und vollständige Quellenbereitstellung
der übrigen Laufzeiten bleiben eigene Schritte.

### Ergänzende Laufzeitquellen vom 12. November

Die Quellenprüfung vom **12. November** bindet den Electron-Quellbaum von **45.2.3** an den
vorhandenen Setup-Hash. Im privaten Bauordner liegt der Beleg
`electron-runtime-sources-20261112/evidence.json`. Er enthält neun hashgebundene Quellen und
Herstellerdateien einschließlich des Electron-Quellarchivs mit 380 Patchdateien und des anhand
der signierten Herstellerprüfsummen bestätigten Node-Quellarchivs **24.22.2**. Für Chromium
**156.0.8078.80** sind Commit, Versionsdatei, Lizenzdatei und Abhängigkeitsliste belegt. Der
vollständige Chromium-Quellbaum mit den eingebundenen Drittanbieterständen bleibt offen.
[Electron-Abhängigkeiten](https://github.com/electron/electron/blob/d0a18d02058b21ff292e25d5f53f00bd120f2f61/DEPS) ·
[Chromium-Abhängigkeiten](https://chromium.googlesource.com/chromium/src/+/fb096c0011f9d50f0a264a9376420cdea9c421e3/DEPS) ·
[Node 24.22.2](https://github.com/nodejs/node/releases/tag/v24.22.2)

Für LanguageTool sind zusätzlich neun Ressourcendateien bytegleich den tatsächlich enthaltenen
Wörterbuch-JARs zugeordnet. Der Beleg `languagetool-dictionary-metadata-20261112/evidence.json`
im selben Bauordner bindet Belarussisch **1.0.2**, Ukrainisch **6.6.0** und Krimtatarisch **1.0.1**
an den Setup-Hash und die jeweiligen Herstellerdateien. Der Neubau der kompilierten Wörterbücher
aus den vollständigen Quellständen bleibt offen.
[Belarussische GrammarDB](https://github.com/Belarus/GrammarDB/tree/4db9594304f2d7e8802e9f23e3ebad84f3b33167/spell-languagetool) ·
[Ukrainisches Wörterbuch](https://github.com/brown-uk/dict_uk/tree/8eb833b901bb77798d6f37e213880db10c462c87/distr/morfologik-ukrainian) ·
[Krimtatarische Sprachressourcen](https://github.com/qirimca/languagetool/tree/4db239ebf49d18d4fb5625c322de855e0743a4fd/languagetool-language-modules/crh)

### Aktueller privater Prüfbau für Nikos PC

Für Nikos einmalige Aktualisierung steht seit dem 28. November die reguläre
**Windows-Ausgabe 1** bereit. Die einmalige Übergabekopie liegt direkt auf `Z:\` als
`Arten-Explorer-Setup-0.1.0-55fea414017e-u1-6d4520dd4d46590e-x64.exe`.
Der Projektordner für die reguläre Updateverteilung liegt auf dem NAS. Die geprüfte lokale
Freigabe einschließlich Baubericht und Prüfbelegen liegt unter
`data/operational-checks/windows-release-20261128/u1-integrated/`.
Die EXE hat 840.292.864 Bytes und SHA-256
`da56d0694d2144bbf5761182383c821b15af3ec4f583bd26051e1832b57756cc`.

Je 31 Prüfungen mit den beiden früheren privaten Setups haben die Aktualisierung am bestehenden
Ziel, den Erhalt von Programmdaten und Offlineentwürfen sowie den Lightroom-Suchhelfer 0.4.24.44
bestätigt. Eine neue Installation startet mit dem veröffentlichten Katalog bei `55fea414`.
Der getrennte integrierte Programmstand ist `7d151a5`. Upgrades erhalten die bestehenden
Arbeitsdaten und die bisherige Git-Kennung. Die Paketbeschreibung ist mit Ed25519 signiert.
Die Windows-Herausgebersignatur steht aus. Felix bestätigte am 28. November die erfolgreiche
manuelle Aktualisierung auf Nikos PC. Ausgabe 1 ist seit dem bestätigten Freigabelauf am
28. November im [privaten NAS-Updatekanal](../nas/README.md#privater-windows-updatekanal) aktiv.
Beim Start bietet der angemeldete Explorer ein Update an, sobald eine höhere Ausgabe bereitsteht.
Die Gegenprobe mit einer späteren Update-Ausgabe auf Nikos PC steht aus.
Der folgende Setup-Quellstand bestätigt die erfolgreiche Installation oder Aktualisierung
mit einem eigenen Dialog, bevor die App auf Wunsch geöffnet wird.

Die private **Windows-Ausgabe 2** ist am 28. November aus der getrennten Baukopie
`0fde7a4` erstellt. Sie enthält die Website-Verknüpfung, die gezielte Ergänzung der
Porträt-Metadaten und den Setup-Abschlussdialog. 200 Quelltests und die 31 Paketprüfungen
mit Ausgabe 1 als Vorgänger sind bestanden. Die Ed25519-Freigabedateien und die auf dem NAS
bytegenau rückgelesene EXE sind seit dem bestätigten Wechsel auf 0.1.14 im privaten Kanal
aktiv. Felix meldete am 28. November, dass auf Nikos PC beim Öffnen kein Angebot erschien.
Die aktive Ausgabe 2 und beide signierten Metadateien wurden erneut gelesen. Der Prüfcode
mit der Richtlinie von Ausgabe 1 akzeptiert sie als neuere Ausgabe. Alle 175 Installer- und
Updateprüfungen sind bestanden. Auf Nikos PC sind Ausgabe 1, der gültige Installationsnachweis
und die zum Updatekanal passende Projektadresse bestätigt. Serverstand lesen war erfolgreich.
Beim vollständigen Neustart über das Startmenü erschien weiterhin kein Updateangebot.
Der erste separate Diagnoseaufruf auf Nikos PC konnte die geschützte Anmeldung durch einen
abweichenden Electron-Sitzungsordner nicht lesen. Sein Ergebnis belegt daher keinen Anmeldefehler
im installierten Explorer. Die korrigierte Diagnose verwendet den vorhandenen Sitzungsordner.
Mit dem Entwicklungsprofil und den echten Richtlinienbytes von Ausgabe 1 antwortete der
private NAS-Kanal bei Manifest und Signatur jeweils mit HTTP 200. Der Prüfer erkannte Ausgabe 2.
Nikos PC hat denselben Abruf mit Ausgabe 1 bestätigt. Beide Antworten hatten HTTP 200,
und die Signaturprüfung erkannte Ausgabe 2 als verfügbares Update. Im Startablauf konnte die
einmalige Prüfung enden, wenn die Seite geladen war, das Hauptfenster aber noch nicht sichtbar war.
Der Entwicklungsstand wartet lokal geprüft auf ein sichtbares Fenster und startet die Prüfung
in beiden Reihenfolgen genau einmal. Ob dieser Ablauf den Ausfall auf Nikos PC erklärt,
bleibt bis zur Abnahme des nativen Startdialogs offen.
Die Paketbelege stehen in `data/operational-checks/windows-release-20261128/u2/`.

Am 28. November wurde **Windows-Ausgabe 3** aus Ausgabe 2 und der gezielten Korrektur
der Startprüfung in der getrennten Baukopie `81b7393` erstellt. Die EXE enthält den geprüften
Startcode bytegleich. Alle **31 Paketprüfungen** mit Nikos bisherigem Setup (Ausgabe 1) als
Vorgänger bestanden. Die Aktualisierung am vorhandenen Ort erhielt Test-Arbeitsdaten,
Offlineentwürfe und den bestehenden Git-Stand. Die native Bedienung auf Nikos PC steht aus.
Die Paketdatei `Arten-Explorer-Setup-0.1.0-55fea414017e-u3-c1b0402a2ded1011-x64.exe`
und `qualification-from-u1.json` liegen unter `data/operational-checks/windows-release-20261128/u3/`.
Die EXE hat 840.294.400 Bytes und SHA-256
`6a9310f06bcbaa6cebcf123c21c12c2d6004a526c12a7261ee998d3a21e01cbc`.

Zum Zeitpunkt der Paketprobe führte der private NAS-Kanal Ausgabe 2. Die korrigierte Ausgabe 3 besitzt dieselbe
Kanalbindung wie Ausgabe 1. Weil Ausgabe 1 bei Niko das Angebot übersprungen hat, wird
Ausgabe 3 einmal manuell am vorhandenen Installationsort eingespielt. Der automatische Dialog
auf diesem Gerät lässt sich danach mit der nächsten höheren freigegebenen Ausgabe abnehmen.

Für diese Probe wurde **Windows-Ausgabe 4** aus demselben geprüften Programmstand
`81b7393` gebaut. Alle **31 Paketprüfungen** von Ausgabe 3 auf Ausgabe 4 bestanden.
Der private Beleg `u4/qualification-from-u3.json` liegt im genannten Freigabeordner.
Das Setup hat 840.294.400 Bytes und SHA-256
`5959090d2b909ab46d178468b4eebec7dc4aeb55d1e37b5462fc0ab9108a413b`.
Manifest, Signatur und vollständiges Paket wurden im privaten NAS-Eingangsordner bytegleich
bestätigt. Nach Korrektur der Dienstrechte im Eingangsordner aktivierte der einmalige DSM-Auftrag
am 28. November Ausgabe 4. Der authentifizierte Abruf mit der Richtlinie von Ausgabe 3 lieferte
Manifest und Signatur mit HTTP 200 und erkannte Ausgabe 4 als Update. Die sichtbare Prüfung
mit **Später** und **Jetzt aktualisieren** auf Nikos PC steht aus.

Bei Niko blieb der Hinweis auch mit Ausgabe 3 und erreichbarer Ausgabe 4 aus. Der Explorer
wählt beim Laden eine Art und setzt dadurch `?species=…` in der Adresse der Hauptseite.
Die bisherige Prüfung erkannte danach das eigene Fenster nicht mehr. Dieselbe Abweichung
blockierte auch die Übergabe nach einer Zustimmung. Die Korrektur akzeptiert die optionale
Artauswahl ausschließlich auf der eigenen lokalen Explorer-Hauptseite. Fremde Adressen und
andere Pfade bleiben gesperrt.

Die getrennte Electron-Probe mit dem entpackten Setup von Ausgabe 3 hat die automatische
Artauswahl im echten Renderer nachgebildet. Mit der Update-Richtlinie aus dem Paket und
der signierten Beschreibung von Ausgabe 4 erreichte die korrigierte Startlogik den Dialogaufruf.
Die simulierte Wahl **Später** ließ den Paketdownload aus. Das echte Fenster auf Nikos PC
und die Zustimmungsprobe am Zielgerät sind weiterhin offen.

Die korrigierte **Windows-Ausgabe 5** wurde aus der getrennten Baukopie `0d16295` erstellt.
Alle **608 Desktop-Tests**, **176 Installer-Tests** und **31 Paketprüfungen** vom tatsächlich
bei Niko installierten Setup der Ausgabe 3 sind bestanden. Lokale Testentwürfe, Arbeitsdaten
und die Git-Kennung blieben beim Wechsel erhalten. Die Update-Richtlinie verwendet weiterhin
dieselbe private Quelle und denselben öffentlichen Schlüssel.
Das Setup `Arten-Explorer-Setup-0.1.0-55fea414017e-u5-64949c8787a25e83-x64.exe` und
`qualification-from-u3.json` liegen im privaten Unterordner `u5/` des genannten Freigabeordners.
Die EXE hat 840.295.936 Bytes und SHA-256
`73894460b0c523f9bd3623c1b1e8d6b58af8a630ce55cec9d823bb05e8ede00e`.
Für Nikos vorhandene Ausgabe 3 ist der direkte manuelle Wechsel auf Ausgabe 5 vorgesehen.
Die sichtbare Abnahme nutzt anschließend eine höhere freigegebene Ausgabe im gleichen Kanal.

**Windows-Ausgabe 6** stammt aus demselben Programm- und Setup-Quellstand `0d16295`.
Alle **31 Paketprüfungen** von Ausgabe 5 auf Ausgabe 6 bestanden. Mit der echten Oberfläche
aus dem entpackten Paket der Ausgabe 5, ausgewählter Art und geprüfter Signatur erreichte
die lokale Probe den Dialogaufruf. Die simulierte Wahl **Später** lud kein Paket.
Das Setup hat 840.295.936 Bytes und SHA-256
`3b876544b0fafe68b3d3f76e3d918dff8c54e3079762f68ca8e1261277b25443`.
Das Paket, `qualification-from-u5.json` und die Signatur liegen im privaten Ordner `u6/`.
Die Dateien wurden im NAS-Eingangsordner bytegleich bestätigt. Der DSM-Auftrag aktivierte
Ausgabe 6 am 28. November. Der authentifizierte Abruf mit der Richtlinie von Ausgabe 5
lieferte Manifest und Signatur mit HTTP 200 und erkannte Ausgabe 6 als Update.
Die vollständige Installation über das Updateangebot auf Nikos PC steht aus.

Niko bestätigte den automatisch erscheinenden Hinweis für Ausgabe 6 und die erneute
Anzeige nach **Später**. Nach **Jetzt aktualisieren** stoppte die Schließprüfung mit
der Meldung zu einer laufenden Arbeit. Der konkrete Status auf seinem PC ist aus der
bisherigen Meldung nicht ablesbar. Im folgenden Quellstand zeigt der Hinweis zum Beispiel
**v0.1.0 · Build 6**. Vor der Setup-Übergabe wartet der Explorer kurz auf laufende Anfragen.
Ein gespeicherter pausierter Taxonomieauftrag bleibt erhalten und blockiert den Programmwechsel
in der getrennten Prüfung nicht mehr. Wenn eine laufende Arbeit oder offene Medienprüfung
die Übergabe verhindert, benennt der Dialog den erkannten Grund.

**Windows-Ausgabe 7** wurde aus dem getrennten Programmstand `ac59dd1` mit derselben
öffentlichen Git-Grundlage wie Ausgabe 5 und 6 gebaut. Alle **31 Paketprüfungen** mit dem
tatsächlichen Setup von Ausgabe 5 als Vorgänger sind bestanden. Die Prüfung umfasst
den bestehenden Installationsort, die lokalen Arbeitsdaten und entpackte Testentwürfe
sowie den mitgelieferten Windows-Updatehelfer. Das Setup
`Arten-Explorer-Setup-0.1.0-55fea414017e-u7-a83c2f7b45ed8704-x64.exe` liegt mit
`qualification-from-u5.json` und den signierten Freigabedateien im privaten Unterordner
`u7/` desselben Freigabeordners. Es hat 840.302.592 Bytes und SHA-256
`24af5e12dccbe27ac72646af45bad59938233dd6b0ae33bf79475fa0655f0aa9`.
Ausgabe 7 ist im privaten NAS-Kanal aktiv. Der angemeldete Abruf mit der Richtlinie
von Ausgabe 5 erkennt sie direkt als Update. Der Durchlauf auf Nikos PC steht aus.

Die bestehende Ausgabe 5 führt beim ersten Wechsel ihre eigene Schließprüfung aus.
Ein noch gemeldeter Arbeitsvorgang kann darin die Übergabe verhindern. Wenn der gleiche
Abbruch nach dem vollständigen Beenden und erneuten Start wieder auftritt, kann das geprüfte
Setup bei geschlossenem Arten-Explorer einmalig am vorhandenen Ort aktualisieren. Der neue
Downloadfortschritt und der neue Wartehinweis werden vom installierten Build 7 bei späteren
Updates angezeigt. Das Setup von Build 7 zeigt bereits beim Wechsel seinen Fortschritt.

Felix musste Ausgabe 7 auf dem Zielgerät manuell installieren. Der nächste automatische
Test beginnt mit dieser Installation und Windows-Ausgabe 8 als angebotener Folgeausgabe.

#### Windows-Grundlage Build 8

**Windows-Ausgabe 8** aus Programmstand `23e6c1d` hat die 31 Paketprüfungen mit dem
tatsächlichen Setup von Ausgabe 7 als Vorgänger bestanden. Der native Starttest prüft,
dass das Setup eine Startbestätigung abwartet und beim vorzeitigen Ende des Starters offen bleibt.
Setup und `qualification-from-u7.json` liegen im Unterordner `u8/` der privaten Bauablage.
Die EXE hat 840.306.176 Bytes und SHA-256
`bdcd5e0d4ab1b7289d9ce613a525105301ada06eada3b87f8414a091e2e0b518`.
Ausgabe 8 war im privaten NAS-Updatekanal aktiv. Die getrennte Probe mit dem Aktualisierer
von Ausgabe 7 hat die Abwahl und die Übergabe an das geprüfte Setup nach einer kurzen
Wartezeit bestätigt. Felix bestätigte am 28. November 2026 den erfolgreichen automatischen
Durchlauf auf Nikos PC und bestimmte Ausgabe 8 als Windows-Grundlage. Das vollständige
Paket, die signierte Freigabe, der vorherige Paketstand und die Baukopie `temp/wr-u8-20261128`
mit Programmstand `23e6c1d` dienen als Ausgangspunkt für die weitere Paketierung.

Nach der Zielgeräteprobe wurden vier bytegleich geprüfte lokale Setup-Kopien aus den
früheren Signaturordnern `u1-integrated`, `u2`, `u4` und `u6` entfernt. Das spart
3.361.178.112 Bytes. Die ursprünglichen Setups, signierten Beschreibungen und
Prüfberichte dieser Ausgaben sind erhalten. Sechs leere Testordner der Baukopien
wurden entfernt. Die Baukopie von Build 8 bestand die Git-Konnektivitätsprüfung.

#### Windows-Korrekturausgabe Build 9

**Windows-Ausgabe 9** aus Programmstand `ca4acea` ergänzt auf Basis von Build 8 den direkten
Einstieg **FN-Nutzung bestätigen …** unter **Datenbank-Aktionen → Taxonomiedatenbank**.
Ein gespeicherter angehaltener Taxonomieauftrag verhindert den lesenden Vergleich der lokalen
Arbeitsstände nicht mehr. Die Prüfung der vollständigen und unveränderten FN-Katalogmenge gilt
weiterhin vor der Taxonomie-Aktualisierung.

Alle 31 Paketprüfungen mit Ausgabe 8 als Vorgänger sind bestanden. Das Setup, der Paketbeleg
`qualification-from-u8.json` und die signierten Dateien liegen unter `u9/` der privaten
Bauablage. Das Setup hat 840.306.176 Bytes und SHA-256
`9d03f1c09b0d4ebe9199b4c145ca8cf53fc21ef0550f7d3ca1212c15023984a8`.
Ausgabe 9 ist im privaten NAS-Updatekanal aktiv. Der Aktualisierer von Build 8 hat sie
angemeldet erkannt und vollständig mit bestätigter Prüfsumme heruntergeladen. Die Bedienprobe
mit Nikos tatsächlich erfasstem Lightroom-Katalog steht aus.

#### Aktive Windows-Ausgabe 10 für die Lightroom-Ersteinrichtung

**Windows-Ausgabe 10** aus Programmstand `00276b1` wählt die Lightroom-Option bei erkannter
Neuinstallation voraus und erkennt die bereits vom Setup verwaltete Anbindung bei einem Update.
Der installierte Explorer kann ein fehlendes, signiertes Taxonomiepaar nach der Projektanmeldung
automatisch laden. Fortschritt und Ergebnis stehen unter **Datenbank-Aktionen → Taxonomiedatenbank**.
Der getrennte private Download hält die Setup-Datei auf ihrer bisherigen Größenordnung.

Die 31 Paketprüfungen einschließlich Wechsel vom echten Setup der Ausgabe 9 sind bestanden.
Die geprüfte und signierte Ausgabe liegt im privaten Unterordner `u10/`. SHA-256 des Setups ist
`29c2100830120f493f9d5333f4bd1f2133c5418ac450e17b2b60f9f3e3348d5e`.
Seit 28. November 2026 ist Ausgabe 10 im privaten NAS-Updatekanal aktiv. Der Build-9-Client
hat das Update nach Projektanmeldung erkannt und alle 840.312.320 Bytes mit bestätigter
Prüfsumme geladen. Der Nachweis liegt in `u10/live-nas-package-from-u9.json`. Felix bestätigte
auf Nikos PC die fehlerfreie Anzeige **Lightroom-Suchpaket ist eingerichtet.** Die gesonderte
Rückmeldung zum Installationsweg über den Updatehinweis auf diesem PC steht aus.
[Automatische Ersteinrichtung](../docs/lightroom-search-package.md#taxonomiestand-für-einen-zweiten-rechner-einrichten)

#### Windows-Ausgabe 11 für die automatische Lightroom-Ordnerwahl

In Ausgabe 10 konnte eine ausgewählte Art die Lightroom-Übergabe im eigenen Hauptfenster
blockieren. Ausgabe 11 prüft die tatsächliche Explorer-Seite auch mit ausgewählter Art. Nach der
Anmeldung am vorgesehenen FN-Projekt richtet der installierte Explorer den privaten NAS-Ordner
und den lokalen Arbeitsordner automatisch ein. Vorhandene Ordnerauswahlen bleiben gültig. Der
erste geschlossene Lightroom-Katalog wird gezielt zur Übergabe ausgewählt.

Der isolierte Programmstand `e82d20e` bestand 82 gezielte Tests, die ergänzenden Integrationsprüfungen
und alle 31 Paketprüfungen einschließlich Wechsel von Ausgabe 10. Das Setup in `u11/` hat
840.314.368 Bytes und SHA-256 `055cec07b6800a136638514b6808a4872652c9c7389d3e37efbbbc11c8eeebfb`.
Ausgabe 11 ist seit dem 28. November 2026 im privaten NAS-Updatekanal aktiv. Der Build-10-Client
hat sie nach Anmeldung erkannt und vollständig mit passender Prüfsumme geladen. Die sichtbare
Ordnerübernahme und der NAS-Zugriff auf Nikos PC sind in der dortigen Geräteprobe zu bestätigen.

#### Windows-Ausgabe 12 für den Lightroom-Übergabedialog

Ausgabe 12 lädt die Projektvorgabe der regulären Windows-Installation auch ohne Markierung
eines vom Setup verwalteten Lightroom-Plug-ins. Gleichzeitige Statusabrufe warten auf dieselbe
Ersteinrichtung. Der Dialog nutzt die normalen Explorer-Schaltflächen. Angemeldete Admins können
die lokalen Ordner auch im Lesemodus ändern. Katalogaktionen lassen sich direkt im Dialog über
den Bearbeitungsmodus freischalten.

Der isolierte Programmstand `52f4543` bestand 58 gezielte Tests und 31 Paketprüfungen einschließlich
Wechsel von Ausgabe 11. Die Browserprobe mit Beispieldaten bestätigte Darstellung und Bedienung.
Ein getrenntes Windows-Profil am laufenden FN-Projekt bestätigte die automatische Einrichtung beider
Ordner bei gleichzeitigen Statusabrufen. Das Setup in `u12/` hat die SHA-256-Prüfsumme
`323b3195a3ed6da984680bfad523350f027379bc89f21b2953c6be375304d749`.

Seit 28. November 2026 ist Ausgabe 12 im privaten NAS-Updatekanal aktiv. Der Client aus
Ausgabe 11 hat das Update nach Projektanmeldung erkannt und vollständig mit bestätigter
Prüfsumme geladen. Offen ist die Sichtprüfung der voreingestellten Ordner auf Nikos PC.

#### Vorheriges Paket mit Ordnerauswahl und Lightroom-Option

`Arten-Explorer-Setup-0.1.0-c0b853aa35c8-661b2eeef0c72590-preview-x64.exe` liegt mit
`package-qualified-niko.json` unter
`data/website/checks/installer-implementation-20261031/windows-20261122-niko-setup-ordner-lightroom/`.
Die Setup-Datei ist 833.974.272 Bytes groß. SHA-256 ist
`75f98c05c40c2876dd956ca60cfbdc85b47e1ca19489245064089c741b343ca6`.

Die Überarbeitung zeigt bei einer Erstinstallation die Ordnerauswahl und bei registrierter
Installation ausschließlich das Update am vorhandenen Ort. Sie bietet die automatische Einbindung
des Lightroom Classic-Plug-ins **0.4.24.44** an. Die 44 gezielten Windows- und Lua-Tests und
alle 30 Paketprüfungen sind bestanden. Die Lightroom-Verknüpfung wurde auf Windows in einem
Testordner angelegt, aktualisiert und entfernt. Die sichtbare Setup-Bedienung und tatsächliche
Plug-in-Ladung auf Nikos PC bleiben dort zu prüfen. Das private Paket ist unsigniert.

### Privater Prüfbau vor der Installer-Überarbeitung

`Arten-Explorer-Setup-0.1.0-c0b853aa35c8-ff15c47ff6d019c3-preview-x64.exe` liegt mit
`package-qualified-niko.json` unter
`data/website/checks/installer-implementation-20261031/windows-20261122-niko-aktueller-stand/`.
Die am 22. November gebaute Setup-Datei ist 833.970.688 Bytes groß. SHA-256 ist
`2698996b5696f5d7f9df58a4cd6e1d1002149cc9dab2645fb83439dcd572ee93`.

Das Paket enthält den veröffentlichten Katalog mit 66 Arten sowie den lokalen Explorer-Stand
mit korrigierten Auswahlbeschriftungen, Textvergleich und Zielzuordnung für bestehende Artseiten.
Alle 30 Paketprüfungen bestanden. Die Probe umfasst die Erstinstallation, das Update vom vorigen
Prüfpaket mit erhaltenen privaten Dateien und Offlineänderungen sowie Medienwerkzeuge,
Sprachprüfung und Lightroom-Katalogübergabe. Das Paket wird manuell installiert und ist unsigniert.
Die persönliche Anmeldung und native Bedienung auf Nikos PC werden dort geprüft.

### Voriger privater Prüfbau für Nikos PC vom 22. November

`Arten-Explorer-Setup-0.1.0-ecf84f6f80cb-1e2a5ae09bb9dace-preview-x64.exe` liegt mit
`package-qualified-niko-windows.json` unter
`data/website/checks/installer-implementation-20261031/windows-20261122-niko-current-preview/`.
Die Setup-Datei ist 834.046.976 Bytes groß. SHA-256 ist
`14f34280e788165e582124ac7eae3ae123b38d4b37ba2169750cb2bb5ab45cb5`.

Alle 30 getrennten Paketprüfungen bestanden. Dazu gehören die frische Installation, das Update vom
vorigen Prüfpaket mit erhaltenen privaten Daten und Offlineänderungen, der Katalogabgleich, die
Medienwerkzeuge, die Sprachprüfung und der Lightroom-Suchhelfer. Die Anmeldung am laufenden NAS,
die native Bedienung auf Nikos PC und die Suche in seinem Lightroom Classic werden dort abgenommen.

## Vorbereitete Beschaffung der Herstellerquellen

Die technische Quellenaufnahme vom **2. November** und der Abgleich vom **4. November**
grenzen die noch fehlenden Beilagen ein.
Binärdateien, Lizenztexte und die genannten Paketproben sind bereits gebunden; die folgende
Liste beschreibt zusätzliche Quellen-/Buildnachweise vor regulärer Weitergabe:

| Bereich | Konkret noch zu beschaffen oder aufzulösen |
| --- | --- |
| FFmpeg-Basis | Das Archiv zum vollständigen Hersteller-Commit ist geprüft und lokal abgelegt. Eventuelle abweichende Herstellerpatches und eingebundene Quellen bleiben aufzulösen. |
| Gyan Essentials | `ffmpeg.exe`, `ffprobe.exe`, Lizenz und README stimmen mit dem Hersteller-ZIP und dem Installer-Manifest überein. Elf in der Hersteller-README genannte Bibliotheksrevisionen sind lokal archiviert. Die genauen Bauanweisungen und weitere Bibliotheksrevisionen bleiben offen. |
| MinGit-Bestand | Die 67 Versionszeilen der gebundenen `runtime/git/etc/package-versions.txt` enthalten 65 eindeutige Einträge. Für die Zuordnung gelten diese Paketstände. |
| Git-Kern | Das Archiv zum Git-Tag `v2.56.0.windows.4` und das historische UCRT-Verpackungsrezept sind lokal abgelegt. Der Git-Archivexport und alle 14 zugehörigen Rezeptdateien stimmen mit den Herstellerprüfsummen überein. |
| Git Credential Manager | Die im Prüfpaket enthaltene Version `2.9.1-1` ist über das historische Rezept mit dem Hersteller-Quellarchiv verbunden. Die 51 ausführbaren Dateien, Bibliotheken und Konfigurationsdateien sowie `README.md`, `LICENSE` und `NOTICE` stimmen mit dem Paketmanifest überein. |
| Weitere MinGit-Komponenten | Alle 375 Dateien sind zugeordnet. Die Belege führen 62 Paketversionen und 51 signierte Quellarchive sowie die Eingaben und Erzeugungsschritte der MinGit-Paketierung. |

Ausgangspunkt sind der [gebundene Gyan-Release](https://github.com/GyanD/codexffmpeg/releases/tag/8.1.1)
und die [Hersteller-Buildseite](https://www.gyan.dev/ffmpeg/builds/). Das automatisch angebotene
Quellarchiv der Gyan-Supportablage ersetzt keinen vollständigen FFmpeg-/Bibliotheksquellbaum.
Für MinGit führen der [gebundene Release](https://github.com/git-for-windows/git/releases/tag/v2.56.0.windows.4)
und die [offiziellen Paketverwaltungsregeln](https://gitforwindows.org/package-management) zu den
Rezeptablagen. Die Zuordnung nutzt den historischen [Git-Paketstand](https://github.com/git-for-windows/MINGW-packages/commit/20a412e3b61c853fb3a290f02e78f59611d20342)
und das dazu passende [Credential-Manager-Rezept](https://github.com/git-for-windows/build-extra/blob/f6ae7ad327ce95acda72f4df41b263f71cf976c2/mingw-w64-git-credential-manager/PKGBUILD).
Die beiden privaten Prüfnachweise `git-core-recipe-verification.json` und `gcm-installer-binding.json`
liegen mit den Herstellerdateien in `data/website/checks/installer-provenance-20261031/mingit-2.56.0.4-20261104/`.
Für FFmpeg bleiben die eingebundenen Bibliotheksquellen und der genaue Hersteller-Baustand offen.

Die FFmpeg-Prüfung vom **4. November** bindet die vier Dateien an das Hersteller-ZIP
`ffmpeg-8.1.1-essentials_build.zip`. Beide Programme melden dieselben 58 Konfigurationsoptionen und
GCC 15.2.0 (MSYS2 Rev13). Die Quellarchive zu elf vom Hersteller genannten Git-Ständen sind lokal
gebunden, darunter libwebp, Opus, Vorbis, VPX und x265. Der signierte MSYS2-Quellcontainer bestätigt
das LAME-Basisarchiv **3.100** gegen sein Rezept. Die Gyan-Anpassungen für LAME sind offen.

Im FFmpeg-Binärprogramm steht **OpenAL Soft 1.25.1**. Die zugehörige veröffentlichte Basisquelle
ist abgelegt. Ob Gyan genau diesen Git-Stand oder zusätzliche Änderungen verwendet hat, bleibt offen.
Der private Beleg `ffmpeg-8.1.1-20261104/ffmpeg-installer-binding.json` enthält die Prüfwerte und
trennt die bestätigten Basisquellen vom weiterhin offenen vollständigen Gyan-Baurezept.
**35 lokale Medientests** zu Dekodierung, MP3-Schnitt, Spektrogrammen und Porträts sind bestanden.
[Gyan-Release](https://github.com/GyanD/codexffmpeg/releases/tag/8.1.1) ·
[LAME-Quellpaket](https://packages.msys2.org/packages/mingw-w64-ucrt-x86_64-lame) ·
[OpenAL Soft 1.25.1](https://github.com/kcat/openal-soft/releases/tag/1.25.1)

Ein eigener Windows-Prüfbau von **FFmpeg und FFprobe 8.1.1** ist mit der dokumentierten MSYS2-Umgebung,
den signierten WebP- und zlib-Quellen und statisch aus dem verifizierten Basisarchiv gebautem
LAME 3.100 abgeschlossen. Die beiden Programme importieren nur Windows-Systembibliotheken.
Die direkte Funktionsprobe und **64 lokale Medientests** mit dem Prüfbau sind bestanden. Rezepte,
Prüfergebnisse und Binärhashes liegen im privaten Beleg `ffmpeg-controlled-build-20261104/`.
Die Installer-Quellen übernehmen 25 hashgebundene Dateien aus diesem Stand. Die isolierte
Paketierungsprobe bestätigt beide Programme sowie die Quellarchive für FFmpeg, LAME, WebP und zlib,
Bauhinweise und Lizenztexte. Für GCC, MinGW CRT und winpthreads sind drei signierte Quellarchive
gegen die Rezeptprüfsummen von sechs signierten Binärpaketen geprüft und separat archiviert.
Das am 4. November gebaute und isoliert geprüfte Setup enthält ihre Lizenztexte und den Quellenbeleg.
Die Bereitstellung aller erforderlichen Quellen für eine Weitergabe und die Windows-Geräteabnahme
stehen separat aus.
[GCC-Paket](https://packages.msys2.org/packages/mingw-w64-ucrt-x86_64-gcc?repo=ucrt64) ·
[MinGW CRT](https://packages.msys2.org/packages/mingw-w64-ucrt-x86_64-crt) ·
[winpthreads](https://packages.msys2.org/packages/mingw-w64-ucrt-x86_64-winpthreads)

Der [historische Git-for-Windows-Paketrelease](https://github.com/git-for-windows/pacman-repo/releases/tag/2026-10-26T07-04-21.974091400Z)
liefert auch das offizielle Git-Quellpaket `mingw-w64-git-2.56.0.4-1.src.tar.gz` und die beiden
Dateiindizes für UCRT64 und x86_64. Alle drei Paketsignaturen sind gegen den dokumentierten
Herstellerschlüssel geprüft. Der enthaltene Git-Quellbaum hat dieselben 4.884 Einträge wie das
gebundene Tagarchiv. Bei 1.549 Dateien unterscheiden sich ausschließlich die Zeilenenden.
Alle 14 Rezeptdateien stimmen bytegenau mit der bereits geprüften Vorlage überein.

Alle 375 Dateien im MinGit-Abschnitt des Installer-Manifests stimmen bytegenau mit dem offiziellen
MinGit-ZIP überein. Die Zuordnung verwendet nur Indexeinträge mit exakt derselben Paketversion
und berücksichtigt die acht im MinGit-ZIP dokumentierten Pfadverschiebungen. Der private Beleg
`mingit-file-provenance.json` nennt je Datei die zugehörigen Indexpfade und mögliche Paketbesitzer.
Die Indexzuordnung belegt die Herkunft der Dateipfade. Für die 19 zugeordneten Paketversionen
liegen zwölf signierte Hersteller-Quellarchive vor, darunter Bash, curl, OpenSSH, die beiden
OpenSSL-Varianten und die MSYS2-Laufzeit. Der Nachweis verbindet die Pakete über die Prüfsummen
ihrer Binärarchive mit den historischen Herstellerreleases. Drei ältere Releaseeinträge enthalten
keine Prüfsumme. Dort wurde das jeweilige Binärarchiv heruntergeladen und direkt gegen den
signierten historischen Index geprüft. Die Quellarchive enthalten die passende Paketversion und
ihr jeweiliges Verpackungsrezept. Der private Nachweis `package-sources/source-coverage.json`
bindet die 203 Installerdateien, die Paketversionen und die zugehörigen Quellarchive.

Der Abgleich mit dem offiziellen MSYS2-Archiv ordnet weitere 159 Dateien über Pfad und identische
Bytes eindeutig 41 Binärpaketen zu. Die 44 dafür herangezogenen Binärarchive und die 37 zugehörigen
Quellarchive wurden mit dem dokumentierten MSYS2-Schlüsselbund geprüft. Die Prüfsumme des
Verpackungsrezepts im jeweiligen Quellarchiv stimmt mit der Bauinformation des Binärpakets überein.
Der private Nachweis `upstream-msys2/installer-source-coverage.json` verbindet diese Dateien mit
den geprüften Quellen und führt die gesondert zu prüfenden Verpackungsdateien einzeln.
[MSYS2-Archiv und Paketverwaltung](https://www.msys2.org/docs/package-management/)

Der Abgleich der letzten 13 Dateien bestätigt neun bytegleiche Eingaben im historischen
Git-for-Windows-SDK. Dazu gehört `getopt.exe`, das auch bytegleich im signierten `util-linux`-Paket
liegt. Die Zertifikatsdateien enthalten die entsprechenden 120 beziehungsweise 170 Zertifikate des
signierten Zertifikats-Basispakets. Für beide Pakete stimmt das Rezept im Quellarchiv mit der
Bauinformation des Binärpakets überein. Aus den Herstellerquellen beziehungsweise Paketindizes
wurden Lizenzdatei, Git-Konfiguration und Liste der acht verschobenen Befehle bytegleich
rekonstruiert. Die 65 eindeutigen Einträge der erzeugten Paketversionsliste sind durch die
historischen Indizes und die signierten MSYS2-Archive bestätigt. Der private Nachweis
`packaging-evidence/mingit-packaging-provenance.json` bindet alle 13 Dateien und ihre Eingaben.
Die Prüfung umfasst Signaturen, Dateivergleich und Quellenzuordnung. Ein vollständiger Nachbau
der Binärdateien und die Windows-/Lightroom-Geräteabnahme sind eigene Prüfungen.
[Historischer SDK-Stand](https://github.com/git-for-windows/git-sdk-64/tree/f77a9bb85f5114e1c4f52680e5da443ebb6161ec)

Die beiden offiziellen Basisarchive wurden am **3. November** auf Verzeichnispräfix, Bau- und
Lizenzdatei geprüft. Sie liegen privat in `data/website/checks/installer-provenance-20261031/`.

| Quelle | Archivdatei | Größe in Bytes | SHA-256 |
| --- | --- | ---: | --- |
| [FFmpeg 8.1.1](https://github.com/FFmpeg/FFmpeg/commit/239f2c733de417201d7ad3b3b8b0d9b63285b2b1) | `FFmpeg-239f2c733de417201d7ad3b3b8b0d9b63285b2b1.tar.gz` | 16.879.390 | `ec0aa20fb9f6fd3692ffc04dc12ffa43cfffc4a479e388ccd7910ec6cfe188a2` |
| [Git für Windows 2.56.0.windows.4](https://github.com/git-for-windows/git/commit/581291682ad5a238c08c93d1f5bd4518382a3230) | `git-for-windows-581291682ad5a238c08c93d1f5bd4518382a3230.tar.gz` | 12.877.769 | `b3c99008b16c26fedf21891d9ba26e4e462f62f0c07ee0672bfcba16fff85218` |
