# Freaking DJ — werkafspraken voor Claude

Android-app (Expo SDK 57, React Native 0.86, React 19.2, TypeScript): persoonlijke "AI DJ" voor Spotify.
Eigenaar: Joshua van Gelder (Nederlands; antwoord in het Nederlands). Stijl: bijna Spotify (donker, groen
`#1ED760`, pill-knoppen, Figtree), eigen naam en icoon, geen Spotify-logo.

## Werkwijze met Joshua
- Joshua werkt vanaf zijn telefoon (Galaxy S25) + GitHub. Geen afhankelijkheid van een desktop.
- Hij installeert de APK uit GitHub Releases. Elke push naar `main` = nieuwe build + release `build-N`.
- Kort en concreet rapporteren; na een push eerst de snelle `checks`-job bekijken, de APK-build duurt ~10 min.

## Claude via zijn abonnement (géén API-key)
- De app zet een verzoek in branch `dj-data` (`requests/<id>.json`) en start `.github/workflows/dj.yml`
  (workflow_dispatch, run-name `DJ <id>`).
- Die workflow draait de **officiële, ongewijzigde Claude Code** (`npm i -g @anthropic-ai/claude-code`,
  `claude -p`) met secret `CLAUDE_CODE_OAUTH_TOKEN` (gemaakt met `claude setup-token`, 1 jaar geldig).
  Dat is de door Anthropic ondersteunde manier voor Pro/Max in GitHub Actions. Geen `--bare` (die leest geen OAuth).
- **Warme DJ**: bij het openen van de app start `dj.yml` met `request_id=standby` (run-name `DJ standby`):
  `dj/standby.mjs` blijft 10 min na het laatste verzoek klaarstaan en pakt nieuwe `requests/` meteen op
  (git fetch elke 1,5 s). Staat er geen warme DJ, dan start de app een losse run. Vangnet: na 75 s alsnog een losse run.
- Snelheid: `--effort low` (niet voor haiku), pool-nummers zonder titel/artiest in het antwoord, 5 reserves,
  nieuwe nummers parallel opzoeken, geschiedenis vooraf ophalen, app pollt elke 2 s.
- `dj/handle.mjs` (via `run.mjs` of `standby.mjs`) schrijft `responses/<id>.json` met `status` ok | limiet | token | fout (+ `resetAt`). De app
  toont limiet/token/storing; daarnaast `status.claude.com/api/v2/summary.json`.
- Claude krijgt `dj/prompt.md` als systeemprompt en `dj/schema.json` als `--json-schema`; alleen WebSearch.
  Werkmap is een lege tmp-map, zodat Claude dit bestand niet ziet.

## Harde regels (de app controleert ze zelf in `src/logic/rules.ts`)
Nooit een playlist/album starten (alleen losse nummers + wachtrij) · toevoegen = alleen achteraan, niets
dubbel · vervangen pas na het huidige nummer (tenzij skippen mag), oude wachtrij echt weg (Spotify kan de
wachtrij niet leegmaken → oude nummers overslaan met volume kort op 0, daarna terugzetten) · blocklist (Loreen)
· Eurovisie-favoriet "Viva, Moldova!" (Satoshi) altijd in een Eurovisie-wachtrij · worship alleen op verzoek ·
actief apparaat gebruiken, nooit zelf overzetten; niets actief → pc `joshua-mooore`, nooit de Denon.

## Bijsturen (`src/logic/adjust.ts`)
`adjustKind` herkent toevoegen ("doe er X bij", "voeg … toe", "nog 2 nummers …"), weghalen ("haal X weg",
"geen X") en breed ("rustiger", "meer NF"). Bij toevoegen/weghalen voegt de app Claudes antwoord zelf samen
(`mergeAdjusted`): de rest blijft gegarandeerd staan in dezelfde volgorde; bij toevoegen gaat `count` omhoog.
Plan krijgt `parentId`/`change`/`addedIds` → knop "Vorige versie" en toegevoegde nummers gemarkeerd.
In Live DJ komen toegevoegde nummers vooraan in `upcoming`.
**"Meer <artiest>"** (`src/logic/wishes.ts`): `wishArtists` haalt bekende artiesten (`knownArtists`: pool, meta, sessie) uit je eigen tekst
("meer Alex Warren", "alex warren", "minder AC/DC", "geen nummers meer van NF"); "meer pop/pop rock" is geen artiest en blijft voor Claude.
Claude krijgt `moreArtists` (gaat voor het profiel, ook gym), en de app dwingt het zelf af: `gymOk` en artiest-patronen gelden niet voor
gevraagde artiesten (nummer-patronen wel), en na `enforce` zet `boostWanted` op elke 2e plek (vanaf plek 1, bij twee artiesten om en om)
een nummer van die artiest; te weinig → `sp.searchTracks('artist:"X"')` (`artistTracks`: geen sped-up/akoestisch/live). Niet bij
toevoegen/weghalen. In Live DJ onthoudt `LiveState.moreArtists` de wens (`updateWishes` in `steer`, alleen uit wat je typte, niet uit de
sessie-samenvatting) en gaat die mee in elk bijsturen, ook automatisch; nieuwe "meer Y" vervangt, "minder/geen/genoeg X" haalt weg.
Aanleiding 25-11: "meer alex warren" in de gym gaf 1 Alex Warren-nummer op 15 (Claude: "je hoorde al veel Alex Warren"; gym-regels).

