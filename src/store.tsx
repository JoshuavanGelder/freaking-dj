// Alle app-gegevens op één plek, bewaard in AsyncStorage. Geheimen (tokens) staan apart in SecureStore.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEFAULT_RULES } from './logic/rules';
import { EMPTY_LEARNED, ingest, prunePlays, tagPlays, type OpenSeg, type RawEvent } from './logic/learning';
import { sameVerdicts } from './logic/patterns';
import { archivePlays, type DjResponse } from './logic/pool';
import type { Learned, Plan, Rules, Signals, Track } from './logic/types';
import type { LiveState } from './logic/live';
import { signalsFor, type History } from './services/dj';

export type Model = 'sonnet' | 'opus' | 'haiku';

export type Settings = {
  owner: string;
  repo: string;
  spotifyClientId: string;
  model: Model;
  watcher: boolean;
  warmDj: boolean; // warme DJ starten als je de app opent
};

export type AppState = {
  version: 1;
  rules: Rules;
  learned: Learned;
  watchOpen: OpenSeg | null;
  plans: Plan[]; // nieuwste eerst
  history: History | null;
  settings: Settings;
  lastResponse: DjResponse | null;
  vibes: string[]; // laatst gebruikte vibes
  favorite: Track | null; // Eurovisie-favoriet, opgezocht op Spotify
  live: LiveState | null; // Live DJ: één nummer vooruit
};

export const DEFAULT_SETTINGS: Settings = {
  owner: 'JoshuavanGelder',
  repo: 'freaking-dj',
  spotifyClientId: '',
  model: 'sonnet',
  watcher: true,
  warmDj: true,
};

const EMPTY: AppState = {
  version: 1,
  rules: DEFAULT_RULES,
  learned: EMPTY_LEARNED,
  watchOpen: null,
  plans: [],
  history: null,
  settings: DEFAULT_SETTINGS,
  lastResponse: null,
  vibes: [],
  favorite: null,
  live: null,
};

const KEY = 'fdj-state-v1';
/** Langetermijngeheugen (wat je helemaal afluisterde, een jaar) apart, zodat de hoofdwaarde niet te groot wordt. */
const ARCHIVE_KEY = 'fdj-heard-v1';

type Ctx = {
  state: AppState;
  loaded: boolean;
  signals: Signals;
  update: (fn: (s: AppState) => AppState) => void;
  /** Verwerkt opgevangen Spotify-gebeurtenissen (van de meeluister-dienst). */
  addEvents: (events: RawEvent[]) => void;
  savePlan: (plan: Plan) => void;
  decide: (trackId: string, decision: 'bevestigd' | 'afgewezen' | null) => void;
};

const AppCtx = createContext<Ctx | null>(null);

export function useApp(): Ctx {
  const c = useContext(AppCtx);
  if (!c) throw new Error('useApp buiten AppProvider');
  return c;
}

