// De kandidaten uit je luistergeschiedenis en het verzoek dat naar Claude gaat.
import type { HeardEntry, Learned, Plan, PlanItem, Play, PoolTrack, Rules, Signals, Track, VibeInfo } from './types.ts';
import { norm, normTitle, songKey } from './text.ts';
import { FRESH_START, rejectReason, type EnforceContext } from './rules.ts';
import { PROFILE_NOTES, newEveryFor, profileOf, sameVibe, type VibeStat } from './profiles.ts';
import { notNowActive } from './learning.ts';
import { learnGroup, patternApplies, patternFor, primaryArtist } from './patterns.ts';

export type HistoryInput = {
  topShort: Track[]; // laatste ~4 weken
  topMedium: Track[]; // laatste ~6 maanden
  topLong: Track[]; // ~jaar en langer
  recent: { track: Track; playedAt: number }[]; // laatste 50
  saved: Track[]; // opgeslagen nummers
};

/** Maakt één lijst: eerst je huidige favorieten ('nu'), dan oudere nummers om te herontdekken. */
export function buildPool(h: HistoryInput): PoolTrack[] {
  const plays = new Map<string, number>();
  for (const r of h.recent) plays.set(r.track.id, (plays.get(r.track.id) ?? 0) + 1);
  // Toplijsten en opgeslagen nummers ken je echt. Wat alleen in Spotify's laatste 50 staat kan ook net door de DJ geïntroduceerd zijn.
  const topKeys = new Set([...h.topShort, ...h.topMedium, ...h.topLong].map((t) => songKey(t.name, t.artists)));
  const savedKeys = new Set(h.saved.map((t) => songKey(t.name, t.artists)));
  const out: PoolTrack[] = [];
  const seenId = new Set<string>();
  const seenSong = new Set<string>();
  const push = (t: Track, tier: 'nu' | 'ouder') => {
    const key = songKey(t.name, t.artists);
    if (seenId.has(t.id) || seenSong.has(key)) return;
    seenId.add(t.id);
    seenSong.add(key);
    const src = topKeys.has(key) ? 'top' : savedKeys.has(key) ? 'saved' : 'recent';
    out.push({ ...t, tier, plays: plays.get(t.id) ?? 0, src });
  };
  const recentByCount = [...new Map(h.recent.map((r) => [r.track.id, r.track])).values()].sort(
    (a, b) => (plays.get(b.id) ?? 0) - (plays.get(a.id) ?? 0),
  );
  h.topShort.forEach((t) => push(t, 'nu'));
  recentByCount.forEach((t) => push(t, 'nu'));
  h.topMedium.slice(0, 20).forEach((t) => push(t, 'nu'));
  h.topMedium.slice(20).forEach((t) => push(t, 'ouder'));
  h.topLong.forEach((t) => push(t, 'ouder'));
  h.saved.forEach((t) => push(t, 'ouder'));
  return out;
}

// ---------- je eigen luistergeschiedenis (wat de app je zelf heeft horen afluisteren) ----------
// Spotify geeft maar ~50 recente nummers en toplijsten die traag bijwerken. Wat je via de DJ (of zelf in Spotify) helemaal
// afluisterde stond daardoor vaak niet in de pool: Claude bood het dan aan als "nieuw" (Believer 41×), en de app zette er
// NIEUW bij. De app houdt zelf 60 dagen plays bij; alles wat je daarin helemaal hoorde is een bekend nummer.

const DAY_MS = 86400000;
/** Helemaal gehoord in de laatste 30 dagen = huidige favoriet ('nu'), anders 'ouder'. */
export const OWN_NU_DAYS = 30;

export type OwnHeard = { track: Track; full: number; skips: number; lastFull: number };

/** Langetermijngeheugen: zo lang en zoveel nummers. */
export const ARCHIVE_DAYS = 365;
export const ARCHIVE_MAX = 3000;