## Live DJ (`src/logic/live.ts`, `src/live.tsx`, native `LiveQueuer.kt`)
Zet steeds maar één nummer vooruit in de Spotify-wachtrij en kiest het volgende pas als ons nummer begint.
- **De meeluister-dienst doet het klaarzetten** (`LiveQueuer`), zodat het ook met je scherm uit op tijd gebeurt:
  op de Spotify-broadcast "nummer gewisseld" (direct) én door zelf `GET /me/player` te doen vlak voor het eind
  van elk nummer (werkt ook als je op de pc of de Denon speelt). Partial wakelock zolang Live DJ loopt (max 4 u).
- Het Spotify-token is in native code (`SpotifyAuth`, SharedPreferences `fdj-auth`): één eigenaar van het
  roterende refresh-token. JS vraagt `W.accessToken()`; oude SecureStore-tokens worden eenmalig overgezet.
- JS geeft de dienst de kandidaten (al gecontroleerd op de regels) en neemt op elke tick over wat de dienst deed
  (`reconcileNative`: klaargezet nummer + geschiedenis). Vangnet: zet de dienst na 8 s niets klaar, dan doet JS het.
- Keuze na skips (JS `pickNext` en Kotlin `choose`, zelfde regels): geen zelfde artiest, geen nieuw na geskipt nieuw,
  na 2 skips in één stijl even een andere stijl. Houd die twee gelijk.
- Claude stuurt op de achtergrond bij (`makePlan` met `count: 15`) bij 2 snelle skips of < 5 over; handmatig via
  het Nu-scherm. Stopt vanzelf na 30 min niets spelen (JS én dienst).
- **Geen dubbelen na bijsturen** (`usedSet`/`isUsed` in `live.ts`): wat gespeeld is, nu speelt, klaarstaat of in de Spotify-wachtrij zit
  (ook een andere versie: `songKey`) komt nooit terug. Geldt in `applyReplan` (vlak voor het inpassen wordt eerst `reconcileNative`
  gedaan en `sp.queue()` opgehaald), `pickNext`, `candidates()` en bij `makePlan` met `excludeUsed` (dan echt geweigerd via
  `alreadyQueued`/`alreadyKeys`, niet alleen als tip aan Claude). De dienst filtert in `setCandidates` zelf ook op klaargezet/lastId/geschiedenis,
  omdat de app soms achterloopt. Reload-knop: `missingQueued` met `now` doet niets binnen `QUEUE_LAG_MS` (Spotify loopt na een skip achter)
  en kijkt eerst 2 s later nog eens voordat iets opnieuw wordt toegevoegd.
  `LiveState.served` (`withServed`) is het logboek van alles wat ooit klaargezet is, ook als het te snel geskipt werd om gezien te
  worden (of tijdens slaap): dat, plus Spotify's `recently-played` sinds de start, gaat mee in `usedSet`/`applyReplan`.
  **Sessiegeheugen in de dienst** (`LiveQueuer`, SharedPreferences `fdj-live`, sleutels `served` en `servedKeys`): de dienst onthoudt
  zelf elk nummer dat hij klaarzet of ziet spelen, ook zonder Apparaatuitzending (dan schrijft hij geen `history`). `setCandidates` en
  `choose` weigeren alles daarin, ook een andere versie via `key` (= `songKey`, door JS meegegeven in elke kandidaat). Een mislukte
  POST haalt het nummer weer uit het geheugen. `state()` geeft `served` terug en `reconcileNative` neemt die over in `LiveState.served`
  en haalt die nummers uit `upcoming`. Oorzaak van het terugkomen in build-15: de app zag alleen het laatst klaargezette nummer van de
  dienst, dus nummers die de dienst daarvoor klaarzette (snel geskipt, scherm uit) bleven in `upcoming` en gingen via `setCandidates` terug.
  Nog open: zonder broadcast schrijft de dienst geen `history`, dus `choose` past zich dan niet aan skips aan (alleen JS `pickNext` doet dat);
  en `liveStart` (herstart van de dienst) maakt `served` leeg, waarna alleen de JS-kant het geheugen nog heeft.
  Een `queuedId` dat al speelt is verouderd: `observe` en `reconcileNative` herstellen dat (de lus kiest dan het echte volgende), en de
  reload-knop zegt alleen "klopt" als het nummer echt in `q.next` staat; loopt de app achter (`appLagging`) dan herstelt hij niets.
