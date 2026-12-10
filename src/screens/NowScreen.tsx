import React, { useCallback, useEffect, useState } from 'react';
import { ScrollView as HScroll } from 'react-native';
import { ActivityIndicator, AppState as RNAppState, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApp } from '../store';
import { useJob } from '../job';
import { useLive } from '../live';
import { useNav } from '../nav';
import { C } from '../theme';
import { Icon } from '../icons';
import { Badge, Banner, Bar, Button, Chip, Cover, Field, H1, IconButton, Row, T, TrackRow } from '../ui';
import { snapshot, type Snapshot } from '../services/player';
import { uniqueQueue } from '../logic/queue';
import { newTracksOn } from '../logic/rules';
import { NewTracksSwitch } from './NewTracksSwitch';

function mmss(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Wat er nu speelt en wat er komt. */
export function NowScreen() {
  const { state } = useApp();
  const { job, error } = useJob();
  const { resync } = useLive();
  const nav = useNav();
  const insets = useSafeAreaInsets();
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [syncNote, setSyncNote] = useState<{ level: 'ok' | 'info'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setSnap(await snapshot());
      setErr(null);
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    }
  }, []);

  /** Reload-knop: eerst de wachtrij controleren (Live DJ zet zo nodig terug wat mist), dan het scherm verversen. */
  const reload = useCallback(async () => {
    try {
      setSyncNote(await resync());
    } catch (e: any) {
      setSyncNote(null);
      setErr(e?.message ?? String(e));
    }
    await load();
  }, [resync, load]);

  // De melding na een reload verdwijnt vanzelf.
  useEffect(() => {
    if (!syncNote) return;
    const t = setTimeout(() => setSyncNote(null), 8000);
    return () => clearTimeout(t);
  }, [syncNote]);

  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (RNAppState.currentState === 'active') load();
    }, 5000);
    const t2 = setInterval(() => setTick((x) => x + 1), 1000);
    return () => {
      clearInterval(t);
      clearInterval(t2);
    };
  }, [load]);

  // Welke nummers kwamen uit een voorstel (en uit welke vibe)? Ook de reserves: Live DJ kiest daar ook uit.
  // Nieuwste voorstel wint (staat als laatste in de lus).
  const shownQueue = snap ? uniqueQueue(snap.current, snap.queue) : [];
  const fromPlan = new Map<string, { vibe: string; isNew: boolean }>();
  for (const p of [...state.plans].reverse())
    for (const it of [...p.items, ...(p.spares ?? [])]) fromPlan.set(it.track.id, { vibe: p.vibe, isNew: it.isNew });

  const pb = snap?.playback;
  const item = pb?.item ?? snap?.current ?? null;
  // Het nummer dat nu speelt: van de DJ (uit welke vibe) en nieuw voor jou?
  const itemSrc = item ? fromPlan.get(item.id) : undefined;
  const progress = pb ? pb.progressMs + (pb.isPlaying ? Date.now() - pb.at : 0) : 0;
  void tick;

  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <ScrollView contentContainerStyle={{ paddingTop: insets.top + 6, paddingHorizontal: 16, paddingBottom: insets.bottom + 30, gap: 18 }}>
        <Row style={{ justifyContent: 'space-between', marginLeft: -8 }}>
          <IconButton icon="back" label="Terug" onPress={nav.back} color={C.ink} />
          <T size={13} weight="bold" color={C.muted} style={{ letterSpacing: 1 }}>
            NU
          </T>
          <IconButton icon="refresh" label="Vernieuwen" onPress={reload} color={C.ink} />
        </Row>

        {job?.kind === 'queue' ? (
          <Row style={{ gap: 10, backgroundColor: C.card, borderRadius: 8, padding: 12 }}>
            <ActivityIndicator color={C.accent} />
            <T style={{ flex: 1 }}>{job.status}</T>
          </Row>
        ) : null}
        {error ? <Banner level="storing" text={`${error.title}. ${error.message}`} /> : null}
        {err ? <Banner level="let op" text={err} /> : null}
        {syncNote ? <Banner level={syncNote.level} text={syncNote.text} /> : null}

        {!snap && !err ? <ActivityIndicator color={C.accent} style={{ marginTop: 40 }} /> : null}

        {snap && !item ? (
          <View style={{ alignItems: 'center', gap: 10, marginTop: 30 }}>
            <Icon name="music" size={48} color={C.dim} />
            <T color={C.muted}>Er speelt nu niets.</T>
          </View>
        ) : null}

        {item ? (
          <View style={{ gap: 14 }}>
            <View style={{ alignItems: 'center' }}>
              <Cover uri={item.image} size={260} radius={6} />
            </View>
            <View style={{ gap: 4 }}>
              <H1 style={{ fontSize: 24 }}>{item.name}</H1>
              <Row style={{ gap: 8 }}>
                {itemSrc?.isNew ? <Badge label="NIEUW" /> : null}
                <T color={C.muted} style={{ flex: 1 }}>
                  {itemSrc ? `${item.artists.join(', ')} · ${itemSrc.vibe}` : item.artists.join(', ')}
                </T>
              </Row>
            </View>
            <View style={{ gap: 6 }}>
              <Bar pct={(100 * progress) / (item.durationMs || 1)} />
              <Row style={{ justifyContent: 'space-between' }}>
                <T size={12} color={C.muted}>
                  {mmss(progress)}
                </T>
                <T size={12} color={C.muted}>
                  {mmss(item.durationMs)}
                </T>
              </Row>
            </View>
            {pb?.device ? (
              <Row style={{ gap: 8 }}>
                <Icon name="device" size={16} color={C.accent} />
                <T size={13} weight="semibold" color={C.accent}>
                  {pb.isPlaying ? 'Speelt op' : 'Gepauzeerd op'} {pb.device.name}
                </T>
              </Row>
            ) : null}
          </View>
        ) : null}

        <LivePanel />

        {snap && shownQueue.length ? (
          <View style={{ gap: 8 }}>
            <T size={18} weight="bold">
              In je Spotify-wachtrij
            </T>
            {shownQueue.slice(0, 30).map((t, i) => {
              const src = fromPlan.get(t.id);
              return (
                <TrackRow
                  key={`${t.id}-${i}`}
                  title={t.name}
                  artist={src ? `${t.artists.join(', ')} · ${src.vibe}` : t.artists.join(', ')}
                  image={t.image}
                  isNew={src?.isNew}
                />
              );
            })}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

const STEER = ['Rustiger', 'Harder', 'Meer bekend', 'Meer nieuw', 'Andere stijl'];

/** Live DJ: wat hij klaarzette, waar hij uit kiest en waarmee je bijstuurt. */
function LivePanel() {
  const { state } = useApp();
  const { live, replanning, error, steer, stop, lookup } = useLive();
  const [text, setText] = useState('');
  if (!live) return null;
  // "Meer nieuw" heeft geen zin als nieuwe nummers uit staan.
  const chips = newTracksOn(state.rules) ? STEER : STEER.filter((x) => x !== 'Meer nieuw');
  const queued = live.queuedId ? lookup(live.queuedId) : null;
  const send = (t: string) => {
    if (!t.trim()) return;
    steer(t);
    setText('');
  };
  return (
    <View style={{ gap: 12, backgroundColor: C.card, borderRadius: 10, padding: 14 }}>
      <Row style={{ justifyContent: 'space-between', gap: 10 }}>
        {/* Lange vibe-tekst moet afbreken (flex: 1 + minWidth: 0), anders duwt hij de Stop-knop uit beeld. */}
        <Row style={{ gap: 8, flex: 1, minWidth: 0 }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: C.accent }} />
          <T size={12} weight="bold" color={C.accent} style={{ letterSpacing: 1, flex: 1, flexShrink: 1 }}>
            LIVE DJ · {live.vibe.toUpperCase()}
          </T>
        </Row>
        <View style={{ flexShrink: 0 }}>
          <Button label="Stop" small variant="outline" onPress={stop} />
        </View>
      </Row>
      {live.note ? (
        <T size={13} color={C.muted}>
          {live.note}
        </T>
      ) : null}
      {replanning ? (
        <Row style={{ gap: 8 }}>
          <ActivityIndicator color={C.accent} size="small" />
          <T size={13} color={C.muted}>
            Claude stuurt de rest bij…
          </T>
        </Row>
      ) : null}
      {error ? (
        <T size={13} color={C.warn}>
          {error}
        </T>
      ) : null}

      <View style={{ gap: 6 }}>
        <T size={13} weight="bold" color={C.muted}>
          VOLGENDE (STAAT KLAAR)
        </T>
        {queued ? (
          <TrackRow title={queued.track.name} artist={`${queued.track.artists.join(', ')} · ${queued.style}`} image={queued.track.image} isNew={queued.isNew} />
        ) : (
          <T size={13} color={C.dim}>
            Wordt gekozen zodra je eigen nummer begint.
          </T>
        )}
      </View>

      <NewTracksSwitch boxed={false} />

      <View style={{ gap: 8 }}>
        <HScroll horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {chips.map((x) => (
            <Chip key={x} label={x} onPress={() => send(x.toLowerCase())} />
          ))}
        </HScroll>
        <Row style={{ gap: 8 }}>
          <Field value={text} onChangeText={setText} placeholder='Bijsturen, bv. "meer NF"' onSubmit={() => send(text)} style={{ flex: 1 }} />
          <IconButton icon="send" label="Bijsturen" onPress={() => send(text)} bg={C.cardHi} color={C.ink} size={46} />
        </Row>
        <T size={12} color={C.dim}>
          Het huidige nummer en het nummer dat klaarstaat blijven; daarna gaat de DJ verder met je bijsturing.
        </T>
      </View>

      <View style={{ gap: 6 }}>
        <T size={13} weight="bold" color={C.muted}>
          DAARNA KIEST DE DJ UIT ({live.upcoming.length})
        </T>
        {live.upcoming.slice(0, 6).map((it) => (
          <TrackRow key={it.track.id} title={it.track.name} artist={`${it.track.artists.join(', ')} · ${it.style}`} image={it.track.image} isNew={it.isNew} dimmed />
        ))}
      </View>

      {live.played.length ? (
        <View style={{ gap: 4 }}>
          <T size={13} weight="bold" color={C.muted}>
            DEZE SESSIE
          </T>
          {[...live.played].reverse().slice(0, 8).map((p, i) => (
            <T key={`${p.track.id}-${i}`} size={13} color={p.outcome === 'skip' ? C.dim : C.ink} numberOfLines={1}>
              {p.outcome === 'skip' ? `⏭ ${p.track.name} (na ${Math.round(p.listenedMs / 1000)} s)` : `✓ ${p.track.name}`} – {p.track.artists[0]}
            </T>
          ))}
        </View>
      ) : null}
    </View>
  );
}
