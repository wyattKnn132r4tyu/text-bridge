// Pure functions behind conversation_stats and get_my_writing_style.
// No I/O here, so they're easy to test.

export interface Msg {
  contact_id: string;
  direction: "in" | "out";
  sent_at: string; // ISO
}

/** A new "conversation" starts after this much silence. */
export const CONVERSATION_GAP_MS = 6 * 3600_000;
/** Replies slower than this don't count as replies (they're a new conversation). */
const MAX_REPLY_MS = CONVERSATION_GAP_MS;

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function humanDuration(ms: number | null): string | null {
  if (ms === null) return null;
  const min = ms / 60_000;
  if (min < 1) return `${Math.round(ms / 1000)}s`;
  if (min < 90) return `${Math.round(min)} min`;
  return `${Math.round((min / 60) * 10) / 10} h`;
}

// Building an Intl.DateTimeFormat is slow (~40µs); 20k messages x 2 passes was
// eating most of the Edge Function's 2 s CPU budget. One formatter per zone.
const formatters = new Map<string, Intl.DateTimeFormat>();

function localParts(iso: string, timeZone: string) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23", weekday: "short" });
    formatters.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(new Date(iso));
  return {
    hour: Number(parts.find((p) => p.type === "hour")!.value),
    weekday: parts.find((p) => p.type === "weekday")!.value,
  };
}

/** Monday-based week key, e.g. "2026-12-07". */
function weekKey(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export interface ContactStats {
  total: number;
  sent_by_you: number;
  received: number;
  first_text_in_window: string | null;
  last_text: string | null;
  conversations: number;
  you_started: number;
  they_started: number;
  your_typical_reply: string | null;
  their_typical_reply: string | null;
  busiest_hours: { hour: number; texts: number }[];
  busiest_days: { day: string; texts: number }[];
  texts_per_week: { week_of: string; texts: number }[];
}

/** Stats for one person's thread. `msgs` can be in any order. */
export function contactStats(msgs: Msg[], timeZone: string): ContactStats {
  const m = [...msgs].sort((a, b) => a.sent_at.localeCompare(b.sent_at));
  let conversations = 0, youStarted = 0, theyStarted = 0;
  const yourReplies: number[] = [];
  const theirReplies: number[] = [];
  const hours = new Map<number, number>();
  const days = new Map<string, number>();
  const weeks = new Map<string, number>();

  for (let i = 0; i < m.length; i++) {
    const t = Date.parse(m[i].sent_at);
    const prev = i > 0 ? m[i - 1] : null;
    const gap = prev ? t - Date.parse(prev.sent_at) : Infinity;
    if (gap >= CONVERSATION_GAP_MS) {
      conversations++;
      if (m[i].direction === "out") youStarted++;
      else theyStarted++;
    } else if (prev && prev.direction !== m[i].direction && gap <= MAX_REPLY_MS) {
      (m[i].direction === "out" ? yourReplies : theirReplies).push(gap);
    }
    const { hour, weekday } = localParts(m[i].sent_at, timeZone);
    hours.set(hour, (hours.get(hour) ?? 0) + 1);
    days.set(weekday, (days.get(weekday) ?? 0) + 1);
    const wk = weekKey(m[i].sent_at);
    weeks.set(wk, (weeks.get(wk) ?? 0) + 1);
  }

  const top = <K>(map: Map<K, number>, n: number) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    total: m.length,
    sent_by_you: m.filter((x) => x.direction === "out").length,
    received: m.filter((x) => x.direction === "in").length,
    first_text_in_window: m[0]?.sent_at ?? null,
    last_text: m.at(-1)?.sent_at ?? null,
    conversations,
    you_started: youStarted,
    they_started: theyStarted,
    your_typical_reply: humanDuration(median(yourReplies)),
    their_typical_reply: humanDuration(median(theirReplies)),
    busiest_hours: top(hours, 3).map(([hour, texts]) => ({ hour, texts })),
    busiest_days: top(days, 3).map(([day, texts]) => ({ day, texts })),
    texts_per_week: [...weeks.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([week_of, texts]) => ({ week_of, texts })),
  };
}

// ---------- writing style ----------

