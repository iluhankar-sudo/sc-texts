/**
 * Gemini listens to the whole recorded track and writes down the lyrics.
 *
 * Unlike the text-only correction (Groq/DeepSeek), Gemini hears the audio itself, so it can catch words
 * Whisper misheard under the beat. Gemini's timestamps are not reliable, so only its text is used:
 * the lines are aligned onto Whisper's word timings (see align.ts), and karaoke/seek keep working.
 * Pure logic only: request building and reply parsing. Networking is in offscreen.ts.
 */

export interface GeminiMeta {
  title: string | null;
  artist: string | null;
  /** 'ru' | 'en' | null (unknown). */
  language: string | null;
  /** Whisper's transcription, as a hint for names and hard-to-hear words. */
  draft: string | null;
  /** Slang, profanity and custom words that are often sung. */
  glossary: string[];
  /** A short fragment of the song (live checking during playback), not the whole track. */
  fragment?: boolean;
  /** Thinking level for the fast (flash-lite) models: "low" makes them more careful at little cost. */
  thinking?: 'low';
}

const SYSTEM =
  'You transcribe song lyrics from audio. Write down exactly the words that are sung in this recording, ' +
  'in the language they are sung in (do not translate), one line per sung phrase, the way lyrics sites format songs. ' +
  'Repeat choruses and ad-libs every time they are sung. Keep slang and profanity uncensored and spelled in full. ' +
  'Do not add section labels ([Chorus], [Verse]), the title, credits, descriptions of the music or anything that is not sung. ' +
  'If a part is purely instrumental, write nothing for it. If nothing is sung at all, return an empty list.';

/** Request body for models/{model}:generateContent (REST, v1beta). */
export function buildGeminiRequest(wavBase64: string, meta: GeminiMeta) {
  const ctx: string[] = [];
  if (meta.fragment) ctx.push('This is a short fragment of the song: it may start or end in the middle of a phrase. Write those partial phrases too.');
  if (meta.title) ctx.push(`Track title: ${meta.title}`);
  if (meta.artist) ctx.push(`Artist: ${meta.artist}`);
  if (meta.language === 'ru') ctx.push('Language: Russian (may contain English words).');
  else if (meta.language === 'en') ctx.push('Language: English.');
  if (meta.glossary.length) ctx.push(`Words often heard in songs (use only if actually sung): ${meta.glossary.join(', ')}`);
  if (meta.draft) {
    ctx.push(
      'A speech recognizer produced this rough draft; it contains mistakes and may miss lines. ' +
        'Use it only as a hint for names and hard-to-hear words, trust the audio:\n' +
        meta.draft.slice(0, 6000),
    );
  }
  if (!meta.language) ctx.push('The song may be in Russian or in English (or mix both): write every word in the language it is actually sung in, in its own alphabet (Cyrillic for Russian). Never translate or transliterate.');
  ctx.push(
    'Reply with JSON: {"lines": [{"text": "first sung line", "start": 3.2}, ...]}, where start is when the line ' +
      'begins, in seconds from the beginning of this audio.',
  );
  const off = (category: string) => ({ category, threshold: 'BLOCK_NONE' });
  return {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [
      {
        role: 'user',
        parts: [{ inline_data: { mime_type: 'audio/wav', data: wavBase64 } }, { text: ctx.join('\n\n') }],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          lines: {
            type: 'ARRAY',
            items: { type: 'OBJECT', properties: { text: { type: 'STRING' }, start: { type: 'NUMBER' } }, required: ['text'] },
          },
        },
        required: ['lines'],
      },
      ...(meta.thinking ? { thinkingConfig: { thinkingLevel: meta.thinking } } : {}),
    },
    // Lyrics often contain profanity and violent or sexual words - they must not be blocked.
    safetySettings: [
      off('HARM_CATEGORY_HARASSMENT'),
      off('HARM_CATEGORY_HATE_SPEECH'),
      off('HARM_CATEGORY_SEXUALLY_EXPLICIT'),
      off('HARM_CATEGORY_DANGEROUS_CONTENT'),
    ],
  };
}

export type GeminiParse = { ok: true; lines: string[]; starts: (number | null)[] } | { ok: false; error: string };