- **Wisselen van sessie** (bv. Standaard → Gym, sinds 09-12): `start` stopt een lopende Live DJ eerst helemaal (`commit(null)` +
  `W.liveStop()`), zodat de dienst tijdens het vervangen geen oude nummers klaarzet. Sessienummer `gen` (telt op bij start en stop):
  lusrondje (`tick`, via `put`/`stale`), `replan` en `resync` leggen niets meer vast als er intussen een andere sessie is.
  Aanleiding: een rondje van de oude Standaard-sessie las de oude toestand, wachtte op Spotify en zette die daarna over de nieuwe
  Gym-sessie heen ("Live DJ · Standaard" in de gym).
- **Reload-knop op het Nu-scherm** (`resync` in `live.tsx`, `missingQueued` in `live.ts`): controleert of `queuedId` nog in de
  Spotify-wachtrij staat (of al speelt) en zet het anders opnieuw klaar, ook bij de dienst (`liveSetQueued`). Voor als je de
  wachtrij leegmaakte terwijl Live DJ liep. Beperking: Spotify toont maar ±20 nummers van de wachtrij.
- **Restricted device**: sommige Connect-apparaten (bv. "Kantoor") nemen geen wachtrij-commando's aan (403). `live.tsx`
  onthoudt dat apparaat (`restrictedDev`), probeert het niet steeds opnieuw en toont uitleg; bij een ander apparaat
  gaat het vanzelf weer door. Overzetten doen we nooit zelf.

## Vibe-profielen (`src/logic/profiles.ts`)
Joshua gebruikt vooral 3 vibes: **Standaard** (zijn dagelijkse muziek), **Gym** (heel kieskeurig, alleen echte workout-bangers)
en **Worship**; ~5% is iets anders (`overig`, werkt zoals altijd). `profileOf` herkent ze (Legday/sportschool/workout = gym).
- Claude krijgt `profile` + `profileNotes` (`PROFILE_NOTES`) mee; `dj/prompt.md` zegt dat die vóór de algemene smaak gaan.
- Leren per profiel: `sameVibe` (Legday = Gym) voor "geen zin in" (`rejectReason`, `notInThisVibe`). `vibeStats`/`provenIds`:
  nummers die bij deze vibe vaker helemaal gehoord dan geskipt zijn staan vooraan in de pool met `|here Nx`; bewezen nummers die
  niet in de pool staan gaan als `provenExtra` mee (en tellen niet als "nieuw").
- Gym: minder nieuw (`newEveryFor`: 1 per 6), en `enforce` haalt alles onder energie 4 weg ("te rustig voor de gym"),
  behalve bewezen gym-nummers; aangevuld uit de reserves. **Energie komt van Claude** en die gaf in de gym bijna alles een 4–5
  (25-11: Paralyzed/Hate Myself van NF = 5), dus de gym-notes geven nu ijkpunten per nummer (niet per artiest; bij twijfel 3) en
  zeggen dat bijsturen na skips nooit naar rustiger/poppier mag.
- **Geen gym-nummer** (`computeSignals` stap 3b, `NotNowEntry.gym`): in de gym telt ook een skip in een reeks (daar zoek je een banger).
  Vroeg geskipt (`earlySkip`: voor de helft) vaker dan helemaal gehoord in de gym → "geen zin in" bij Gym met `gym: true`, blijft
  tot 60 d (`GYM_SKIP_DAYS`), uit de pool voor Claude en `rejectReason` "in de gym geskipt". Herhaling (12 u) en late skips tellen niet.
  Staat in Geleerd onder Gym met uitleg ("2× in de gym geskipt"); wissen werkt zoals bij "geen zin in". Geldt niet buiten de gym.
