import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPool, buildRequest, parseAnswer, poolForClaude } from './pool.ts';
import { idsToAdd, leadingOld, pickDevice, hasOldQueue, type Device } from './queue.ts';
import { responseHealth, summarizeStatus } from './status.ts';
import { DEFAULT_RULES, parseVibe } from './rules.ts';
import { EMPTY_LEARNED } from './learning.ts';
import type { Pattern, Signals, Track } from './types.ts';

const t = (id: string, name: string, artist: string): Track => ({ id, name, artists: [artist], durationMs: 180_000 });
const NOW = Date.parse('2026-09-29T12:00:00Z');

test('buildPool: favorieten eerst, dubbelen eruit, plays geteld', () => {
  const ord = t('ord', 'Ordinary', 'Alex Warren');
  const pool = buildPool({
    topShort: [ord, t('nf', 'Hope', 'NF')],
    topMedium: [t('old', 'Old', 'X')],
    topLong: [t('ac', 'Thunderstruck', 'AC/DC'), t('ord2', 'Ordinary - Remastered', 'Alex Warren')],
    recent: [{ track: ord, playedAt: NOW }, { track: ord, playedAt: NOW - 1 }, { track: t('r', 'Recent', 'Y'), playedAt: NOW }],
    saved: [t('sv', 'Saved', 'Z')],
  });
  assert.deepEqual(pool.map((p) => p.id), ['ord', 'nf', 'r', 'old', 'ac', 'sv']);
  assert.equal(pool[0].plays, 2);
  assert.equal(pool.find((p) => p.id === 'ac')?.tier, 'ouder');
});

test('poolForClaude: zonder blocklist/worship, met korte refs', () => {
  const pool = buildPool({
    topShort: [t('a', 'Tattoo', 'Loreen'), t('b', 'Gratitude', 'Brandon Lake'), t('c', 'Hope', 'NF')],
    topMedium: [], topLong: [], recent: [], saved: [],
  });
  const ctx = { rules: DEFAULT_RULES, vibe: parseVibe('coding', DEFAULT_RULES), signals: { resting: {}, notNow: {}, patterns: [], disliked: [] }, now: NOW };
  const refs = poolForClaude(pool, ctx);
  assert.deepEqual(refs.map((r) => [r.ref, r.track.id]), [['t1', 'c']]);
  const req = buildRequest({
    id: 'x1', vibe: ctx.vibe, refs, rules: DEFAULT_RULES, signals: ctx.signals, learned: EMPTY_LEARNED, avoid: [], now: new Date(NOW), model: 'sonnet',
  });
  assert.equal(req.pool, 't1|Hope|NF|nu');
  assert.equal(req.mode, 'nieuw');
  assert.equal(req.worshipAllowed, false);
});

test('parseAnswer: robuust', () => {
  assert.equal(parseAnswer(null), null);
  assert.equal(parseAnswer({ items: [] }), null);
  const a = parseAnswer({ title: 'T', items: [{ ref: 't1' }, { title: 'X' }, { title: 'New', artist: 'Y', new: true, energy: 9, style: '' }] });
  assert.equal(a?.items.length, 2);
  assert.equal(a?.items[1].energy, 5);
  assert.equal(a?.items[1].style, 'Overig');
});

const dev = (name: string, type: string, isActive = false): Device => ({ id: name, name, type, isActive, isRestricted: false, supportsVolume: true, volume: 50 });

test('pickDevice: actief apparaat, anders pc, nooit de Denon', () => {
  const phone = dev('Galaxy S25', 'Smartphone', true);
  const pc = dev('joshua-mooore', 'Computer');
  const denon = dev('Denon AVR-X2800H', 'AVR');
  const a = pickDevice([pc, phone, denon], 'joshua-mooore', ['Denon']);
  assert.ok(a.ok && a.device.name === 'Galaxy S25' && !a.start);
  const b = pickDevice([{ ...phone, isActive: false }, pc, denon], 'joshua-mooore', ['Denon']);
  assert.ok(b.ok && b.device.name === 'joshua-mooore' && b.start);
  const c = pickDevice([denon], 'joshua-mooore', ['Denon']);
  assert.equal(c.ok, false);
  // Speelt de Denon al? Dan blijft het daar (nooit uit zichzelf overzetten).
  const d = pickDevice([{ ...denon, isActive: true }, pc], 'joshua-mooore', ['Denon']);
  assert.ok(d.ok && d.device.type === 'AVR');
});

