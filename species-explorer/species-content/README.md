# Arteninhalte exportieren

Stand: 2026-11-20. Diese Modulgrenze enthält lesende Exporte und den ausdrücklich bestätigten
Übernahmeweg für die öffentlichen FN-Dateien im Explorer-Arbeitsordner.

## Website-Daten aus dem gemeinsamen Bestand vorbereiten

Im Bearbeitungsmodus bietet eine aktuell intern freigegebene Art **Website-Daten vorbereiten** an.
Die Aktion liest die ausgewählte Artfassung frisch, prüft die gebundenen Dateien und legt das Paket
im privaten Datenordner unter `website-transfer` ab. Der Explorer zeigt den vollständigen Ordnerpfad.
Das Paket enthält die beiden Datensätze für diese eine Art, vorhandene Karte und Artporträt samt
öffentlichen Metadaten und bei vorhandener Tierstimme die gebundenen Aufnahme-, Quellen- und Spektrogrammdateien.
Die Liste in `transfer.json` bindet die Dateigrößen und Prüfsummen an die freigegebene Artfassung.

Aus dem Paket und dem aktuellen FN-Dateibestand entsteht in einem getrennten Ordner eine Vorschau,
einschließlich des neu aufgebauten Fehlstellenberichts. Die Projektvalidierung kontrolliert die
vorgesehene Gesamtfassung. **In FN-Daten übernehmen** übernimmt die vorab geprüfte Dateidifferenz.
Ändert sich vorher die gemeinsame Artfassung oder eine betroffene FN-Datei, verlangt der Explorer eine
neue Vorschau. Bei Wiederholung der gleichen Übernahme zeigt der Explorer, dass diese Artfassung bereits
in den FN-Daten steht. `fn-daten.patch` hält die geprüfte Änderung im privaten Paket fest.
Der Explorer speichert bei der Übernahme einen privaten Freigabenachweis für den Arbeitsordner.
Er gilt auch nach einem Neustart. **Website-Übernahme prüfen** gleicht alle übernommenen Artfassungen
mit dem gemeinsamen Projekt ab. Unmittelbar vor dem Git-Transfer prüft der Explorer Freigabe und
Fassung erneut. Bei Änderungen muss die aktuelle Artfassung nach ihrer internen Freigabe erneut
vorbereitet werden. Sind die FN-Dateien weiterhin gleich, genügt **Artfassung bestätigen**.
Solange ein gemeinsamer Nachweis offen ist, führt der Veröffentlichungsweg über den gemeinsamen
Bestand. Nach bestätigtem Git-Abgleich löscht der Explorer den offenen Nachweis. Eine unklare
Teilanwendung erhält die Dateien und das private Übergabepaket für die Prüfung. Die öffentliche
Squarespace-Freigabe erfolgt im dazugehörigen Artseitenablauf.

Vor dem Git-Transfer speichert der Explorer den geprüften Commit und dessen Ziel im privaten
Nachweis. Nach einer unterbrochenen Übertragung führt **Website-Übernahme prüfen** zu
**Unterbrochene Übertragung prüfen**. Ist genau dieser Commit am Git-Ziel angekommen, wird nur
der lokale Git-Stand abgeglichen. Darauf folgende, einzeln geprüfte App-Katalog-Commits sind
zulässig. Ist das Ziel noch auf dem ursprünglichen Stand, gibt es eine neue Vorschau mit
ausdrücklicher Freigabe. Abweichende Git-Ziele, andere Folge-Commits oder ein widersprüchlicher
lokaler Index halten den Abgleich an. Der gespeicherte Nachweis bleibt dann erhalten.

`selectSpeciesPageUrls(speciesData,clusterRows,altPages?)` ordnet vorhandene Slugs den bereits belegten
Artseitenadressen zu. Mehrdeutige oder fehlende Adressen bleiben offen; Seitenpfade werden nicht geraten.
`captureSpeciesPages(selected,{concurrency?})` liest genau diese öffentlichen HTML-Seiten mit höchstens
vier gleichzeitigen Anforderungen, ohne Cookies, Redirectfolge, Linkscan oder Bilddownloads. Rohbytes,
Abrufzeitpunkt und SHA256 bleiben für eine private Quellbindung verfügbar. Historische gespeicherte
HTML-Beispiele werden nur als historische Quellen verwendet, nicht als neue Abrufe ausgegeben.

`exportSpeciesCatalog({speciesData,speciesList,pages,assetsRoot,generatedAt?})` verlangt alle Eingaben
ausdrücklich. `pages` ist eine Map von bestehendem Slug auf `{url,html}`; `assetsRoot` ist ein absoluter
Assetordner. Der Aufrufer entscheidet über einen Abruf und die private Ablage. Es gibt keine automatische
Suche in Produktionsdaten und keinen Import beim Programmstart.

Der Export verwendet den produktiven, begrenzten und nicht ausführenden
`parseWebsiteEditorialPage` sowie `parseWebsiteAltPage`. Er bewahrt Überschriften, Absatz- und Listenfolge
und die tatsächliche Galeriereihenfolge. Dynamisch leeres `Allgemein` wird aus den vorhandenen JSON-Werten
ergänzt. Eine leere Kartenrubrik mit vorhandenem `media.map` zählt als mediengestützter Abschnitt.
Die Paritätsprüfung behandelt `Subphylum`, `Taxon ID` und `IUCN-Zuordnung` als Quelldaten.
Der öffentliche Katalog verwendet sieben Taxonomieränge und stellt diese technischen Felder nicht
unter **Allgemein** dar. Andere nicht abgebildete Quellfelder bleiben als Prüfabweichung sichtbar.
Die einleitende Artüberschrift bleibt erhalten. Andere leere oder nicht zugeordnete Fachtexte verhindern
einen vollständigen Abschluss. Wissenschaftlicher Name und Species-Rang enthalten den vollständigen Namen.

