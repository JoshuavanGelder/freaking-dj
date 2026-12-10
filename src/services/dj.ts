// De DJ zelf: geschiedenis ophalen, verzoek naar GitHub, wachten op Claude, nummers opzoeken
// en de harde regels toepassen.
import * as sp from './spotify';
import * as gh from './github';
import { buildPool, buildRequest, bestMatch, heardKeys, ownHeard, parseAnswer, plainTrack, poolForClaude, withOwnHistory, type ClaudeItem, type ClaudeRef, type DjResponse } from '../logic/pool';
import { computeSignals, countKey, dislikedKeys, heardRecentlyFor } from '../logic/learning';
import { enforce, isFavorite, newTracksOn, parseVibe, rejectReason, withoutNew, type EnforceContext } from '../logic/rules';
import { artistTracks, boostWanted, isWanted, knownArtists, wishArtists } from '../logic/wishes';
import { adjustKind, describeChange, mergeAdjusted, type AdjustKind } from '../logic/adjust';
import { songKey } from '../logic/text';
import { provenIds, vibeStats } from '../logic/profiles';
import type { Learned, Plan, PlanItem, PoolTrack, Rules, Signals, Track } from '../logic/types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type History = { pool: PoolTrack[]; recent: { id: string; at: number }[]; fetchedAt: number };

/** Haalt je luistergeschiedenis op bij Spotify. */
export async function fetchHistory(): Promise<History> {
  const [topShort, topMedium, topLong, recent, saved] = await Promise.all([
    sp.topTracks('short_term'),
    sp.topTracks('medium_term'),
    sp.topTracks('long_term'),
    sp.recentlyPlayed(),
    // Tot 500 opgeslagen nummers (ook die van maanden geleden); na de eerste 200 zonder hoes, zodat de opslag klein blijft.
    sp.savedTracks(500).catch(() => [] as Track[]),
  ]);
  return {
    pool: buildPool({ topShort, topMedium, topLong, recent, saved: saved.map((t, i) => (i < 200 ? t : { id: t.id, name: t.name, artists: t.artists, durationMs: t.durationMs })) }),
    recent: recent.map((r) => ({ id: r.track.id, at: r.playedAt })),
    fetchedAt: Date.now(),
  };
}

export function signalsFor(learned: Learned, history: History | null, now = Date.now(), blockedArtists: string[] = []): Signals {
  return computeSignals(learned, {
    known: new Set((history?.pool ?? []).map((t) => t.id)),
    knownKeys: new Set((history?.pool ?? []).map((t) => countKey(t.name, t.artists[0] ?? ''))),
    // In je Spotify-toplijsten of opgeslagen: dat ken je echt, ook als de app het ooit (onterecht) als nieuw aanbood.
    establishedKeys: new Set((history?.pool ?? []).filter((t) => t.src === 'top' || t.src === 'saved').map((t) => countKey(t.name, t.artists[0] ?? ''))),
    recentPlays: history?.recent ?? [],
    blockedArtists,
    now,
  });
}

export class DjError extends Error {
  kind: 'limiet' | 'token' | 'fout' | 'setup';
  resetAt: string | null;
  url?: string;
  constructor(kind: DjError['kind'], message: string, resetAt: string | null = null, url?: string) {
    super(message);
    this.kind = kind;
    this.resetAt = resetAt;
    this.url = url;
  }
}

export type DjInput = {
  vibeText: string;
  adjust?: string | null;
  previous?: Plan | null;
  rules: Rules;
  learned: Learned;
  history: History;
  repo: gh.RepoRef;
  model: string;
  favorite: Track | null;
  onStatus: (text: string) => void;
  cancel: { cancelled: boolean };
  /** Live DJ: aantal nummers voor aanvullen (anders rules.count). */
  count?: number;
  /** Soort bijsturing; anders afgeleid uit `adjust`. */
  adjustKind?: AdjustKind;
  /** Live DJ: al gespeeld in deze sessie; komt niet terug. */
  extraAvoid?: Track[];
  /** Live DJ: alles in `avoid` (Spotify-wachtrij + extraAvoid) ook echt weigeren, niet alleen als tip aan Claude geven. */
  excludeUsed?: boolean;
  /** Live DJ: "meer Alex Warren" uit deze sessie (al uit je eigen tekst gehaald). Anders leest de app het uit vibe + bijsturing. */
  moreArtists?: string[];
  /** Nummers uit eerdere voorstellen (met hoes en alle artiesten), voor je eigen geschiedenis in de pool. */
  knownTracks?: Track[];
};

