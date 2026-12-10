// Live DJ: de app zet steeds maar één nummer vooruit in Spotify en kiest het volgende pas als het
// vorige begint. Zo kan hij meteen reageren op skips. Pure logica, zodat we het kunnen testen.
import type { PlanItem, Track } from './types.ts';
import { norm, shareArtist, songKey } from './text.ts';

export type LivePlayed = { track: Track; style: string; isNew: boolean; outcome: 'full' | 'skip'; listenedMs: number; at: number };

export type LiveState = {
  planId: string;
  vibe: string;
  status: 'actief' | 'gepauzeerd';
  note: string; // korte uitleg voor het scherm ("Na 2 skips: minder EDM")
  upcoming: PlanItem[]; // waar de DJ uit kiest
  played: LivePlayed[]; // wat er in deze sessie van ons speelde
  queuedId: string | null; // ons nummer dat nu in de Spotify-wachtrij staat
  queuedAt: number;
  current: { id: string; progressMs: number; durationMs: number; ours: boolean; at: number } | null;
  lastReplanAt: number; // aantal gespeelde nummers bij de laatste bijsturing door Claude
  startedAt: number;
  /** Alles wat we in deze sessie ooit klaargezet hebben, ook als het zo snel geskipt werd dat de app het nooit zag spelen. */
  served?: Track[];
  /** Zelf gevraagd in deze sessie: "meer Alex Warren". Geldt ook bij automatisch bijsturen, tot je iets anders vraagt. */
  moreArtists?: string[];
};

const SERVED_MAX = 300;

/** Legt vast dat dit nummer in deze sessie is klaargezet/gespeeld (dan komt het nooit meer terug). */
export function withServed(s: LiveState, track: Track | null | undefined): LiveState {
  if (!track) return s;
  const list = s.served ?? [];
  if (list.some((t) => t.id === track.id)) return s;
  return { ...s, served: [...list, track].slice(-SERVED_MAX) };
}

/** Speelt er iets anders dan wat de app het laatst zag? Dan loopt de app achter (bv. na een snelle skip) en moet hij niets "herstellen". */
export function appLagging(s: LiveState, playingId: string | null): boolean {
  return !!playingId && !!s.current && s.current.id !== playingId;
}

export type Observation = { id: string | null; progressMs: number; durationMs: number; isPlaying: boolean; at: number };

export type LiveAction = { type: 'queueNext' } | { type: 'replan'; reason: 'aanvullen' | 'skips' } | { type: 'chainBroken' };

export const QUICK_SKIP_MS = 30_000;
export const REFILL_BELOW = 5;
/** Langer niet gekeken (app sliep)? Dan weten we niet hoe lang het vorige nummer echt speelde. */
export const SLEEP_GAP_MS = 25_000;
/** Speelt er iets anders terwijl ons nummer klaar zou moeten staan: na zoveel ms controleren. */
export const CHAIN_CHECK_MS = 8_000;

export function startLive(planId: string, vibe: string, items: PlanItem[], firstQueuedId: string | null, now: number): LiveState {
  return {
    planId,
    vibe,
    status: 'actief',
    note: '',
    upcoming: items.filter((it) => it.track.id !== firstQueuedId),
    played: [],
    queuedId: firstQueuedId,
    queuedAt: now,
    current: null,
    lastReplanAt: 0,
    startedAt: now,
    served: items.filter((it) => it.track.id === firstQueuedId).map((it) => it.track),
  };
}

function isFullListen(progressMs: number, durationMs: number): boolean {
  return durationMs > 0 && (progressMs >= durationMs * 0.9 || durationMs - progressMs <= 15_000);
}

/**
 * Verwerkt wat er nu speelt. Geeft de nieuwe toestand en wat de app moet doen:
 * het volgende nummer in de wachtrij zetten, Claude laten bijsturen, of melden dat de keten brak.
 */