/** Telt helemaal afgeluisterde plays bij in het langetermijngeheugen (puur). Ouder dan een jaar valt eruit; hooguit 3000, recentste eerst. */
export function archivePlays(archive: Record<string, HeardEntry>, plays: Play[], now: number): Record<string, HeardEntry> {
  const out: Record<string, HeardEntry> = { ...archive };
  for (const p of plays) {
    if (p.outcome !== 'full') continue;
    const k = songKey(p.name, [primaryArtist(p.artist)]);
    const e = out[k] ?? { id: p.id, name: p.name, artist: p.artist, full: 0, wfull: 0, last: 0 };
    const worship = profileOf(p.vibe) === 'worship';
    out[k] = {
      ...e,
      ...(p.start >= e.last ? { id: p.id, name: p.name, artist: p.artist, last: p.start } : {}),
      full: e.full + (worship ? 0 : 1),
      wfull: e.wfull + (worship ? 1 : 0),
    };
  }
  const keep = Object.entries(out)
    .filter(([, e]) => now - e.last < ARCHIVE_DAYS * DAY_MS)
    .sort((a, b) => b[1].last - a[1].last)
    .slice(0, ARCHIVE_MAX);
  return Object.fromEntries(keep);
}

/**
 * Nummers die je minstens één keer helemaal hoorde (alle versies samen), meest gehoord eerst: de plays van de laatste 60 dagen
 * plus het langetermijngeheugen (een jaar). Worship-vibe: alleen wat je bij worship hoorde; anders alles behalve worship-sessies.
 * `knownTracks` (uit eerdere voorstellen) geeft hoes en alle artiesten; anders bouwen we het nummer uit de play.
 */
export function ownHeard(plays: Play[], opts: { worship: boolean; knownTracks?: Track[]; archive?: Record<string, HeardEntry> }): OwnHeard[] {
  const byId = new Map<string, Track>();
  const byKey = new Map<string, Track>();
  for (const t of opts.knownTracks ?? []) {
    if (!byId.has(t.id)) byId.set(t.id, t);
    const k = songKey(t.name, t.artists);
    if (!byKey.has(k) || (!byKey.get(k)!.image && t.image)) byKey.set(k, t);
  }
  type Acc = { id: string; name: string; artist: string; at: number; full: number; skips: number; lastFull: number; lengthMs: number };
  const per = new Map<string, Acc>();
  for (const p of plays) {
    if ((profileOf(p.vibe) === 'worship') !== opts.worship) continue;
    const k = songKey(p.name, [primaryArtist(p.artist)]);
    const s = per.get(k) ?? { id: p.id, name: p.name, artist: p.artist, at: p.start, full: 0, skips: 0, lastFull: 0, lengthMs: p.lengthMs };
    if (p.start >= s.at) Object.assign(s, { id: p.id, name: p.name, artist: p.artist, at: p.start, lengthMs: p.lengthMs });
    if (p.outcome === 'full') {
      s.full++;
      s.lastFull = Math.max(s.lastFull, p.start);
    } else s.skips++;
    per.set(k, s);
  }
  // Langetermijngeheugen: telt alles sinds het begon (ook deze 60 dagen), dus het hoogste getal geldt.
  for (const [k, e] of Object.entries(opts.archive ?? {})) {
    const n = opts.worship ? e.wfull : e.full;
    if (!n) continue;
    const s = per.get(k);
    if (s) {
      s.full = Math.max(s.full, n);
      s.lastFull = Math.max(s.lastFull, s.full ? e.last : 0);
    } else per.set(k, { id: e.id, name: e.name, artist: e.artist, at: e.last, full: n, skips: 0, lastFull: e.last, lengthMs: 0 });
  }
  const out: OwnHeard[] = [];
  for (const [k, s] of per) {
    if (!s.full) continue;
    const track = byId.get(s.id) ?? byKey.get(k) ?? { id: s.id, name: s.name, artists: s.artist.split(/,\s*/).filter(Boolean), durationMs: s.lengthMs };
    out.push({ track, full: s.full, skips: s.skips, lastFull: s.lastFull });
  }
  return out.sort((a, b) => b.full - a.full || b.lastFull - a.lastFull);
}

/**
 * Vult de Spotify-pool aan met je eigen luistergeschiedenis. Nummers die er al in staan krijgen `heard` (en worden 'nu' als je
 * ze de laatste 30 dagen helemaal hoorde); de rest komt erbij als bekend nummer (`src: 'eigen'`).
 * Volgorde: Spotify's huidige favorieten, dan je eigen recente nummers (meest gehoord eerst), dan de oudere (ook meest gehoord eerst).
 */