Lokale Medien werden über den bestehenden `sanitizeAssetName` aufgelöst. Vorhandene `portrait.webp`,
`map.jpg` und `sound.mp3` erhalten bestehende GitHub-Pages-Adressen, exakte Dateigrößen und frisch gelesene
SHA256-Werte. Fehlendes Porträt oder fehlende Karte bleibt ein offener Befund. Eine nicht vorhandene Aufnahme
bleibt eine leere `sounds`-Liste; daraus wird keine biologische Aussage über Lautäußerungen abgeleitet.
Vorhandene Spektrogramme sind als abgeleitete Quelldateien gebunden. Das Katalogschema 1 besitzt dafür
keinen gesonderten Medienslot; sie werden weder als zweite Aufnahme noch als Galeriefoto ausgegeben.
Die separate [öffentliche App-Freigabe](../../mobile/CATALOG.md#neue-arten-automatisch-übernehmen)
ergänzt den Spektrogrammverweis anhand des veröffentlichten Hashregisters und prüft die ausgelieferten
Bytes. Mit ausdrücklich übergebenem veröffentlichtem Fehlstellenbericht erlauben Export und
Paritätsprüfung die dort dokumentierten Medienlücken. Der Standardexport für den Desktopimport
prüft Karte und Porträt weiterhin als vollständige Bestandteile.

Die Medienattribution übernimmt ausschließlich vorhandene ausgewählte Werte: bei Aufnahmen `recordist`,
`license`, `source`, `url`; bei Illustrationen `type`, `source`, `generation_method`. Interne Auftragsnotizen,
vollständige Prompts und Originaldateinamen werden nicht übernommen. Die Kartenquelle entspricht dem
vorhandenen IUCN-Hinweis im Kartenmodul. Fehlende Lizenzangaben werden nicht durch eine behauptete
Lizenzfreiheit ersetzt. Vorhandene NC-Hinweise bleiben als Text erhalten.

Galerie-IDs hängen von der kanonischen öffentlichen Bildquelle ab. Squarespace-Formatparameter ändern
diese Identität nicht. Zur Anzeige wird gegebenenfalls `format=1500w` gewählt. Alternativtext und Beschriftung
stammen ausschließlich aus der öffentlichen HTML-Ausgabe; lokale Entwürfe werden nicht gelesen. Für nicht
heruntergeladene Galeriefotos gibt es keine erfundenen Bytes, Prüfsummen oder bestätigten Offlinepakete.

Der Rückgabewert enthält `catalog`, `complete`, alle Einzelbefunde sowie Quellenbelege. Das Katalogobjekt
selbst bleibt beim vereinbarten Schema 1. `createSpeciesImportPlan(snapshot)` akzeptiert nur einen vollständig
geprüften Export und liefert Entwurfsvorschläge mit `proposedOnly:true`, ohne Freigabe oder Veröffentlichung.
Der tatsächliche, erneut bestätigte Dienstimport gehört zur späteren Integration.

`validateSpeciesSnapshot({snapshot,speciesData,pages,readAsset?})` prüft zusätzlich die komplette Artmenge,
alle strukturierten Werte, volle wissenschaftliche Namen, Fachtext- und Überschriftenparität, Galeriereihenfolge,
öffentliche Bildtexte, kanonische Medienkennungen und auf Wunsch die tatsächlichen lokalen Mediendateien.
Die private Snapshotquittung muss außerdem unveränderte JSON-/Programm-/Assetquellen und die entfernten
eigenen Capture-Tempdateien nachweisen. Ein lokaler Export ersetzt keine CMS-, NAS- oder Geräteabnahme.

Tests: `node --no-warnings --test --test-isolation=none --test-concurrency=1 species-explorer/species-content/export.test.mjs`.
Die synthetischen Dateifixtures entstehen ausschließlich in einer eigenen `scripts/test-temp.mjs`-Sitzung.
Zwei versionierte öffentliche `<main>`-Ausschnitte unter `fixtures/` prüfen zusätzlich volle Fachtext-
und Bildfolge-Parität. Sie enthalten nur redaktionelle Textblöcke und Galeriemarkup, keine Skripte,
Styles, Kopf-/Fußzeilen, Trackingattribute oder Bilddateien. Vor der Übernahme wurden sämtliche
Parserabschnitte, Absätze, Blockbelege und Galeriequellen sowie die vollständigen exportierten Inhalte
mit den unveränderten privaten Originalbelegen verglichen. Die Metadaten nennen öffentliche URL,
ursprünglichen Beobachtungszeitpunkt und eigene Ausschnittbytes/SHA256; Inhaltsprüfsummen binden auch
die komplette Parserausgabe und Galerie-Bildtexte. Die Tests benötigen keine privaten Laufzeitdateien
und führen keine neuen Websiteabrufe aus. Die bestehenden LF-Regeln gelten auch für diese Hashbindungen.