function merge(saved: Partial<AppState> | null): AppState {
  if (!saved) return EMPTY;
  return {
    ...EMPTY,
    ...saved,
    rules: { ...DEFAULT_RULES, ...(saved.rules ?? {}) },
    learned: { ...EMPTY_LEARNED, ...(saved.learned ?? {}) },
    settings: {
      ...DEFAULT_SETTINGS,
      ...(saved.settings ?? {}),
      // Haiku bleek in de praktijk juist trager: terug naar Sonnet.
      model: saved.settings?.model === 'opus' ? 'opus' : 'sonnet',
    },
  };
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Lezen mislukt (bv. te groot of kapot)? Dan niets terugschrijven, anders zou een lege app je opgeslagen gegevens overschrijven.
  const loadFailed = useRef(false);
  const savedArchive = useRef<Learned['archive']>(undefined);

  useEffect(() => {
    Promise.all([AsyncStorage.getItem(KEY), AsyncStorage.getItem(ARCHIVE_KEY).catch(() => null)])
      .then(([raw, rawArchive]) => {
        const st = merge(raw ? JSON.parse(raw) : null);
        let archive: Learned['archive'];
        try {
          archive = rawArchive ? JSON.parse(rawArchive) : st.learned.archive;
        } catch {
          archive = st.learned.archive;
        }
        savedArchive.current = rawArchive ? archive : undefined;
        setState({ ...st, learned: { ...st.learned, archive } });
      })
      .catch(() => {
        loadFailed.current = true;
        setState(EMPTY);
      })
      .finally(() => setLoaded(true));
  }, []);

  useEffect(() => {
    if (!loaded || loadFailed.current) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      // Het langetermijngeheugen staat apart (een Android-opslagwaarde mag niet te groot worden) en wordt alleen bij een wijziging geschreven.
      const { archive, ...learned } = state.learned;
      AsyncStorage.setItem(KEY, JSON.stringify({ ...state, learned })).catch(() => undefined);
      if (archive && archive !== savedArchive.current) {
        savedArchive.current = archive;
        AsyncStorage.setItem(ARCHIVE_KEY, JSON.stringify(archive)).catch(() => undefined);
      }
    }, 300);
  }, [state, loaded]);

  const update = useCallback((fn: (s: AppState) => AppState) => setState((s) => fn(s)), []);

  const addEvents = useCallback((events: RawEvent[]) => {
    if (!events.length) return;
    setState((s) => {
      const r = ingest(s.watchOpen, events);
      const styleMap = (list: { track: { id: string }; style: string }[]) => Object.fromEntries(list.map((i) => [i.track.id, i.style]));
      const plans = s.plans.map((p) => ({
        vibe: p.vibe,
        createdAt: p.createdAt,
        ids: [...p.items, ...(p.spares ?? [])].map((i) => i.track.id),
        newIds: [...p.items, ...(p.spares ?? [])].filter((i) => i.isNew).map((i) => i.track.id),
        styles: styleMap([...p.items, ...(p.spares ?? [])]),
      }));
      const L = s.live;
      const live = L
        ? {
            vibe: L.vibe,
            startedAt: L.startedAt,
            ids: [...(L.served ?? []).map((t) => t.id), ...L.played.map((p) => p.track.id), ...L.upcoming.map((i) => i.track.id)],
            newIds: [...L.played.filter((p) => p.isNew).map((p) => p.track.id), ...L.upcoming.filter((i) => i.isNew).map((i) => i.track.id)],
            styles: styleMap([...L.played, ...L.upcoming]),
          }
        : null;
      const tagged = tagPlays(r.plays, plans, live);
      const meta = { ...s.learned.meta };
      for (const p of tagged) meta[p.id] = { name: p.name, artist: p.artist };
      // Langetermijngeheugen: de eerste keer gevuld met de plays van de laatste 60 dagen, daarna steeds de nieuwe erbij.
      const now = Date.now();
      const archive = tagged.length || !s.learned.archive ? archivePlays(s.learned.archive ?? archivePlays({}, s.learned.plays, now), tagged, now) : s.learned.archive;
      let learned = { ...s.learned, meta, archive, plays: prunePlays([...s.learned.plays, ...tagged], now) };
      // Nieuwe oordelen ("weg", "pauze", mislukte test) vastleggen met datum, zodat ze niet verdwijnen als plays worden opgeschoond.
      if (tagged.length) {
        const sig = signalsFor(learned, s.history, Date.now(), s.rules.blockedArtists);
        if (!sameVerdicts(sig.verdicts, learned.verdicts)) learned = { ...learned, verdicts: sig.verdicts };
      }
      return { ...s, watchOpen: r.open, learned };
    });
  }, []);

  const savePlan = useCallback((plan: Plan) => {
    setState((s) => {
      const meta = { ...s.learned.meta };
      for (const it of plan.items) meta[it.track.id] = { name: it.track.name, artist: it.track.artists.join(', ') };
      return {
        ...s,
        plans: [plan, ...s.plans.filter((p) => p.id !== plan.id)].slice(0, 15),
        learned: { ...s.learned, meta },
      };
    });
  }, []);

  const decide = useCallback((trackId: string, decision: 'bevestigd' | 'afgewezen' | null) => {
    setState((s) => {
      const decisions = { ...s.learned.decisions };
      if (decision) decisions[trackId] = decision;
      else delete decisions[trackId];
      return { ...s, learned: { ...s.learned, decisions, asked: { ...s.learned.asked, [trackId]: Date.now() } } };
    });
  }, []);

  const signals = useMemo(
    () => signalsFor(state.learned, state.history, Date.now(), state.rules.blockedArtists),
    [state.learned, state.history, state.rules.blockedArtists],
  );

  const value = useMemo(
    () => ({ state, loaded, signals, update, addEvents, savePlan, decide }),
    [state, loaded, signals, update, addEvents, savePlan, decide],
  );
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}