export function withOwnHistory(pool: PoolTrack[], own: OwnHeard[], now: number): PoolTrack[] {
  const recent = (o: OwnHeard) => now - o.lastFull < OWN_NU_DAYS * DAY_MS;
  const byId = new Map<string, OwnHeard>();
  const byKey = new Map<string, OwnHeard>();
  for (const o of own) {
    byId.set(o.track.id, o);
    const k = songKey(o.track.name, o.track.artists);
    if (!byKey.has(k)) byKey.set(k, o);
  }
  const used = new Set<OwnHeard>();
  const spotifyNu: PoolTrack[] = [];
  const upgraded: { t: PoolTrack; o: OwnHeard }[] = [];
  const ouder: PoolTrack[] = [];
  for (const t of pool) {
    const o = byId.get(t.id) ?? byKey.get(songKey(t.name, t.artists));
    if (!o) {
      (t.tier === 'nu' ? spotifyNu : ouder).push(t);
      continue;
    }
    used.add(o);
    const withHeard: PoolTrack = { ...t, heard: o.full };
    if (t.tier === 'nu') spotifyNu.push(withHeard);
    else if (recent(o)) upgraded.push({ t: { ...withHeard, tier: 'nu' }, o });
    else ouder.push(withHeard);
  }
  const added = own.filter((o) => !used.has(o));
  const ownNu = [
    ...upgraded,
    ...added.filter(recent).map((o) => ({ t: { ...o.track, tier: 'nu' as const, plays: 0, heard: o.full, src: 'eigen' as const }, o })),
  ].sort((a, b) => b.o.full - a.o.full || b.o.lastFull - a.o.lastFull);
  const ownOuder = added.filter((o) => !recent(o)).map((o) => ({ ...o.track, tier: 'ouder' as const, plays: 0, heard: o.full, src: 'eigen' as const }));
  // Bij de oudere nummers gaat wat je echt afluisterde voor (anders valt het weg achter de 160 opgeslagen/oude toplijst-nummers).
  const older = [...ownOuder, ...ouder].sort((a, b) => (b.heard ?? 0) - (a.heard ?? 0));
  return [...spotifyNu, ...ownNu.map((x) => x.t), ...older];
}

/** Alles wat je kent (pool, langetermijngeheugen, alles wat je helemaal of minstens half hoorde): zo'n nummer is nooit NIEUW. */
export function heardKeys(pool: PoolTrack[], plays: Play[], archive: Record<string, HeardEntry> = {}): Set<string> {
  const keys = new Set([...pool.map((t) => songKey(t.name, t.artists)), ...Object.keys(archive)]);
  for (const p of plays) {
    if (p.outcome === 'full' || (p.lengthMs > 0 && p.listenedMs >= p.lengthMs / 2)) keys.add(songKey(p.name, [primaryArtist(p.artist)]));
  }
  return keys;
}

/** Alle nummers uit eerdere voorstellen (met hoes), om je eigen geschiedenis mee aan te vullen. */
export function planTracks(plans: Plan[]): Track[] {
  return plans.flatMap((p) => [...p.items, ...(p.spares ?? [])].map((i) => i.track));
}

/** Puur het Spotify-nummer, zonder pool-velden. */
export function plainTrack(t: Track & Partial<PoolTrack>): Track {
  return { id: t.id, name: t.name, artists: t.artists, durationMs: t.durationMs, ...(t.image ? { image: t.image } : {}) };
}

export type ClaudeRef = { ref: string; track: PoolTrack };

/** Zoveel oudere nummers die je het vaakst helemaal hoorde staan er altijd in; de rest van de 160 plekken rouleert per dag. */
export const OUDER_TOP_HEARD = 60;

/**
 * Pool voor Claude: alleen wat mag, met korte verwijzingen (t1, t2 ...), zodat Claude geen id's hoeft te verzinnen.
 * Oudere nummers: altijd de 60 die je het vaakst helemaal hoorde (ook van maanden geleden); de rest van de plekken rouleert per dag
 * door alle andere oudere nummers (je eigen geschiedenis, opgeslagen, oude toplijsten), zodat elk oud nummer af en toe in beeld komt.
 */