- **Heard today bij Gym** (`heardRecentlyFor`): alleen wat je in de gym hoorde. Anders schoven je beste gym-nummers (overdag in
  Standaard gehoord) naar achter plek 8 en begon de gym met zwakkere nummers.
- **Standaard = alle muziek die Joshua leuk vindt behalve worship** (niet alleen "on repeat"): hele pool, alle genres; `vibeStats`
  telt bij Standaard plays uit elke vibe behalve worship.
- Live DJ-plays (ook reserves) krijgen de Live-vibe via `tagPlays(…, live)`, zodat de gym-sessies echt meetellen.

## Pool en "nieuw" (`src/logic/pool.ts`, sinds 02-12)
Klacht: weinig eigen nummers terug en NIEUW bij nummers die hij al vaak hoorde. Oorzaak: de pool kwam alleen uit Spotify (toplijsten,
laatste 50, opgeslagen; ~70 `nu`), dus wat hij via de DJ afluisterde ontbrak; Claude bood dat steeds als nieuw aan (Believer 41×,
Wake Me Up 29×) en de app markeerde nieuw alleen als het niet "bewezen bij deze vibe" was.
- `ownHeard` + `withOwnHistory`: alles wat `learned.plays` (60 d) of het **langetermijngeheugen** (`learned.archive`, een jaar) minstens
  één keer helemaal hoorde gaat de pool in met `|heard Nx` (worship-sessies alleen bij Worship). Laatste 30 d gehoord = `nu` (ook een
  Spotify-`ouder`-nummer), anders `ouder`; meest gehoord eerst. Hoes/artiesten uit eerdere voorstellen (`planTracks`); ontbreekt de hoes,
  dan haalt `fetchCovers` hem op (`sp.track`, max 40).
- **Langetermijngeheugen** (`archivePlays`, `HeardEntry`): per songKey hoe vaak helemaal gehoord (buiten/bij worship) en wanneer laatst;
  `store.addEvents` telt nieuwe plays erbij (eerste keer gevuld uit de 60 d plays), > 365 d eruit, max 3000. **Apart opgeslagen**
  (AsyncStorage `fdj-heard-v1`, alleen bij wijziging): één Android-waarde mag niet boven ~2 MB (CursorWindow) en de hoofdwaarde is al
  ~1,4 MB. Mislukt het lezen bij het opstarten, dan schrijft de app niets terug (anders overschreef een lege app alles).
- `poolForClaude`: max `nu` 300; `ouder` 160 = altijd de 60 vaakst gehoorde oudere (`OUDER_TOP_HEARD`), de rest rouleert per dag door
  alle andere oudere nummers (eigen geschiedenis, opgeslagen, oude toplijsten).
- NIEUW (`isNew`) = niet in de pool of het geheugen en nooit helemaal of minstens half gehoord (`heardKeys`), ongeacht Claude's `new`.
- Opgeslagen nummers: tot 500 (`savedTracks`, bladzijden tegelijk); na de eerste 200 zonder hoes in `history` (opslag klein houden).
- `buildPool` zet `src` (top/saved/recent); `topTracks` haalt tot ~99 per periode (tweede bladzijde vanaf offset 49).
- Patronen: in toplijst/opgeslagen (`establishedKeys`) = bekend nummer, ook met `fromPlanNew`; een oud oordeel met reden "nieuw…"
  op zo'n nummer wordt opgeheven en opnieuw beoordeeld.
- Prompt: elk pool-nummer is bekend, nooit als nieuw teruggeven; nieuw = echt ongehoord, liever niet de grootste klassiekers.
- **Schakelaar "Nieuwe nummers"** (sinds 10-12, `rules.newTracks`, ontbreekt = aan; `NewTracksSwitch` op startscherm, Nu-scherm bij
  Live DJ en Regels): uit = alleen bekende nummers. Claude krijgt `newTracks: false` (`dj/lib.mjs`: "newTracks: OFF", geen newEvery-regel;
  gaat voor profiel, moreArtists en Joshua's eigen regels). De app dwingt het zelf af: `withoutNew` na `enforce` (aanvullen met bekende
  reserves), "meer X" zoekt dan geen onbekende nummers, Live DJ: `withoutNewLive` op elke tick en meteen bij uitzetten, `allowed` weigert
  nieuw, `start` begint met het eerste bekende nummer, chip "Meer nieuw" verborgen. Wat al klaarstaat in Spotify blijft. Weer aanzetten
  brengt weggehaalde nummers niet terug; bij de volgende bijsturing komen er weer nieuwe.