export type DjOutput = { plan: Plan; response: DjResponse; favorite: Track | null };

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Zoekt je Eurovisie-favoriet op Spotify (één keer; de app onthoudt hem). */
export async function resolveFavorite(rules: Rules, known: Track | null): Promise<Track | null> {
  const f = rules.eurovisionFavorite;
  if (known && songKey(known.name, known.artists) === songKey(f.title, [f.artist])) return known;
  const found = await sp.searchTracks(`track:${f.title} artist:${f.artist}`).catch(() => []);
  return bestMatch(found, f.title, f.artist) ?? bestMatch(await sp.searchTracks(`${f.title} ${f.artist}`).catch(() => []), f.title, f.artist);
}

async function resolveNew(item: ClaudeItem): Promise<Track | null> {
  const strict = await sp.searchTracks(`track:${item.title} artist:${item.artist}`).catch(() => []);
  const hit = bestMatch(strict, item.title, item.artist);
  if (hit) return hit;
  const loose = await sp.searchTracks(`${item.title} ${item.artist}`).catch(() => []);
  return bestMatch(loose, item.title, item.artist);
}

async function toPlanItems(list: ClaudeItem[], refs: Map<string, PoolTrack>, unresolved: string[], knownKeys = new Set<string>()): Promise<PlanItem[]> {
  // Nieuwe nummers tegelijk opzoeken (max. 4 tegelijk), de volgorde blijft zoals Claude hem gaf.
  const slots: (PlanItem | null)[] = new Array(list.length).fill(null);
  const toFind: number[] = [];
  list.forEach((it, i) => {
    const known = it.ref ? refs.get(it.ref) : undefined;
    if (known) {
      slots[i] = { track: plainTrack(known), style: it.style, isNew: false, energy: it.energy };
    } else if (it.title && it.artist) {
      toFind.push(i);
    }
  });
  let next = 0;
  const worker = async () => {
    while (next < toFind.length) {
      const i = toFind[next++];
      const it = list[i];
      const track = await resolveNew(it);
      // Al eens helemaal gehoord, of in je geschiedenis (ook als Claude het als nieuw aanbiedt): dat is niet nieuw voor je.
      if (track) slots[i] = { track, style: it.style, isNew: (it.new || !it.ref) && !knownKeys.has(songKey(track.name, track.artists)), energy: it.energy };
      else unresolved.push(`${it.title} – ${it.artist}`);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return slots.filter((x): x is PlanItem => !!x);
}

/** Nummers die de app alleen uit je eigen geschiedenis kent hebben geen hoes: die even bij Spotify ophalen (max. 4 tegelijk). */
async function fetchCovers(items: PlanItem[], onStatus: (text: string) => void): Promise<Map<string, Track>> {
  const found = new Map<string, Track>();
  const todo = [...new Set(items.filter((it) => !it.track.image).map((it) => it.track.id))].slice(0, 40);
  if (!todo.length) return found;
  onStatus('Hoesjes ophalen');
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const id = todo[next++];
      const t = await sp.track(id).catch(() => null);
      if (t && t.id === id) found.set(id, t);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return found;
}

const withCovers = (items: PlanItem[], covers: Map<string, Track>): PlanItem[] =>
  covers.size ? items.map((it) => (covers.has(it.track.id) ? { ...it, track: covers.get(it.track.id)! } : it)) : items;

/** Vraagt Claude (via GitHub Actions) om een voorstel en maakt er een gecontroleerde wachtrij van. */
export async function makePlan(input: DjInput): Promise<DjOutput> {
  const { learned, history, repo, onStatus, cancel } = input;
  // Toevoegen/weghalen: de rest van de lijst blijft staan. Bij toevoegen is er ruimte voor de extra nummers.
  const prevItems = input.previous?.items ?? [];
  const adj = input.adjust ? (input.adjustKind ? { kind: input.adjustKind, count: adjustKind(input.adjust).count } : adjustKind(input.adjust)) : null;
  const count =
    input.count ??
    (adj && prevItems.length && adj.kind === 'toevoegen' ? prevItems.length + adj.count : adj && prevItems.length && adj.kind === 'weghalen' ? prevItems.length : undefined);
  const rules = count ? { ...input.rules, count } : input.rules;
  const now = Date.now();
  // Bij bijsturen kan de aanpassing zelf iets vragen ("begin met NF", "toch worship").
  const base = parseVibe(input.vibeText, rules);
  const extra = input.adjust ? parseVibe(input.adjust, rules) : null;
  const vibe = {
    ...base,
    artistStart: extra?.artistStart ?? base.artistStart,
    worship: base.worship || !!extra?.worship,
    eurovision: base.eurovision || !!extra?.eurovision,
  };
  const signals = signalsFor(learned, history, now, rules.blockedArtists);
  // Pool = Spotify-geschiedenis + wat de app je zelf helemaal heeft horen afluisteren (tot een jaar), zodat je echt gehoorde
  // nummers terugkomen en niet meer als "nieuw" worden aangeboden.
  const pool = withOwnHistory(history.pool, ownHeard(learned.plays, { worship: vibe.profile === 'worship', knownTracks: input.knownTracks, archive: learned.archive }), now);
  // Zelf gevraagd: "meer Alex Warren" (in de vibe, de bijsturing of eerder in deze Live DJ-sessie).
  const known = knownArtists(pool, learned.meta);
  const more = [...(input.moreArtists ?? wishArtists(input.adjust ?? '', known).more), ...wishArtists(input.vibeText, known).more].filter(
    (a, i, all) => all.findIndex((b) => b.toLowerCase() === a.toLowerCase()) === i,
  );

  onStatus('Wat er nu speelt bekijken');
  const avoid: Track[] = [];
  try {
    const q = await sp.queue();
    if (q.current) avoid.push(q.current);
    avoid.push(...q.next.slice(0, 20));
  } catch {
    /* geen actief apparaat: prima */
  }

  avoid.push(...(input.extraAvoid ?? []));
  // Wat je bij deze vibe (of hetzelfde profiel, bv. Legday = Gym) al helemaal afluisterde.
  const stats = vibeStats(learned, vibe.text);
  const proven = provenIds(stats);
  // Wat je de laatste 12 uur al hoorde (app + Spotify): niet in de eerste 8, zodat opnieuw starten niet bijna dezelfde wachtrij geeft.
  // Bij Gym alleen wat je in de gym hoorde. Niet bij bijsturen: dan blijft de bestaande lijst gewoon staan.
  const heardRecently = input.adjust ? new Set<string>() : heardRecentlyFor(vibe.text, learned.plays, history.recent, now);
  const used = input.excludeUsed ? { ids: new Set(avoid.map((t) => t.id)), keys: new Set(avoid.map((t) => songKey(t.name, t.artists))) } : null;
  const ctx: EnforceContext = { rules, vibe, signals, now, dislikedKeys: dislikedKeys(signals, learned), proven, heardRecently, moreArtists: more, ...(used ? { alreadyQueued: used.ids, alreadyKeys: used.keys } : {}) };
  const refs: ClaudeRef[] = poolForClaude(pool, ctx);
  const id = newId();
  const request = buildRequest({
    id,
    vibe,
    adjust: input.adjust ?? null,
    adjustMode: adj?.kind ?? null,
    previous: input.previous ?? null,
    refs,
    rules,
    signals,
    learned,
    avoid: avoid.slice(0, 80), // de weigering hierboven (ctx) geldt voor alles; Claude hoeft maar de meest recente te lezen
    now: new Date(now),
    model: input.model,
    stats,
    heardRecently,
    moreArtists: more,
  });

  onStatus('Verzoek naar GitHub sturen');
  await gh.ensureDataBranch(repo);
  await gh.putRequest(repo, id, request);
  // Staat er een warme DJ klaar? Dan pakt die het verzoek meteen op; anders een losse run starten.
  let standby = await gh.standbyState(repo).catch(() => null);
  let dispatched = false;
  if (!standby) {
    await gh.dispatch(repo, id);
    dispatched = true;
  }

  // Wachten op het antwoord (Claude Code draait in GitHub Actions).
  const started = Date.now();
  let response: DjResponse | null = null;
  let runUrl: string | undefined;
  let lastRunCheck = Date.now();
  while (!response) {
    if (cancel.cancelled) throw new DjError('fout', 'Gestopt');
    const secs = Math.round((Date.now() - started) / 1000);
    if (!dispatched) {
      onStatus(standby === 'klaar' ? `Claude stelt je wachtrij samen (${secs} s)` : `De DJ warmt op (${secs} s)`);
      // Vangnet: de warme DJ is net gestopt of doet het niet; dan alsnog een losse run.
      if (Date.now() - lastRunCheck > 20_000) {
        lastRunCheck = Date.now();
        standby = await gh.standbyState(repo).catch(() => standby);
        if (!standby || secs > 75) {
          await gh.dispatch(repo, id);
          dispatched = true;
        }
      }
    } else if (Date.now() - lastRunCheck > 8_000) {
      lastRunCheck = Date.now();
      const run = await gh.findRun(repo, id).catch(() => null);
      if (run) {
        runUrl = run.url;
        if (run.status === 'completed' && run.conclusion !== 'success') {
          // De workflow schrijft ook bij fouten een antwoord; kijk nog één keer.
          await sleep(3000);
          response = await gh.getResponse(repo, id).catch(() => null);
          if (!response) throw new DjError('fout', `De DJ-workflow is mislukt (${run.conclusion}).`, null, run.url);
          break;
        }
        onStatus(run.status === 'queued' ? `Wachten op een machine bij GitHub (${secs} s)` : `Claude stelt je wachtrij samen (${secs} s)`);
      } else {
        onStatus(`Workflow starten (${secs} s)`);
      }
    }
    if (secs > 13 * 60) throw new DjError('fout', 'Claude deed er te lang over (meer dan 13 minuten).', null, runUrl);
    await sleep(2000);
    response = await gh.getResponse(repo, id).catch(() => null);
  }

  if (response.status !== 'ok' || !response.answer) {
    const kind = response.status === 'ok' ? 'fout' : response.status;
    const e = new DjError(kind, response.message || 'Claude gaf geen antwoord.', response.resetAt, runUrl);
    (e as any).response = response;
    throw e;
  }
  const answer = parseAnswer(response.answer);
  if (!answer) throw new DjError('fout', 'Het antwoord van Claude was leeg of onleesbaar.', null, runUrl);

  onStatus('Nummers opzoeken in Spotify');
  const refMap = new Map(refs.map((r) => [r.ref, r.track]));
  const unresolved: string[] = [];
  // Nieuw = nooit eerder gehoord: niet in je geschiedenis (Spotify + app) en nooit helemaal afgeluisterd. Claude's eigen "new" telt niet.
  const knownKeys = heardKeys(pool, learned.plays, learned.archive);
  for (const pid of proven) {
    const m = learned.meta[pid];
    if (m) knownKeys.add(songKey(m.name, [m.artist.split(',')[0].trim()]));
  }
  const [items, spares, favorite] = await Promise.all([
    toPlanItems(answer.items, refMap, unresolved, knownKeys),
    toPlanItems(answer.spares, refMap, [], knownKeys),
    vibe.eurovision ? resolveFavorite(rules, input.favorite) : Promise.resolve(input.favorite),
  ]);
  const favInItems = items.some((it) => isFavorite(it.track, rules));
  if (vibe.eurovision && !favorite && !favInItems) unresolved.push(`${rules.eurovisionFavorite.title} – ${rules.eurovisionFavorite.artist} (favoriet)`);

  // Bij toevoegen/weghalen voegen we zelf samen, zodat de rest gegarandeerd blijft staan.
  let merged = items;
  let change: string | undefined;
  let addedIds: string[] | undefined;
  if (adj && prevItems.length) {
    const m = mergeAdjusted(prevItems, items, adj.kind);
    merged = m.items;
    change = describeChange(m.added.length, m.removed.length);
    addedIds = m.added.map((x) => x.track.id);
  }

  // Schakelaar "Nieuwe nummers" uit: de app haalt zelf alles weg wat nieuw is (ook als Claude er toch een gaf).
  const noNew = !newTracksOn(rules);
  const enforced = enforce(merged, spares, { ...ctx, favorite });
  const checked = noNew ? withoutNew(enforced, rules.count) : enforced;

  // "Meer Alex Warren": de app zorgt zelf dat het er echt in zit (ongeveer elk tweede nummer). Levert Claude te weinig,
  // dan zoekt de app nummers van die artiest op Spotify. Niet bij toevoegen/weghalen: dan blijft de rest zoals hij was.
  if (more.length && (!adj || adj.kind === 'breed')) {
    const have = [...checked.items, ...checked.spares].filter((it) => isWanted(it.track, more)).length;
    let extraItems: PlanItem[] = [];
    if (have < Math.ceil(checked.items.length / 2)) {
      onStatus(`Meer ${more.join(' en ')} zoeken`);
      const found = (await Promise.all(more.map((a) => sp.searchTracks(`artist:"${a}"`).catch(() => [] as Track[])))).flat();
      const style = [...checked.items, ...checked.spares].find((it) => isWanted(it.track, more))?.style ?? 'Op verzoek';
      extraItems = artistTracks(found, more)
        .filter((t) => !rejectReason(t, { ...ctx, favorite }))
        .map((t) => {
          const k = songKey(t.name, t.artists);
          return { track: t, style, isNew: !knownKeys.has(k), energy: 4 };
        })
        .filter((it) => !noNew || !it.isNew);
    }
    const boosted = boostWanted(checked.items, checked.spares, extraItems, more);
    checked.items = boosted.items;
    checked.spares = boosted.spares;
  }
  const covers = await fetchCovers([...checked.items, ...checked.spares], onStatus);
  checked.items = withCovers(checked.items, covers);
  checked.spares = withCovers(checked.spares, covers);
  const plan: Plan = {
    id,
    vibe: vibe.text,
    title: adj && adj.kind !== 'breed' && input.previous ? input.previous.title : answer.title || vibe.text,
    note: adj && adj.kind !== 'breed' && input.previous ? input.previous.note : answer.note,
    createdAt: Date.now(),
    items: checked.items,
    spares: checked.spares,
    removed: checked.removed,
    unresolved,
    parentId: input.previous?.id,
    change,
    addedIds,
  };
  return { plan, response, favorite };
}