export function observe(
  s: LiveState,
  obs: Observation,
  lookup: (id: string) => { track: Track; style: string; isNew: boolean } | null,
): { state: LiveState; actions: LiveAction[] } {
  if (s.status !== 'actief') return { state: s, actions: [] };
  const actions: LiveAction[] = [];
  let state = { ...s };
  const cur = state.current;

  if (obs.id && (!cur || cur.id !== obs.id)) {
    // Ander nummer begonnen: het vorige afsluiten.
    const slept = cur ? obs.at - cur.at > SLEEP_GAP_MS : false;
    if (cur && cur.ours && !slept) {
      const info = lookup(cur.id);
      if (info) {
        const full = isFullListen(cur.progressMs, cur.durationMs);
        state.played = [...state.played, { ...info, outcome: full ? 'full' : 'skip', listenedMs: cur.progressMs, at: obs.at }];
      }
    }
    const ours = obs.id === state.queuedId || !!lookup(obs.id);
    state = withServed(state, lookup(obs.id)?.track);
    if (obs.id === state.queuedId) {
      state.queuedId = null;
    }
    state.current = { id: obs.id, progressMs: obs.progressMs, durationMs: obs.durationMs, ours, at: obs.at };
    if (!state.queuedId) {
      actions.push({ type: 'queueNext' });
    } else if (!ours && obs.at - state.queuedAt > CHAIN_CHECK_MS) {
      // Er speelt iets anders terwijl ons nummer nog in de wachtrij zou moeten staan: even controleren.
      actions.push({ type: 'chainBroken' });
    }
  } else if (cur && obs.id === cur.id) {
    state.current = { ...cur, progressMs: Math.max(cur.progressMs, obs.progressMs), durationMs: obs.durationMs || cur.durationMs, at: obs.at };
    // Niets klaar staan is altijd fout zolang Live DJ loopt (ook na een geskipt nummer of autoplay).
    // Wat "klaarstaat" kan niet tegelijk spelen: dan is de toestand verouderd (bv. snel geskipt), dus herstellen.
    if (state.queuedId === obs.id) state.queuedId = null;
    if (!state.queuedId) actions.push({ type: 'queueNext' });
  }

  // Claude laten bijsturen: bijna op, of twee snelle skips op rij.
  const sinceReplan = state.played.length - state.lastReplanAt;
  const last2 = state.played.slice(-2);
  const twoQuickSkips = last2.length === 2 && last2.every((p) => p.outcome === 'skip' && p.listenedMs < QUICK_SKIP_MS);
  if (state.upcoming.length < REFILL_BELOW) actions.push({ type: 'replan', reason: 'aanvullen' });
  else if (twoQuickSkips && sinceReplan >= 2) actions.push({ type: 'replan', reason: 'skips' });

  return { state, actions };
}

export type UsedSet = { ids: Set<string>; keys: Set<string> };

/**
 * Alles wat in deze sessie al gespeeld is, nu speelt of klaarstaat: op id én op titel+artiest
 * (dan vangen we ook een andere versie van hetzelfde nummer af). `extra` = nummers die we van
 * buiten kennen, bv. wat er nu echt in de Spotify-wachtrij staat.
 */
export function usedSet(s: LiveState, extra: Track[] = []): UsedSet {
  const ids = new Set<string>();
  const keys = new Set<string>();
  const add = (t: Track) => {
    ids.add(t.id);
    keys.add(songKey(t.name, t.artists));
  };
  s.played.forEach((p) => add(p.track));
  (s.served ?? []).forEach(add);
  extra.forEach(add);
  if (s.queuedId) ids.add(s.queuedId);
  if (s.current) ids.add(s.current.id);
  return { ids, keys };
}

export function isUsed(u: UsedSet, t: Track): boolean {
  return u.ids.has(t.id) || u.keys.has(songKey(t.name, t.artists));
}

/** Trailing skips (de laatste gespeelde nummers die geskipt werden), nieuwste eerst. */
function recentSkips(played: LivePlayed[]): LivePlayed[] {
  const out: LivePlayed[] = [];
  for (let i = played.length - 1; i >= 0 && out.length < 3; i--) {
    if (played[i].outcome !== 'skip') break;
    out.push(played[i]);
  }
  return out;
}

/**
 * Kiest het volgende nummer uit `upcoming`. Standaard gewoon de volgorde van het voorstel, maar na skips:
 * niet dezelfde artiest, minder nieuwe nummers na een geskipt nieuw nummer, en na meerdere skips in
 * dezelfde stijl even een andere stijl. Een nummer waar je naartoe skipte telt niet als wens: je wist niet wat er kwam.
 */