## Leren van skips (`src/logic/learning.ts`)
Native module `modules/spotify-watcher` (Kotlin): voorgronddienst (specialUse) die de Spotify-broadcasts
`com.spotify.music.metadatachanged` / `playbackstatechanged` opvangt ("Apparaatuitzending" in Spotify aan)
en als JSON-regels wegschrijft; ook spraakherkenning via `RecognizerIntent` (nl-NL).
Signalen, sterk → zwak: te vaak gedraaid (≥5× in 4 d → 14 d rust),
geen zin in (bekende los geskipt, per vibe), **patronen** (`findPatterns`, `Signals.patterns`).
**Patronen (`src/logic/patterns.ts`, sinds 24-11; vervangt "vermoedelijk niet leuk" + de vraagkaart; de app vraagt niets meer).**
Joshua vond vragen storend; een snelle skip mag niets meteen "niet leuk" maken. Ontwerp getoetst met onderzoek (Spotify/Deezer/Pandora,
Lamere 2014, Montecchio 2020, Kapoor 2015, Mozilla 2022, NN/g; zie projectdoc). Drempels staan in `PATTERN`.
- **Telskip** = losse skip: niet binnen 12 u na een eerdere play van hetzelfde nummer (`repeat`), niet zelf gewist bij "geen zin in".
  Gewicht: < 30 s = 1, tot de helft = 0,5, na de helft = 0 (telt niet én reset niet); > 30 dagen oud × 0,5; Live DJ × 0,75 als je daar
  de laatste 14 d ≥ 10 procentpunt vaker skipt (`liveFactor`, `Play.live`). Reeks (2+ op rij, `inRun`) = neutraal, behalve als het nummer
  of de artiest in ronde 1 al op minder staat: dan 0,5.
- **Per leergroep** (`learnGroup`: gym, worship, standaard = al het andere). Teller per groep = telskips sinds laatst helemaal afgeluisterd
  in díe groep (en sinds "Toch leuk": `learned.songOk[countKey]`, `learned.artistOk[key]`, of oud `decisions[id]='afgewezen'`+`asked[id]`).
  Overal (`vibe: null`) pas als 2+ groepen "weg" zijn; pauze geldt altijd overal.
- **Nummer** (`countKey`: Remastered/Radio Edit/feat./jaartal samen, live/remix apart): bekend 2 (2+ sessies) → `minder`, 4 over 3+ dagen →
  `weg`, of `pauze` (30 d) als het 3+ keer helemaal gehoord werd in de 30 d vóór de eerste skip (verzadiging). Nieuw: één skip in de eerste
  helft → `minder` (niet opnieuw voorstellen), 1,5 in 2 sessies → `weg`. **Artiest** (`artistKey` = hoofdartiest, gasten tellen niet):
  2 verschillende nummers in 2+ sessies → `minder`, 3 over 3+ dagen → `weg`. Patroon vervalt zonder telskip in 30 d.
- **Oordelen vastleggen** (`learned.verdicts`, sleutel `song:<countKey>@<groep>`): weg = 8 weken (ronde 1), daarna 30 d als **test**
  (`phase: 'test'`, level minder, Claude krijgt `retest`: één ervan na plek 8). Snel geskipt (< 30 s) tijdens de test → weer weg, 16 weken
  (ronde 2+). Zelf helemaal afgeluisterd → oordeel weg. `store.addEvents` slaat gewijzigde oordelen op (`sameVerdicts`); `evaluatePatterns`
  is puur, dus scherm en opslag zien hetzelfde. Opschonen van plays (60 d/4000) laat oordelen staan.
- **Effect**: `weg` → `rejectReason` ("waarschijnlijk niet meer leuk" / "<artiest> steeds geskipt"); `pauze` → "even te vaak gehoord";
  `minder` → `enforce` niet in de eerste `FRESH_START` en hooguit `LESS_ARTIST_MAX` (2) per minder-artiest. Claude: `lessOften`, `disliked`
  (+ weg), `avoidArtists`, `lessArtists`, `retest`, `lessStyles`; pool-markers `|skipped lately` en `|retest`. `dj/lib.mjs` rendert ook nog
  `suspectedDislike` van oudere app-versies.