export function poolForClaude(pool: PoolTrack[], ctx: EnforceContext, max = { nu: 300, ouder: 160 }): ClaudeRef[] {
  // Nummers die je bij deze vibe al helemaal afluisterde komen eerst (en tellen niet mee voor het maximum).
  const here: PoolTrack[] = [];
  const nu: PoolTrack[] = [];
  const old: PoolTrack[] = [];
  for (const t of pool) {
    if (rejectReason(t, ctx)) continue;
    if (ctx.proven?.has(t.id)) here.push(t);
    else if (t.tier === 'nu') {
      if (nu.length < max.nu) nu.push(t);
    } else old.push(t);
  }
  const byHeard = old.filter((t) => t.heard).sort((a, b) => (b.heard ?? 0) - (a.heard ?? 0));
  const top = byHeard.slice(0, Math.min(OUDER_TOP_HEARD, max.ouder));
  const topSet = new Set(top);
  const others = old.filter((t) => !topSet.has(t));
  const room = max.ouder - top.length;
  let rest = others;
  if (others.length > room) {
    const start = (Math.floor(ctx.now / DAY_MS) * room) % others.length;
    rest = [...others.slice(start), ...others.slice(0, start)].slice(0, room);
  }
  return [...here, ...nu, ...top, ...rest].map((track, i) => ({ ref: `t${i + 1}`, track }));
}

/** Wat de app aan de workflow geeft (wordt als JSON in de repo gezet). */
export type DjRequest = {
  id: string;
  createdAt: string;
  mode: 'nieuw' | 'bijsturen';
  vibe: string;
  adjust: string | null; // bij bijsturen: "rustiger", "meer NF" ...
  adjustMode: 'toevoegen' | 'weghalen' | 'breed' | null; // toevoegen/weghalen: de rest blijft staan
  now: string; // "dinsdag 14:05"
  count: number;
  spares: number;
  newEvery: number;
  /** Schakelaar "Nieuwe nummers": false = helemaal geen nieuwe nummers, alleen wat hij kent. */
  newTracks: boolean;
  freshStart: number; // zoveel nummers bovenaan zonder "heard today"
  profile: 'standaard' | 'gym' | 'worship' | 'overig';
  profileNotes: string[];
  artistStart: string | null;
  /** Zelf gevraagd: "meer Alex Warren". Gaat voor het profiel; ongeveer elk tweede nummer. */
  moreArtists: string[];
  worshipAllowed: boolean;
  eurovision: boolean;
  eurovisionFavorite: string;
  rules: string[];
  taste: string[];
  blockedArtists: string[];
  worshipArtists: string[];
  /** Bewezen bij deze vibe maar niet in de pool (bv. eerder nieuw): "Titel – Artiest". */
  provenExtra: string[];
  learned: {
    notInThisVibe: string[];
    /** Vaak geskipt (patroon "minder"): weinig van en niet vooraan; nieuwe niet opnieuw voorstellen. */
    lessOften: string[];
    /** Door jou "nooit meer", of patroon "weg" (steeds geskipt). */
    disliked: string[];
    resting: string[];
    /** Artiesten waarvan je steeds alles skipt: niets van. */
    avoidArtists: string[];
    /** Artiesten die je de laatste tijd vaak skipt: hooguit 1–2 nummers. */
    lessArtists: string[];
    /** Was ~2 maanden weg: één ervan mag als test terugkomen (niet vooraan). */
    retest: string[];
    /** Stijlen die je bij deze vibe vaak skipt: iets minder van (alleen een hint). */
    lessStyles: string[];
  };
  avoid: string[]; // speelt nu / staat al in de wachtrij
  previous: { ref: string; title: string; artist: string; style: string; isNew: boolean }[];
  pool: string; // regels "t1|Titel|Artiest|nu|3x recent|here 4x"
  model: string;
};

export function trackLabel(t: { name: string; artists: string[] } | { title: string; artist: string }): string {
  return 'name' in t ? `${t.name} – ${t.artists.join(', ')}` : `${t.title} – ${t.artist}`;
}