export function pickNext(
  s: LiveState,
  currentTrack: { artists: string[]; name?: string; style?: string } | null,
  allowed: (t: Track) => boolean,
): { index: number; why: string } | null {
  const used = usedSet(s);
  if (currentTrack?.name) used.keys.add(songKey(currentTrack.name, currentTrack.artists));
  const skips = recentSkips(s.played);
  const skipStyles = new Map<string, number>();
  for (const k of skips) skipStyles.set(norm(k.style), (skipStyles.get(norm(k.style)) ?? 0) + 1);

  let best: { index: number; score: number; why: string } | null = null;
  let first: { index: number; why: string } | null = null; // wat zonder bijsturen de volgende was
  s.upcoming.forEach((it, i) => {
    if (!allowed(it.track)) return;
    if (isUsed(used, it.track)) return; // al gespeeld, speelt nu of staat klaar (ook een andere versie)
    let score = -i;
    let why = '';
    if (currentTrack && shareArtist(currentTrack.artists, it.track.artists)) score -= 100;
    for (const k of skips) {
      if (shareArtist(k.track.artists, it.track.artists)) {
        score -= 30;
        why = 'andere artiest na je skip';
      }
      if (k.isNew && it.isNew) {
        score -= 15;
        why = why || 'eerst weer een bekend nummer';
      }
    }
    const sameStyleSkips = skipStyles.get(norm(it.style)) ?? 0;
    if (sameStyleSkips >= 2) {
      score -= 25;
      why = why || `even geen ${it.style}`;
    } else if (sameStyleSkips === 1) {
      score -= 4;
    }
    if (!first) first = { index: i, why };
    if (!best || score > best.score) best = { index: i, score, why };
  });
  if (!best) return null;
  const b = best as { index: number; score: number; why: string };
  const f = first as { index: number; why: string } | null;
  // Uitleg: waarom niet het nummer dat eigenlijk aan de beurt was (of waarom juist deze).
  const why = f && b.index !== f.index ? f.why || b.why || 'aangepast aan je skips' : '';
  return { index: b.index, why };
}

/** Schakelaar "Nieuwe nummers" uit: de DJ kiest alleen nog uit nummers die je kent. Wat al klaarstaat in Spotify blijft. */
export function withoutNewLive(s: LiveState): LiveState {
  const upcoming = s.upcoming.filter((it) => !it.isNew);
  return upcoming.length === s.upcoming.length ? s : { ...s, upcoming };
}

/** Haalt het gekozen nummer uit de lijst en zet het als "in de wachtrij". */
export function takeNext(s: LiveState, index: number, now: number, why = ''): { state: LiveState; item: PlanItem } {
  const item = s.upcoming[index];
  const upcoming = s.upcoming.filter((_, i) => i !== index);
  return { state: withServed({ ...s, upcoming, queuedId: item.track.id, queuedAt: now, note: why ? `Aangepast: ${why}` : s.note }, item.track), item };
}

/** Samenvatting voor Claude: wat er in deze sessie gehoord en geskipt is. */
export function feedbackForClaude(s: LiveState): string {
  const full = s.played.filter((p) => p.outcome === 'full').slice(-10);
  const skipped = s.played.filter((p) => p.outcome === 'skip').slice(-10);
  const label = (p: LivePlayed) => `${p.track.name} – ${p.track.artists[0] ?? ''} (${p.style}${p.isNew ? ', nieuw' : ''})`;
  const parts: string[] = ['Live-sessie tot nu toe.'];
  if (full.length) parts.push(`Helemaal geluisterd: ${full.map(label).join('; ')}.`);
  if (skipped.length) parts.push(`Geskipt: ${skipped.map((p) => `${label(p)} na ${Math.round(p.listenedMs / 1000)} s`).join('; ')}.`);
  parts.push('Stem de rest hierop af: meer zoals wat helemaal geluisterd is, minder zoals wat geskipt is. Herhaal geen nummers die al gespeeld zijn.');
  return parts.join(' ');
}

/**
 * Nieuwe lijst van Claude inpassen: alles wat al gespeeld is, nu speelt, klaarstaat of in de
 * Spotify-wachtrij zit (`extra`) eruit, ook als het een andere versie van hetzelfde nummer is.
 */