const EMOJI = /\p{Extended_Pictographic}/gu;
const SLANG = [
  "lol",
  "lmao",
  "lmfao",
  "haha",
  "hahaha",
  "omg",
  "idk",
  "idc",
  "tbh",
  "ngl",
  "fr",
  "rn",
  "bc",
  "cuz",
  "u",
  "ur",
  "ya",
  "yeah",
  "yea",
  "yep",
  "nah",
  "k",
  "kk",
  "ok",
  "okay",
  "bet",
  "bro",
  "dude",
  "omw",
  "wyd",
  "hbu",
  "ty",
  "thx",
  "np",
  "gonna",
  "wanna",
  "gotta",
  "lowkey",
  "highkey",
  "deadass",
  "smh",
  "imo",
  "btw",
  "jk",
  "nvm",
  "pls",
  "plz",
];
const STOP = new Set(
  "the a an and or but to of in on at for with is it i you me my we be are was this that so just not do have can will what im its"
    .split(" "),
);

export interface StyleProfile {
  texts_analyzed: number;
  typical_length_chars: number | null;
  typical_length_words: number | null;
  short_texts_pct: number; // <= 3 words
  starts_lowercase_pct: number;
  ends_with_period_pct: number;
  ends_with_no_punctuation_pct: number;
  uses_question_marks_pct: number;
  uses_exclamation_pct: number;
  all_caps_words_pct: number;
  uses_emoji_pct: number;
  top_emoji: string[];
  slang_and_abbreviations: { word: string; times: number }[];
  favorite_words: string[];
  sends_in_bursts: string; // e.g. "often 2-3 texts in a row"
}

const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 100));

export function styleProfile(texts: { text: string; sent_at: string }[]): StyleProfile {
  const t = texts.map((x) => x.text.trim()).filter((x) => x.length > 0);
  const n = t.length;
  const words = t.map((x) => x.split(/\s+/).filter(Boolean));
  const letters = (s: string) => s.replace(/[^\p{L}]/gu, "");

  const emojiCounts = new Map<string, number>();
  const wordCounts = new Map<string, number>();
  let emojiTexts = 0, capsWords = 0, totalWords = 0;
  for (const [i, s] of t.entries()) {
    const em = s.match(EMOJI) ?? [];
    if (em.length) emojiTexts++;
    for (const e of em) emojiCounts.set(e, (emojiCounts.get(e) ?? 0) + 1);
    for (const w of words[i]) {
      totalWords++;
      const l = letters(w);
      if (l.length >= 2 && l === l.toUpperCase() && l !== l.toLowerCase()) capsWords++;
      const norm = w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
      if (norm) wordCounts.set(norm, (wordCounts.get(norm) ?? 0) + 1);
    }
  }

  // Bursts: consecutive texts you sent within 2 minutes of each other.
  const sorted = [...texts].sort((a, b) => a.sent_at.localeCompare(b.sent_at));
  const runs: number[] = [];
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    if (Date.parse(sorted[i].sent_at) - Date.parse(sorted[i - 1].sent_at) <= 120_000) run++;
    else {
      runs.push(run);
      run = 1;
    }
  }
  if (sorted.length) runs.push(run);
  const multi = runs.filter((r) => r > 1);
  const bursts = multi.length === 0 || pct(multi.length, runs.length) < 15
    ? "usually one text at a time"
    : `often ${Math.round(median(multi)!)}+ texts in a row (${pct(multi.length, runs.length)}% of the time)`;

  return {
    texts_analyzed: n,
    typical_length_chars: median(t.map((s) => s.length)),
    typical_length_words: median(words.map((w) => w.length)),
    short_texts_pct: pct(words.filter((w) => w.length <= 3).length, n),
    starts_lowercase_pct: pct(t.filter((s) => /^\p{Ll}/u.test(s)).length, n),
    ends_with_period_pct: pct(t.filter((s) => /[^.]\.$/.test(s) || s === ".").length, n),
    ends_with_no_punctuation_pct: pct(t.filter((s) => /[\p{L}\p{N}]$/u.test(s)).length, n),
    uses_question_marks_pct: pct(t.filter((s) => s.includes("?")).length, n),
    uses_exclamation_pct: pct(t.filter((s) => s.includes("!")).length, n),
    all_caps_words_pct: pct(capsWords, totalWords),
    uses_emoji_pct: pct(emojiTexts, n),
    top_emoji: [...emojiCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([e]) => e),
    slang_and_abbreviations: SLANG.filter((w) => wordCounts.has(w))
      .map((word) => ({ word, times: wordCounts.get(word)! }))
      .sort((a, b) => b.times - a.times)
      .slice(0, 10),
    favorite_words: [...wordCounts.entries()]
      .filter(([w, c]) => c >= 2 && w.length >= 3 && !STOP.has(w) && !SLANG.includes(w))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([w]) => w),
    sends_in_bursts: bursts,
  };
}