test('idsToAdd: alleen achteraan wat er nog niet in staat', () => {
  assert.deepEqual(idsToAdd(['a', 'b', 'c', 'b', 'd'], ['c'], 'a'), ['b', 'd']);
});

test('leadingOld: oude nummers vóór de nieuwe tellen', () => {
  assert.equal(leadingOld(['o1', 'o2', 'n2', 'n3'], ['o1', 'o2', 'o3'], ['n1', 'n2', 'n3']), 2);
  assert.equal(leadingOld(['n2'], ['o1'], ['n1', 'n2']), 0);
  assert.equal(leadingOld(['auto1', 'o1'], ['o1'], ['n1']), 0);
  assert.equal(hasOldQueue(['a', 'x'], ['a']), true);
  assert.equal(hasOldQueue([], ['a']), false);
});

test('status: statuspagina en limiet', () => {
  assert.equal(summarizeStatus({ components: [{ name: 'Claude Code', status: 'operational' }] }).level, 'ok');
  assert.equal(summarizeStatus({ components: [{ name: 'Claude Code', status: 'major_outage' }] }).level, 'storing');
  assert.equal(summarizeStatus({ components: [], incidents: [{ name: 'Elevated errors', status: 'investigating' }] }).level, 'let op');
  assert.equal(summarizeStatus(null).level, 'onbekend');
  const r = responseHealth({ id: 'x', status: 'limiet', message: '', resetAt: '17:00', answer: null, finishedAt: new Date(NOW).toISOString() }, NOW + 1000);
  assert.match(r?.text ?? '', /17:00/);
  assert.equal(responseHealth({ id: 'x', status: 'ok', message: '', resetAt: null, answer: null, finishedAt: new Date(NOW).toISOString() }, NOW), null);
  const tok = { id: 'x', status: 'token' as const, message: '', resetAt: null, answer: null, finishedAt: new Date(NOW).toISOString() };
  assert.match(responseHealth(tok, NOW + 60_000)?.text ?? '', /token/);
  assert.equal(responseHealth(tok, NOW + 3 * 3600_000), null);
});

test('bestMatch: zelfde artiest en titel, anders niets', async () => {
  const { bestMatch } = await import('./pool.ts');
  const c = [t('1', 'Viva, Moldova! (Eurovision 2026)', 'Satoshi'), t('2', 'Viva Moldova', 'Iemand Anders')];
  assert.equal(bestMatch(c, 'Viva, Moldova!', 'Satoshi')?.id, '1');
  assert.equal(bestMatch([t('3', 'Golden', 'HUNTR/X')], 'Golden', 'HUNTR/X')?.id, '3');
  assert.equal(bestMatch([t('4', 'Golden', 'Harry Styles')], 'Golden', 'HUNTR/X'), null);
});

test('base64 met accenten', async () => {
  const { utf8ToBase64 } = await import('./base64.ts');
  assert.equal(utf8ToBase64('Voilà'), Buffer.from('Voilà').toString('base64'));
  assert.equal(utf8ToBase64('ab'), 'YWI=');
  assert.equal(utf8ToBase64(''), '');
});

test('parseAnswer: haalt losse tags uit titels', () => {
  const a = parseAnswer({ title: '<parameter name="title">Coding Focus Mix', note: ' ok ', items: [{ ref: 't1', style: '<b>Pop</b>' }] });
  assert.equal(a?.title, 'Coding Focus Mix');
  assert.equal(a?.items[0].style, 'Pop');
});