/** Lyrics lines from a generateContent reply (or the reason there are none). */
export function parseGeminiLyrics(json: unknown): GeminiParse {
  const j = json as {
    candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
    error?: { message?: string };
  };
  if (j?.error?.message) return { ok: false, error: j.error.message.slice(0, 160) };
  if (j?.promptFeedback?.blockReason) return { ok: false, error: `blocked: ${j.promptFeedback.blockReason}` };
  const c = j?.candidates?.[0];
  const text = (c?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  if (!text) return { ok: false, error: `empty reply${c?.finishReason ? ` (${c.finishReason})` : ''}` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not JSON after all - take it as plain lines.
    raw = { lines: text.split('\n') };
  }
  const arr = Array.isArray(raw) ? raw : (raw as { lines?: unknown })?.lines;
  if (!Array.isArray(arr)) return { ok: false, error: 'unexpected reply format' };
  const items = arr
    .map((x) => (typeof x === 'string' ? { text: x, start: null } : (x as { text?: unknown; start?: unknown })))
    .map((x) => ({
      text: typeof x.text === 'string' ? x.text.replace(/^\s*\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').trim() : '', // drop "[Chorus]" labels
      start: typeof x.start === 'number' && Number.isFinite(x.start) ? x.start : null,
    }))
    .filter((x) => x.text);
  // An empty list is a valid answer: nothing is sung in this piece (an instrumental).
  return { ok: true, lines: items.map((x) => x.text), starts: items.map((x) => x.start) };
}

/**
 * Timings for Gemini's lines when they can't be aligned onto Whisper's words (Whisper heard too little or
 * in the wrong language). Gemini's own start times are used if they are plausible (inside the window and in
 * order); otherwise the lines are spread over the part of the window where Whisper heard a voice (or the
 * whole window), in proportion to their length.
 */
export function placeGeminiLines(
  texts: string[],
  starts: (number | null)[],
  voiced: { start: number; end: number }[],
  duration: number,
): { start: number; end: number; text: string; words: { word: string; start: number; end: number; prob: number }[] }[] {
  const n = texts.length;
  if (!n) return [];
  const ok = starts.map((s, i) => s !== null && s >= 0 && s <= duration && (i === 0 || starts[i - 1] === null || s >= starts[i - 1]!));
  let t: number[];
  if (ok.filter(Boolean).length >= Math.ceil(n / 2)) {
    // Fill the gaps between known starts linearly.
    t = starts.map((s, i) => (ok[i] ? s! : NaN));
    for (let i = 0; i < n; i++) {
      if (!Number.isNaN(t[i]!)) continue;
      let a = i - 1;
      while (a >= 0 && Number.isNaN(t[a]!)) a--;
      let b = i + 1;
      while (b < n && Number.isNaN(t[b]!)) b++;
      const from = a >= 0 ? t[a]! : 0;
      const to = b < n ? t[b]! : duration;
      t[i] = from + ((to - from) * (i - a)) / (b - a);
    }
  } else {
    const from = voiced.length ? Math.min(...voiced.map((v) => v.start)) : 0;
    const to = voiced.length ? Math.max(...voiced.map((v) => v.end)) : duration;
    const w = texts.map((x) => 4 + x.length);
    const total = w.reduce((a, b) => a + b, 0);
    let cur = from;
    t = w.map((wi) => {
      const s = cur;
      cur += ((to - from) * wi) / total;
      return s;
    });
  }
  return texts.map((text, i) => {
    const start = Math.min(t[i]!, duration);
    const next = i + 1 < n ? t[i + 1]! : duration;
    const end = Math.max(start + 0.5, Math.min(next, start + 8, duration));
    const ws = text.split(/\s+/).filter(Boolean);
    const step = (end - start) / Math.max(1, ws.length);
    return { start, end, text, words: ws.map((word, k) => ({ word, start: start + k * step, end: start + (k + 1) * step, prob: 0.6 })) };
  });
}

/** Base64 of binary data in chunks (btoa on a huge string would overflow the call stack). */
export function toBase64(bytes: Uint8Array): string {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode(...bytes.subarray(i, i + CH));
  return btoa(s);
}