- **Stijl-hint** (`Signals.styles`, `Play.style` via `tagPlays`): 3+ artiesten van één stijl geskipt in 2+ sessies (30 d), ≥ helft geskipt →
  alleen een zachte hint aan Claude per groep, nooit afgedwongen.
- **Melding** (`latestNotice`, startscherm op de plek van de oude vraagkaart): één regel "Nieuw geleerd: …" bij nieuw weg/pauze, met
  "Oké" en "Ongedaan maken" (= Toch leuk), hooguit één per 20 u (`learned.noticeSeenAt`). Geleerd-scherm: Toch leuk / Nooit meer
  (nummer → `bevestigd`, artiest → blocklist; blocklist-artiesten krijgen geen patroon meer via `blockedArtists`).
Skips tellen niet als ze in een reeks van 2+ skips op rij zitten (je zoekt iets). Losse skips tellen ook in Live DJ
gewoon mee (patronen, "geen zin in" per vibe, en `pickNext` past zich aan). "Waar je naartoe skipte" (jumpTargets)
bestaat niet meer: je koos dat nummer niet, dus het is geen wens (ook niet in `pickNext`).
**Herhaling**: een skip van een nummer dat je in de 12 uur ervoor al hoorde (app-plays of Spotify recently-played) is neutraal
(`REPEAT_WINDOW_MS`): meestal Live DJ opnieuw gestart met bijna dezelfde wachtrij. Om dat te voorkomen krijgt `makePlan` `heardRecently`
(laatste 12 u) mee: in de pool `|heard today`. Ze mogen blijven (Joshua vindt ze leuk), maar `delayRepeats` zet ze na de eerste
`FRESH_START` (8) plekken, verspreid; het artiestenblokje blijft staan. Niet bij bijsturen.
**"Geen zin in" zelf beheren** (Geleerd-scherm, `NotNowSection`): per vibe-groep (`vibeGroup`: profiel of vibe-tekst) wissen, alles wissen
(tweemaal tikken), naar een andere vibe verplaatsen en zelf toevoegen (zoeken in pool + meta). Opslag: `learned.notNowCleared`
(`${id}|${groep}` → skips tot dan tellen niet) en `learned.notNowManual` (verloopt niet). Logica: `removeNotNow`/`addNotNow`/`moveNotNow`/
`clearNotNowGroup`/`notNowGroups`; `notNowActive` (uit skips 7 d, zelf toegevoegd altijd).

## Bouwen en controleren (sandbox zonder npm)
- `npm install` werkt lokaal niet; Google Maven/SDK ook niet. Wel: node 22, `tsc`, python3.
- Tests: `npm test` (node --experimental-strip-types). Logica-bestanden importeren elkaar met `.ts`-extensie.
- Kotlin-check zonder Android SDK: kotlinc (GitHub-release) met kleine stubs voor `android.*` en `org.json` compileert `LiveQueuer.kt` los (Maven is geblokkeerd).
- Typecheck lokaal: `./scripts/typecheck-local.sh` (stubs in `scripts/typecheck-stubs.d.ts`).
- CI `android.yml`: job `checks` (tests, expo install --fix, tsc) en job `build` (prebuild, Gradle, release).
  Fouten staan als annotations (`title=gradle|tsc|test`); lees ze via de API (check-runs → annotations).

## Architectuur
- `App.tsx`: fonts, providers, eigen route-stack (tabs DJ/Regels/Geleerd/Instellingen, `plan`, `now`), minispeler.
- `src/store.tsx`: state in AsyncStorage (`fdj-state-v1`): rules, learned, plans, history (pool), settings.
  Tokens (GitHub, Spotify) in SecureStore.
- `src/job.tsx`: lopende klussen (Claude-verzoek, wachtrij zetten) + Claude-status.
- `src/services/`: `spotify.ts` (PKCE, redirect `freakingdj://callback`), `github.ts`, `player.ts`
  (toevoegen/vervangen), `dj.ts` (verzoek → antwoord → opzoeken → regels), `watcher.ts`, `status.ts`.
- `src/live.tsx`: Live DJ-lus (zie boven).
- `src/logic/`: pure logica met tests (`rules`, `learning`, `pool`, `queue`, `live`, `adjust`, `status`, `text`, `base64`).

## Spotify Web API (development mode, 2026)
Beschikbaar: top items, recently played, saved tracks, search (max 10), player (queue get/add, play, next,
devices, volume). Weg: artist top tracks, new releases, popularity, batch-endpoints. Refresh-token ~6 maanden.