test('buildRequest: patronen naar Claude, per vibe-groep (minder, weg, test, stijl)', () => {
  const P = (over: Partial<Pattern>): Pattern => ({ kind: 'song', key: 'k', id: 'k', name: 'N', artist: 'A', level: 'minder', phase: 'nu', skips: 2, songs: 1, isNew: false, vibe: null, first: NOW, last: NOW, reason: '2× geskipt', ...over });
  const signals: Signals = {
    resting: {},
    notNow: {},
    disliked: [],
    patterns: [
      P({ key: 'hope|nf', id: 'nf', name: 'Hope', artist: 'NF' }),
      P({ key: 'x', id: 'x', name: 'Oud', artist: 'B', phase: 'test' }),
      P({ key: 'w', id: 'w', name: 'Weg', artist: 'C', level: 'weg' }),
      P({ kind: 'artist', key: 'kygo', id: 'kygo', name: 'Kygo', artist: 'Kygo', level: 'weg', vibe: 'gym' }),
      P({ kind: 'artist', key: 'avicii', id: 'avicii', name: 'Avicii', artist: 'Avicii', vibe: 'standaard' }),
    ],
    styles: [{ group: 'gym', style: 'Country', artists: 3, skips: 4, fulls: 1 }],
  };
  const pool = buildPool({ topShort: [t('nf', 'Hope', 'NF'), t('x', 'Oud', 'B'), t('ky', 'Firestone', 'Kygo')], topMedium: [], topLong: [], recent: [], saved: [] });
  const gym = parseVibe('Legday', DEFAULT_RULES);
  const refs = poolForClaude(pool, { rules: DEFAULT_RULES, vibe: gym, signals, now: NOW });
  assert.ok(!refs.some((r) => r.track.id === 'ky'), 'Kygo weg in de gym');
  const req = buildRequest({ id: 'p', vibe: gym, refs, rules: DEFAULT_RULES, signals, learned: EMPTY_LEARNED, avoid: [], now: new Date(NOW), model: 'sonnet' });
  assert.deepEqual(req.learned.lessOften, ['Hope – NF (2× geskipt)']);
  assert.deepEqual(req.learned.retest, ['Oud – B']);
  assert.deepEqual(req.learned.disliked, ['Weg – C']);
  assert.deepEqual(req.learned.avoidArtists, ['Kygo']);
  assert.deepEqual(req.learned.lessArtists, [], 'Avicii alleen buiten de gym');
  assert.deepEqual(req.learned.lessStyles, ['Country']);
  assert.match(req.pool, /Hope\|NF\|nu\|skipped lately/);
  assert.match(req.pool, /Oud\|B\|nu\|retest/);
  const std = buildRequest({ id: 'q', vibe: parseVibe('Standaard', DEFAULT_RULES), refs, rules: DEFAULT_RULES, signals, learned: EMPTY_LEARNED, avoid: [], now: new Date(NOW), model: 'sonnet' });
  assert.deepEqual(std.learned.lessArtists, ['Avicii']);
  assert.deepEqual(std.learned.avoidArtists, []);
  assert.deepEqual(std.learned.lessStyles, []);
});

// ---------- eigen luistergeschiedenis ----------
import { archivePlays, heardKeys, ownHeard, planTracks, withOwnHistory } from './pool.ts';
import type { Play, Plan } from './types.ts';

const DAY = 86400000;
const pl = (id: string, name: string, artist: string, start: number, outcome: 'full' | 'skip', vibe?: string): Play => ({
  id, name, artist, lengthMs: 200_000, start, listenedMs: outcome === 'full' ? 200_000 : 4000, outcome, ...(vibe ? { vibe } : {}),
});

test('buildPool: bron per nummer (toplijst, opgeslagen, alleen recent)', () => {
  const pool = buildPool({
    topShort: [t('a', 'A', 'X')], topMedium: [], topLong: [t('b', 'B', 'Y')],
    recent: [{ track: t('a', 'A', 'X'), playedAt: NOW }, { track: t('r', 'R', 'Z'), playedAt: NOW }, { track: t('s', 'S', 'Q'), playedAt: NOW }],
    saved: [t('s', 'S', 'Q')],
  });
  assert.deepEqual(pool.map((p) => [p.id, p.src]), [['a', 'top'], ['r', 'recent'], ['s', 'saved'], ['b', 'top']]);
});

test('ownHeard: helemaal gehoorde nummers, versies samen, worship apart, hoes uit eerdere voorstellen', () => {
  const plays = [
    pl('bel1', 'Believer', 'Imagine Dragons', NOW - 5 * DAY, 'full', 'Standaard'),
    pl('bel2', 'Believer - Remastered', 'Imagine Dragons', NOW - 2 * DAY, 'full'),
    pl('bel2', 'Believer - Remastered', 'Imagine Dragons', NOW - DAY, 'skip', 'Standaard'),
    pl('sk', 'Skipped', 'Nobody', NOW - DAY, 'skip', 'Standaard'),
    pl('w', 'Gratitude', 'Brandon Lake', NOW - DAY, 'full', 'Worship'),
  ];
  const withCover = { ...t('bel2', 'Believer - Remastered', 'Imagine Dragons'), image: 'cover.jpg' };
  const own = ownHeard(plays, { worship: false, knownTracks: [withCover] });
  assert.equal(own.length, 1, 'alleen helemaal gehoord, geen worship buiten worship');
  assert.equal(own[0].full, 2);
  assert.equal(own[0].skips, 1);
  assert.equal(own[0].track.id, 'bel2', 'laatste versie');
  assert.equal(own[0].track.image, 'cover.jpg');
  const w = ownHeard(plays, { worship: true });
  assert.deepEqual(w.map((o) => o.track.id), ['w']);
  assert.deepEqual(w[0].track.artists, ['Brandon Lake']);
});