export function applyReplan(s: LiveState, items: PlanItem[], planId: string, played: number, note: string, extra: Track[] = []): LiveState {
  const used = usedSet(s, extra);
  return { ...s, planId, upcoming: items.filter((it) => !isUsed(used, it.track)), lastReplanAt: played, note };
}

/** Spotify toont een net klaargezet nummer soms pas na even in de wachtrij (vooral na een skip). */
export const QUEUE_LAG_MS = 10_000;

/**
 * Staat het nummer dat wij klaarzetten nog in de Spotify-wachtrij? Zo niet (bv. omdat je de wachtrij
 * leegmaakte terwijl Live DJ liep), dan geeft dit het id terug dat opnieuw toegevoegd moet worden.
 * Speelt het nummer al, dan is er niets kwijt. Met `now`: is het nummer net pas klaargezet, dan loopt
 * Spotify's wachtrij misschien nog achter en doen we niets (anders komt het dubbel in de wachtrij).
 */
export function missingQueued(s: LiveState, queueIds: string[], currentId: string | null, now?: number): string | null {
  if (s.status !== 'actief' || !s.queuedId) return null;
  if (currentId === s.queuedId || queueIds.includes(s.queuedId)) return null;
  if (now !== undefined && now - s.queuedAt < QUEUE_LAG_MS) return null;
  return s.queuedId;
}

/** Wat de meeluister-dienst deed terwijl de app sliep, verwerken. */
export function reconcileNative(
  s: LiveState,
  native: {
    active: boolean;
    queuedId: string;
    history: { id: string; outcome: 'full' | 'skip'; listenedMs: number; at: number }[];
    /** Alles wat de dienst in deze sessie klaarzette of zag spelen, ook zonder geschiedenis (geen Apparaatuitzending). */
    served?: string[];
  },
  lookup: (id: string) => { track: Track; style: string; isNew: boolean } | null,
  now: number,
): LiveState {
  let state = s;
  // Alles wat de dienst klaarzette of zag spelen onthouden, ook wat de app zelf nooit zag (te snel geskipt).
  const nativeServed = new Set<string>([...(native.served ?? []), ...native.history.map((h) => h.id)]);
  if (native.queuedId) nativeServed.add(native.queuedId);
  for (const id of nativeServed) state = withServed(state, lookup(id)?.track);
  // Wat de dienst al gebruikte hoort niet meer in de lijst van de app (ook niet als een andere versie).
  const dropUsed = (st: LiveState): LiveState => {
    const used = usedSet(st);
    const upcoming = st.upcoming.filter((it) => !isUsed(used, it.track));
    return upcoming.length === st.upcoming.length ? st : { ...st, upcoming };
  };
  state = dropUsed(state);
  // Gespeelde nummers die de app zelf niet zag (dubbelen binnen 90 s overslaan).
  const extra: LivePlayed[] = [];
  for (const h of native.history) {
    if (state.played.some((p) => p.track.id === h.id && Math.abs(p.at - h.at) < 90_000)) continue;
    if (h.at < state.startedAt) continue;
    const info = lookup(h.id);
    if (info) extra.push({ ...info, outcome: h.outcome, listenedMs: h.listenedMs, at: h.at });
  }
  if (extra.length) state = { ...state, played: [...state.played, ...extra].sort((a, b) => a.at - b.at) };
  // De dienst zette een ander nummer klaar: overnemen. Speelt dat nummer al, dan is het van de dienst
  // verouderd (die kiest bij de eerstvolgende controle het echte volgende) en nemen we het niet over.
  const playingNow = state.current?.id ?? null;
  if (native.active && native.queuedId && native.queuedId === playingNow) {
    if (state.queuedId === native.queuedId) state = { ...state, queuedId: null };
  } else if (native.active && native.queuedId && native.queuedId !== state.queuedId) {
    const consumed = new Set([native.queuedId, ...native.history.map((h) => h.id)]);
    state = { ...state, queuedId: native.queuedId, queuedAt: now, upcoming: state.upcoming.filter((it) => !consumed.has(it.track.id)) };
  } else if (native.active && !native.queuedId && state.queuedId) {
    // De dienst kon niets klaarzetten (lijst op of Spotify-fout): de app neemt het over.
    state = { ...state, queuedId: null };
  }
  return dropUsed(state);
}
