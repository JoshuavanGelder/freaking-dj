// Pure hulpfuncties voor de DJ-workflow (getest met node --test dj/lib.test.mjs).

export const MODELS = ['sonnet', 'opus', 'haiku'];

/** Alleen veilige ids: letters, cijfers en streepjes. */
export function validId(id) {
  return typeof id === 'string' && /^[a-z0-9-]{4,48}$/i.test(id);
}

/** Maakt van het verzoek (JSON) een leesbaar bericht voor Claude. */
export function renderRequest(r) {
  const list = (title, items) => (items && items.length ? `### ${title}\n${items.map((x) => `- ${x}`).join('\n')}\n` : '');
  const lines = [];
  lines.push(`# Request (${r.mode === 'bijsturen' ? 'bijsturen' : 'new queue'})`);
  lines.push(`- vibe: ${r.vibe}`);
  if (r.adjust) lines.push(`- adjustment: ${r.adjust}`);
  if (r.adjust && r.adjustMode) lines.push(`- adjustMode: ${r.adjustMode}`);
  lines.push(`- now: ${r.now}`);
  lines.push(`- count: ${r.count}`);
  lines.push(`- spares: ${r.spares}`);
  if (r.newTracks === false) {
    lines.push('- newTracks: OFF. No new tracks at all: every item and spare comes from the pool (`ref`) or from "Proven in this vibe". This goes before newEvery, the profile instructions, moreArtists and any rule of Joshua about new tracks.');
  } else {
    lines.push(`- newEvery: 1 new track per ${Math.max(2, r.newEvery - 1)}–${r.newEvery} known tracks`);
  }
  if (Number.isFinite(r.freshStart)) lines.push(`- freshStart: no "heard today" track in the first ${r.freshStart} positions`);
  lines.push(`- profile: ${r.profile || 'overig'}`);
  lines.push(`- artistStart: ${r.artistStart ?? 'none'}`);
  if (r.moreArtists?.length) lines.push(`- moreArtists (he asked for these himself): ${r.moreArtists.join(', ')}`);
  lines.push(`- worshipAllowed: ${r.worshipAllowed ? 'true' : 'false'}`);
  lines.push(`- eurovision: ${r.eurovision ? 'true' : 'false'}`);
  lines.push(`- Eurovision favourite (always in a Eurovision queue): ${r.eurovisionFavorite}`);
  lines.push('');
  lines.push(list('Profile instructions (follow these strictly; they go before the general taste notes)', r.profileNotes));
  lines.push(list("Joshua's rules (Dutch)", r.rules));
  lines.push(list('Taste notes (starting point, Dutch)', r.taste));
  lines.push(list('Blocked artists (never)', r.blockedArtists));
  lines.push(list('Worship artists (only when worshipAllowed)', r.worshipArtists));
  const l = r.learned ?? {};
  lines.push(list('Learned: notInThisVibe (skipped in this vibe, avoid now)', l.notInThisVibe));
  lines.push(list('Learned: lessOften (skipped repeatedly lately: never suggest these as new again; known ones at most 1–2, not in the first positions)', l.lessOften));
  lines.push(list('Learned: suspectedDislike (avoid)', l.suspectedDislike)); // oudere app-versies
  lines.push(list('Learned: disliked (never)', l.disliked));
  lines.push(list('Learned: avoidArtists (he skips everything by them lately: no tracks by these artists)', l.avoidArtists));
  lines.push(list('Learned: lessArtists (often skipped lately: at most 1–2 tracks by each)', l.lessArtists));
  lines.push(list('Learned: retest (was left out for ~2 months; include exactly one of these if it fits the vibe, after the first freshStart positions, to check if his taste changed)', l.retest));
  lines.push(list('Learned: lessStyles (soft hint: he often skips these styles in this vibe lately; use somewhat fewer, never exclude)', l.lessStyles));
  lines.push(list('Learned: resting (played too often lately, already left out of the pool)', l.resting));
  lines.push(list('Proven in this vibe but not in the pool (fully played here before; use as ref "" with title+artist, they are not new to him)', r.provenExtra));
  lines.push(list('Avoid (playing now or already queued)', r.avoid));
  if (r.previous && r.previous.length) {
    lines.push('### Previous queue (play order)');
    r.previous.forEach((p, i) => lines.push(`${i + 1}. ${p.ref ? `[${p.ref}] ` : ''}${p.title} – ${p.artist} (${p.style}${p.isNew ? ', new' : ''})`));
    lines.push('');
  }
  lines.push('### Pool (all known to him; ref|title|artists|tier|plays|heard = fully listened N times (app history, up to a year)|here = fully played in this vibe before|heard today = already heard in the last 12 hours|skipped lately = see lessOften/lessArtists|retest = see retest)');
  lines.push(r.pool || '(empty)');
  return lines.filter((x) => x !== '').join('\n');
}