test('withOwnHistory: bekende nummers krijgen heard, eigen nummers komen erbij (recent = nu)', () => {
  const pool = buildPool({
    topShort: [t('fav', 'Fav', 'A')], topMedium: [], topLong: [t('old', 'Oldie', 'B')],
    recent: [], saved: [t('sv', 'Saved', 'C')],
  });
  const own = ownHeard(
    [
      pl('old', 'Oldie', 'B', NOW - 3 * DAY, 'full'),
      pl('bel', 'Believer', 'Imagine Dragons', NOW - 2 * DAY, 'full'),
      pl('bel', 'Believer', 'Imagine Dragons', NOW - DAY, 'full'),
      pl('bel', 'Believer', 'Imagine Dragons', NOW - 3 * 3600_000, 'full'),
      pl('long', 'Long Ago', 'D', NOW - 45 * DAY, 'full'),
    ],
    { worship: false },
  );
  const merged = withOwnHistory(pool, own, NOW);
  assert.deepEqual(merged.map((p) => [p.id, p.tier, p.heard ?? 0]), [
    ['fav', 'nu', 0],
    ['bel', 'nu', 3], // meest gehoord eerst
    ['old', 'nu', 1], // ouder in Spotify, maar deze maand nog gehoord
    ['long', 'ouder', 1], // oudere: wat je echt hoorde eerst
    ['sv', 'ouder', 0],
  ]);
  assert.equal(merged.find((p) => p.id === 'bel')?.src, 'eigen');
  assert.equal(merged.find((p) => p.id === 'old')?.src, 'top');
});

test('heardKeys: pool en alles wat je ooit helemaal hoorde, niet wat je alleen skipte', () => {
  const keys = heardKeys(buildPool({ topShort: [t('a', 'A', 'X')], topMedium: [], topLong: [], recent: [], saved: [] }), [
    pl('w', 'Wake Me Up', 'Avicii', NOW - 50 * DAY, 'full', 'Gym'),
    pl('s', 'Skip Only', 'Nobody', NOW - DAY, 'skip'),
  ]);
  assert.ok(keys.has('a|x'));
  assert.ok(keys.has('wake me up|avicii'));
  assert.ok(!keys.has('skip only|nobody'));
});

test('verzoek: pool-regel toont heard, en planTracks pakt nummers uit eerdere voorstellen', () => {
  const pool = withOwnHistory([], ownHeard([pl('bel', 'Believer', 'Imagine Dragons', NOW - DAY, 'full'), pl('bel', 'Believer', 'Imagine Dragons', NOW, 'full')], { worship: false }), NOW);
  const ctx = { rules: DEFAULT_RULES, vibe: parseVibe('Standaard', DEFAULT_RULES), signals: { resting: {}, notNow: {}, patterns: [], disliked: [] }, now: NOW };
  const refs = poolForClaude(pool, ctx);
  const req = buildRequest({ id: 'x2', vibe: ctx.vibe, refs, rules: DEFAULT_RULES, signals: ctx.signals, learned: EMPTY_LEARNED, avoid: [], now: new Date(NOW), model: 'sonnet' });
  assert.equal(req.pool, 't1|Believer|Imagine Dragons|nu|heard 2x');
  const plan = { items: [{ track: t('x', 'X', 'Y'), style: 'Pop', isNew: false, energy: 3 }], spares: [{ track: t('z', 'Z', 'Y'), style: 'Pop', isNew: true, energy: 3 }] } as unknown as Plan;
  assert.deepEqual(planTracks([plan]).map((x) => x.id), ['x', 'z']);
});