/** Bewezen nummers (vaker helemaal gehoord dan geskipt) die niet in de pool staan, beste eerst. */
function provenExtra(stats: Map<string, VibeStat> | undefined, refs: ClaudeRef[], learned: Learned, signals: Signals, vibeText: string, max = 40): string[] {
  if (!stats) return [];
  const inPool = new Set(refs.map((r) => r.track.id));
  const skippedLately = (id: string) => {
    const m = learned.meta[id];
    return !!m && !!patternFor(signals, { id, name: m.name, artists: [m.artist.split(/,\s*/)[0] ?? m.artist] }, vibeText);
  };
  return [...stats.entries()]
    .filter(([id, st]) => st.full > st.skips && !inPool.has(id) && learned.meta[id] && learned.decisions[id] !== 'bevestigd' && !skippedLately(id))
    .sort((a, b) => b[1].full - a[1].full)
    .slice(0, max)
    .map(([id]) => `${learned.meta[id].name} – ${learned.meta[id].artist}`);
}

const DAYS = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];

export function nowLabel(d: Date): string {
  return `${DAYS[d.getDay()]} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function buildRequest(args: {
  id: string;
  vibe: VibeInfo;
  adjust?: string | null;
  adjustMode?: 'toevoegen' | 'weghalen' | 'breed' | null;
  previous?: Plan | null;
  refs: ClaudeRef[];
  rules: Rules;
  signals: Signals;
  learned: Learned;
  avoid: Track[];
  now: Date;
  model: string;
  /** Per nummer: helemaal gehoord / geskipt bij deze vibe (of hetzelfde profiel). */
  stats?: Map<string, VibeStat>;
  /** In de laatste 12 uur al gehoord: in de pool gemarkeerd, mag erin maar niet bovenaan. */
  heardRecently?: Set<string>;
  /** Zelf gevraagd: "meer Alex Warren". */
  moreArtists?: string[];
}): DjRequest {
  const { vibe, rules, signals, learned, refs } = args;
  const name = (id: string) => {
    const m = learned.meta[id];
    return m ? `${m.name} – ${m.artist}` : null;
  };
  const profile = vibe.profile ?? 'overig';
  const refById = new Map(refs.map((r) => [r.track.id, r.ref]));
  const notInThisVibe = Object.entries(signals.notNow)
    .filter(([, list]) => list.some((s) => sameVibe(s.vibe, vibe.text) && notNowActive(s, args.now.getTime())))
    .map(([id]) => name(id))
    .filter((x): x is string => !!x);
  const patternsHere = (signals.patterns ?? []).filter((p) => patternApplies(p, vibe.text));
  const songLabel = (p: { name: string; artist: string }) => `${p.name} – ${p.artist}`;
  const resting = Object.entries(signals.resting)
    .filter(([, until]) => until > args.now.getTime())
    .map(([id]) => name(id))
    .filter((x): x is string => !!x);
  const previous = (args.previous?.items ?? []).map((it: PlanItem) => ({
    ref: refById.get(it.track.id) ?? '',
    title: it.track.name,
    artist: it.track.artists.join(', '),
    style: it.style,
    isNew: it.isNew,
  }));
  return {
    id: args.id,
    createdAt: args.now.toISOString(),
    mode: args.adjust ? 'bijsturen' : 'nieuw',
    vibe: vibe.text,
    adjust: args.adjust ?? null,
    adjustMode: args.adjust ? args.adjustMode ?? 'breed' : null,
    now: nowLabel(args.now),
    count: rules.count,
    spares: 5,
    newEvery: newEveryFor(profile, rules.newEvery),
    newTracks: rules.newTracks !== false,
    freshStart: FRESH_START,
    profile,
    profileNotes: PROFILE_NOTES[profile],
    artistStart: vibe.artistStart,
    moreArtists: args.moreArtists ?? [],
    worshipAllowed: vibe.worship,
    eurovision: vibe.eurovision,
    eurovisionFavorite: `${rules.eurovisionFavorite.title} – ${rules.eurovisionFavorite.artist}`,
    rules: rules.customRules,
    taste: rules.taste,
    blockedArtists: rules.blockedArtists,
    worshipArtists: rules.worshipArtists,
    provenExtra: provenExtra(args.stats, refs, learned, signals, vibe.text),
    learned: {
      notInThisVibe,
      lessOften: patternsHere.filter((p) => p.kind === 'song' && p.level === 'minder' && p.phase === 'nu').map((p) => `${songLabel(p)} (${p.reason})`),
      disliked: [
        ...signals.disliked.map(name).filter((x): x is string => !!x),
        ...patternsHere.filter((p) => p.kind === 'song' && p.level === 'weg').map(songLabel),
      ],
      resting,
      avoidArtists: patternsHere.filter((p) => p.kind === 'artist' && p.level === 'weg').map((p) => p.name),
      lessArtists: patternsHere.filter((p) => p.kind === 'artist' && p.level === 'minder' && p.phase === 'nu').map((p) => p.name),
      retest: patternsHere.filter((p) => p.phase === 'test').map((p) => (p.kind === 'artist' ? `any track by ${p.name}` : songLabel(p))),
      lessStyles: (signals.styles ?? []).filter((h) => h.group === learnGroup(vibe.text)).map((h) => h.style),
    },
    avoid: args.avoid.map(trackLabel),
    previous,
    pool: refs
      .map((r) => {
        const t = r.track;
        const clean = (s: string) => s.replace(/[|\n]/g, ' ');
        const st = args.stats?.get(t.id);
        const here = st && st.full > st.skips ? `|here ${st.full}x` : '';
        const today = args.heardRecently?.has(t.id) ? '|heard today' : '';
        const pat = patternFor(signals, t, vibe.text);
        const skipped = pat ? (pat.phase === 'test' ? '|retest' : '|skipped lately') : '';
        return `${r.ref}|${clean(t.name)}|${clean(t.artists.join(', '))}|${t.tier}${t.plays ? `|${t.plays}x recent` : ''}${t.heard ? `|heard ${t.heard}x` : ''}${here}${today}${skipped}`;
      })
      .join('\n'),
    model: args.model,
  };
}

// ---------- antwoord van Claude ----------

export type ClaudeItem = { ref: string; title: string; artist: string; style: string; new: boolean; energy: number };
export type ClaudeAnswer = { title: string; note: string; items: ClaudeItem[]; spares: ClaudeItem[] };

export type DjResponse = {
  id: string;
  status: 'ok' | 'limiet' | 'token' | 'fout';
  message: string;
  resetAt: string | null; // tekst of ISO, zoals Claude Code het meldt
  answer: ClaudeAnswer | null;
  finishedAt: string;
  costUsd?: number | null;
  durationMs?: number | null;
};

/** Haalt losse opmaak-tags weg die soms in tekst belanden (bv. "<parameter name=...>"). */
export function cleanText(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.replace(/<\/?[a-z][^>]*>/gi, '').replace(/\s+/g, ' ').trim();
}

function asItem(x: unknown): ClaudeItem | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const title = cleanText(o.title);
  const artist = cleanText(o.artist);
  const ref = cleanText(o.ref);
  if (!ref && (!title || !artist)) return null;
  const energy = Number(o.energy);
  return {
    ref,
    title,
    artist,
    style: cleanText(o.style) || 'Overig',
    new: o.new === true,
    energy: Number.isFinite(energy) ? Math.min(5, Math.max(1, Math.round(energy))) : 3,
  };
}

/** Maakt een antwoord robuust: onbekende velden weg, lege items eruit. */
export function parseAnswer(raw: unknown): ClaudeAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const items = Array.isArray(o.items) ? o.items.map(asItem).filter((x): x is ClaudeItem => !!x) : [];
  if (!items.length) return null;
  const spares = Array.isArray(o.spares) ? o.spares.map(asItem).filter((x): x is ClaudeItem => !!x) : [];
  return {
    title: cleanText(o.title),
    note: cleanText(o.note),
    items,
    spares,
  };
}

/**
 * Kiest uit zoekresultaten het nummer dat Claude bedoelde: zelfde artiest én (bijna) dezelfde titel,
 * anders dezelfde artiest met een titel die erop lijkt. Geen artiest-match = niet gevonden.
 */
export function bestMatch(candidates: Track[], title: string, artist: string): Track | null {
  const t = normTitle(title);
  const a = norm(artist);
  const artistOk = (c: Track) => c.artists.some((x) => {
    const n = norm(x);
    return n === a || (n.length > 3 && a.includes(n)) || (a.length > 3 && n.includes(a));
  });
  const exact = candidates.find((c) => artistOk(c) && normTitle(c.name) === t);
  if (exact) return exact;
  const close = candidates.find((c) => {
    if (!artistOk(c)) return false;
    const ct = normTitle(c.name);
    return ct.startsWith(t) || t.startsWith(ct) || ct.includes(t);
  });
  return close ?? null;
}