const LIMIT_RE = /usage limit|limit reached|hit your (?:usage )?limit|you've reached your|rate[_ ]limit|out of (?:extra )?usage|weekly limit|session limit/i;
const AUTH_RE = /invalid (?:api key|bearer token|oauth token)|oauth token (?:has )?expired|authentication[_ ]error|please run \/login|not logged in|could not resolve authentication|401\b|token (?:is )?(?:invalid|expired|revoked)/i;

/** Maakt van de melding van Claude Code een leesbare resettijd, als die erin staat. */
export function parseReset(text, timeZone = 'Europe/Amsterdam') {
  if (!text) return null;
  const epoch = text.match(/\|(\d{10,13})\b/);
  if (epoch) {
    const n = Number(epoch[1]);
    const d = new Date(epoch[1].length === 13 ? n : n * 1000);
    return d.toLocaleString('nl-NL', { timeZone, weekday: 'long', hour: '2-digit', minute: '2-digit' });
  }
  const resets = text.match(/resets?\s+(?:at\s+|on\s+)?([^\n·.|]{2,40})/i);
  if (resets) return resets[1].trim();
  const again = text.match(/try again (?:at|after|in)\s+([^\n.]{2,40})/i);
  if (again) return again[1].trim();
  return null;
}

/**
 * Bepaalt de uitkomst van een run.
 * out = geparste JSON-uitvoer van `claude -p --output-format json` (of null),
 * raw = ruwe stdout+stderr, code = exitcode.
 */
export function classify(out, raw, code) {
  const text = [out && typeof out.result === 'string' ? out.result : '', raw || ''].join('\n');
  const failed = code !== 0 || !out || out.is_error === true || (out.subtype && out.subtype !== 'success');
  if (!failed && out && out.structured_output) {
    return { status: 'ok', message: 'Klaar', resetAt: null, answer: out.structured_output };
  }
  if (!failed && out && typeof out.result === 'string') {
    // Geen structured_output: probeer JSON uit de tekst te halen.
    const answer = extractJson(out.result);
    if (answer) return { status: 'ok', message: 'Klaar', resetAt: null, answer };
  }
  if (LIMIT_RE.test(text)) {
    return { status: 'limiet', message: 'Je Claude-limiet is op.', resetAt: parseReset(text), answer: null };
  }
  if (AUTH_RE.test(text)) {
    return {
      status: 'token',
      message: 'Het Claude-token werkt niet (verlopen of ongeldig). Maak een nieuw token met "claude setup-token" en zet het als secret CLAUDE_CODE_OAUTH_TOKEN.',
      resetAt: null,
      answer: null,
    };
  }
  const short = (out && typeof out.result === 'string' && out.result) || (raw || '').trim().split('\n').slice(-3).join(' ');
  return { status: 'fout', message: `Claude gaf geen bruikbaar antwoord: ${String(short).slice(0, 300)}`, resetAt: null, answer: null };
}

/** Haalt het eerste JSON-object uit een tekst (fallback als er geen structured_output is). */
export function extractJson(text) {
  if (typeof text !== 'string') return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(body.slice(start, end + 1));
    return obj && Array.isArray(obj.items) ? obj : null;
  } catch {
    return null;
  }
}

/** Laatste regel van stdout die geldige JSON is (claude -p --output-format json schrijft één object). */
export function parseCliOutput(stdout) {
  const t = (stdout || '').trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    const lines = t.split('\n').reverse();
    for (const l of lines) {
      try {
        const o = JSON.parse(l);
        if (o && typeof o === 'object') return o;
      } catch {
        /* volgende */
      }
    }
    return null;
  }
}

/**
 * Welke verzoeken moet de warme DJ nog doen? Die zonder antwoord, niet ouder dan maxAgeMs,
 * oudste eerst. requests = [{ id, createdAt }], responded = Set van ids.
 */
export function pendingIds(requests, responded, now, maxAgeMs = 15 * 60 * 1000) {
  return requests
    .filter((r) => validId(r.id) && r.id !== 'standby' && !responded.has(r.id))
    .filter((r) => {
      const t = Date.parse(r.createdAt);
      return Number.isFinite(t) && now - t <= maxAgeMs;
    })
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((r) => r.id);
}