test('poolForClaude: de vaakst gehoorde oudere nummers altijd, de rest rouleert per dag', () => {
  const ctx = (now: number) => ({ rules: DEFAULT_RULES, vibe: parseVibe('Standaard', DEFAULT_RULES), signals: { resting: {}, notNow: {}, patterns: [], disliked: [] }, now });
  const saved = Array.from({ length: 300 }, (_, i) => ({ ...t(`s${i}`, `Saved ${i}`, `A${i}`), tier: 'ouder' as const, plays: 0, src: 'saved' as const }));
  const day0 = poolForClaude(saved, ctx(NOW)).map((r) => r.track.id);
  const day1 = poolForClaude(saved, ctx(NOW + DAY)).map((r) => r.track.id);
  assert.equal(day0.length, 160);
  assert.notDeepEqual(day0, day1, 'elke dag andere oude nummers');
  assert.equal(new Set([...day0, ...day1]).size, 300, 'in twee dagen kwam alles een keer langs');
  // 150 oude nummers uit je eigen geschiedenis: h0 het vaakst gehoord (150x), h149 1x.
  const heardOld = Array.from({ length: 150 }, (_, i) => ({ ...t(`h${i}`, `Heard ${i}`, `B${i}`), tier: 'ouder' as const, plays: 0, heard: 150 - i, src: 'eigen' as const }));
  const days = [0, 1, 2, 3].map((d) => poolForClaude([...saved, ...heardOld], ctx(NOW + d * DAY)).map((r) => r.track.id));
  for (const ids of days) {
    assert.equal(ids.length, 160);
    for (let i = 0; i < 60; i++) assert.ok(ids.includes(`h${i}`), 'de 60 vaakst gehoorde staan er altijd in');
  }
  assert.equal(new Set(days.flat()).size, 450, 'in vier dagen kwam elk oud nummer langs');
});

test('heardKeys: minstens half gehoord telt ook als bekend', () => {
  const keys = heardKeys([], [{ ...pl('h', 'Half Heard', 'X', NOW, 'skip'), listenedMs: 120_000 }]);
  assert.ok(keys.has('half heard|x'));
});

test('langetermijngeheugen: telt helemaal gehoorde nummers een jaar lang, en die komen terug in de pool', () => {
  const jan = NOW - 300 * DAY;
  let archive = archivePlays({}, [pl('w1', 'Wake Me Up', 'Avicii', jan, 'full'), pl('w1', 'Wake Me Up', 'Avicii', jan + DAY, 'full'), pl('x', 'Skip', 'Y', jan, 'skip'), pl('g', 'Gratitude', 'Brandon Lake', jan, 'full', 'Worship')], NOW);
  archive = archivePlays(archive, [pl('w2', 'Wake Me Up - Radio Edit', 'Avicii', jan + 2 * DAY, 'full')], NOW);
  assert.deepEqual(Object.keys(archive).sort(), ['gratitude|brandon lake', 'wake me up|avicii']);
  assert.equal(archive['wake me up|avicii'].full, 3);
  assert.equal(archive['wake me up|avicii'].id, 'w2', 'laatste versie');
  assert.equal(archive['gratitude|brandon lake'].wfull, 1);
  // Na een jaar valt het eruit.
  assert.equal(Object.keys(archivePlays(archive, [], NOW + 70 * DAY)).length, 0);
  // Plays van de laatste 60 dagen hebben Wake Me Up niet meer, het geheugen wel: oud en vaak gehoord = ouder met heard 3.
  const own = ownHeard([], { worship: false, archive });
  assert.deepEqual(own.map((o) => [o.track.id, o.full]), [['w2', 3]]);
  const pool = withOwnHistory([], own, NOW);
  assert.deepEqual(pool.map((p) => [p.id, p.tier, p.heard]), [['w2', 'ouder', 3]]);
  assert.ok(heardKeys([], [], archive).has('wake me up|avicii'), 'nooit meer NIEUW');
  // Recente plays en geheugen samen: het hoogste getal geldt, niet dubbel geteld.
  const both = ownHeard([pl('w2', 'Wake Me Up', 'Avicii', NOW - DAY, 'full')], { worship: false, archive: archivePlays(archive, [pl('w2', 'Wake Me Up', 'Avicii', NOW - DAY, 'full')], NOW) });
  assert.equal(both[0].full, 4);
  assert.equal(withOwnHistory([], both, NOW)[0].tier, 'nu');
});
