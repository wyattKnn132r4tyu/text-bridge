import { assertEquals } from "jsr:@std/assert@1";
import { contactStats, styleProfile } from "../functions/mcp/analysis.ts";

const at = (h: number, m = 0, day = 7) => new Date(Date.UTC(2026, 11, day, h, m)).toISOString();

Deno.test("stats: conversations, who starts, reply times, busy hours", () => {
  const msgs = [
    // Conversation 1 (they start), Dec 7 18:00 UTC = 1 PM New York
    { contact_id: "c", direction: "in" as const, sent_at: at(18, 0) },
    { contact_id: "c", direction: "out" as const, sent_at: at(18, 4) }, // you reply in 4 min
    { contact_id: "c", direction: "in" as const, sent_at: at(18, 10) }, // they reply in 6 min
    { contact_id: "c", direction: "out" as const, sent_at: at(18, 12) }, // you reply in 2 min
    // Conversation 2 (you start), next day after a long gap
    { contact_id: "c", direction: "out" as const, sent_at: at(18, 0, 8) },
    { contact_id: "c", direction: "in" as const, sent_at: at(19, 0, 8) }, // they reply in 60 min
  ];
  const s = contactStats(msgs, "America/New_York");
  assertEquals(s.total, 6);
  assertEquals(s.conversations, 2);
  assertEquals(s.they_started, 1);
  assertEquals(s.you_started, 1);
  assertEquals(s.your_typical_reply, "3 min"); // median of 4 and 2
  assertEquals(s.their_typical_reply, "33 min"); // median of 6 and 60
  assertEquals(s.busiest_hours[0], { hour: 13, texts: 5 });
  assertEquals(s.texts_per_week, [{ week_of: "2026-12-07", texts: 6 }]);
});

Deno.test("stats: empty thread", () => {
  const s = contactStats([], "America/New_York");
  assertEquals(s.total, 0);
  assertEquals(s.your_typical_reply, null);
});

Deno.test("style: picks up lowercase, no punctuation, slang, emoji, bursts", () => {
  const texts = [
    "lol yeah im down",
    "omw",
    "u coming tonight?",
    "bet 🔥",
    "haha ok",
    "ngl that was wild 😂",
    "yeah",
    "lol",
  ].map((text, i) => ({ text, sent_at: at(20, i * 30) }));
  // Two quick texts in a row
  texts.push({ text: "wait", sent_at: at(23, 0) }, { text: "nvm lol", sent_at: at(23, 1) });
  const p = styleProfile(texts);
  assertEquals(p.texts_analyzed, 10);
  assertEquals(p.starts_lowercase_pct, 100);
  assertEquals(p.ends_with_period_pct, 0);
  assertEquals(p.slang_and_abbreviations[0], { word: "lol", times: 3 });
  assertEquals(p.top_emoji.sort(), ["😂", "🔥"].sort());
  assertEquals(p.uses_emoji_pct, 20);
  assertEquals(p.short_texts_pct, 80);
});

Deno.test("style: formal writer", () => {
  const p = styleProfile([
    { text: "Hi Mom, I will be there at 6.", sent_at: at(1) },
    { text: "Thanks for dinner yesterday.", sent_at: at(5) },
    { text: "Sounds good. See you Sunday.", sent_at: at(9) },
  ]);
  assertEquals(p.starts_lowercase_pct, 0);
  assertEquals(p.ends_with_period_pct, 100);
  assertEquals(p.slang_and_abbreviations, []);
  assertEquals(p.sends_in_bursts, "usually one text at a time");
});
