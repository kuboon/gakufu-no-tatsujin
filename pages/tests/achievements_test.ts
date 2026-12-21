import { assertEquals } from "@std/assert";

import {
  ACHIEVEMENTS,
  earned,
  type Progress,
  recordProgress,
  SCORE_KEY,
} from "../islands/achievements.ts";
import { buildCustom } from "../islands/custom.ts";
import type { Result } from "../islands/session.ts";
import { songById, SONGS } from "../islands/songs.ts";

/** A finished play-through, perfect unless the test says otherwise. */
function played(over: Partial<Result> = {}): Result {
  const song = over.song ?? songById("tulip");
  return {
    song,
    usedAuto: false,
    usedWait: false,
    practice: false,
    hand: "both",
    score: 1000,
    maxCombo: song.notes.length,
    perfect: song.notes.length,
    good: 0,
    miss: 0,
    total: song.notes.length,
    rank: "S",
    ...over,
  };
}

/** What a device remembers, blank unless the test says otherwise. */
function remembered(over: Partial<Progress> = {}): Progress {
  return { cleared: [], best: 0, bests: {}, awards: [], ...over };
}

const NOTHING: Progress = remembered();

function keys(result: Result, before: Progress = NOTHING): string[] {
  return earned(result, before).map((entry) => entry.key);
}

Deno.test("every key is declared once, and every clear key names a song", () => {
  const declared = ACHIEVEMENTS.map((entry) => entry.key);
  assertEquals(new Set(declared).size, declared.length);

  // Songs earn milestones rather than one achievement each, but an achievement
  // that names a song has to keep naming one that exists.
  const ids = new Set(SONGS.map((song) => song.id));
  for (const key of declared) {
    const named = /^clear_([a-z]+)$/.exec(key)?.[1];
    if (named === undefined || /^\d+$/.test(named)) continue;
    assertEquals(ids.has(named), true, key);
  }
});

Deno.test("the manifest's keys and points stay inside what the schema allows", () => {
  for (const entry of ACHIEVEMENTS) {
    assertEquals(
      /^[a-z0-9][a-z0-9_-]{0,62}[a-z0-9]$/.test(entry.key),
      true,
      entry.key,
    );
    assertEquals(
      entry.title.length > 0 && entry.title.length <= 100,
      true,
      entry.key,
    );
    assertEquals(entry.description.length <= 500, true, entry.key);
    assertEquals(
      Number.isInteger(entry.points) && entry.points >= 0,
      true,
      entry.key,
    );
  }
});

Deno.test("a flawless first play earns the clear, the combo and the run's quality", () => {
  assertEquals(keys(played()), [
    "clear_tulip",
    "combo_20",
    "no_miss",
    "all_perfect",
    "rank_s",
    SCORE_KEY,
  ]);
});

Deno.test("a miss costs the clean-run achievements but not the clear", () => {
  assertEquals(keys(played({ miss: 2, good: 3, rank: "A", maxCombo: 8 })), [
    "clear_tulip",
    SCORE_KEY,
  ]);
});

Deno.test("a run with only good hits is not perfect", () => {
  const won = keys(played({ good: 4, perfect: 10, rank: "A" }));
  assertEquals(won.includes("no_miss"), true);
  assertEquals(won.includes("all_perfect"), false);
});

Deno.test("the last unplayed song completes the set", () => {
  const last = SONGS[SONGS.length - 1];
  const before = remembered({
    cleared: SONGS.slice(0, -1).map((song) => song.id),
  });
  assertEquals(
    keys(played({ song: last }), before).includes("all_songs"),
    true,
  );
  // One still to go: finishing an earlier one again completes nothing.
  assertEquals(
    keys(played({ song: SONGS[0] }), before).includes("all_songs"),
    false,
  );
});

Deno.test("clearing songs earns the milestones as the count passes them", () => {
  const four = remembered({ cleared: SONGS.slice(0, 4).map((s) => s.id) });
  const won = keys(played({ song: SONGS[4] }), four);
  assertEquals(won.includes("clear_5"), true);
  assertEquals(won.includes("clear_10"), false);

  const nine = remembered({ cleared: SONGS.slice(0, 9).map((s) => s.id) });
  const more = keys(played({ song: SONGS[9] }), nine);
  assertEquals(more.includes("clear_5"), true);
  assertEquals(more.includes("clear_10"), true);
});

Deno.test("the score achievement waits for a personal best", () => {
  const before = remembered({ best: 1200 });
  assertEquals(keys(played({ score: 900 }), before).includes(SCORE_KEY), false);
  assertEquals(keys(played({ score: 1300 }), before).includes(SCORE_KEY), true);

  const [best] = earned(played({ score: 1300 }), before).filter((e) =>
    e.key === SCORE_KEY
  );
  assertEquals(best.score, 1300);
});

Deno.test("the demo player earns listening, and nothing else", () => {
  assertEquals(keys(played({ usedAuto: true })), ["listen_through"]);
});

Deno.test("practice mode earns nothing", () => {
  assertEquals(keys(played({ usedWait: true })), []);
});

Deno.test("the demo player still earns listening in practice mode", () => {
  assertEquals(keys(played({ usedAuto: true, usedWait: true })), [
    "listen_through",
  ]);
});

Deno.test("practice mode leaves no clear and no score behind", () => {
  const after = recordProgress(
    played({ song: songById("tulip"), score: 9999, usedWait: true }),
    NOTHING,
  );
  assertEquals(after.cleared, []);
  assertEquals(after.bests, { tulip: 0 });
  assertEquals(after.best, 0);
});

Deno.test("練習 earns nothing and leaves no clear or score behind", () => {
  const run = played({ song: songById("tulip"), score: 9999, practice: true });
  assertEquals(keys(run), []);
  const after = recordProgress(run, NOTHING);
  assertEquals(after.cleared, []);
  assertEquals(after.bests, { tulip: 0 });
  assertEquals(after.best, 0);
});

Deno.test("progress keeps a best per song, and the achievements earned", () => {
  const first = recordProgress(
    played({ song: songById("tulip"), score: 1200 }),
    NOTHING,
    [{ key: "clear_tulip" }, { key: SCORE_KEY, score: 1200 }],
  );
  assertEquals(first.bests, { tulip: 1200 });
  assertEquals(first.best, 1200);
  assertEquals(first.awards, ["clear_tulip", SCORE_KEY]);

  // A worse run on the same song leaves the record standing.
  const again = recordProgress(
    played({ song: songById("tulip"), score: 400 }),
    first,
  );
  assertEquals(again.bests, { tulip: 1200 });

  // Another song keeps its own record, and both count as cleared.
  const both = recordProgress(
    played({ song: songById("sakura"), score: 900 }),
    again,
  );
  assertEquals(both.bests, { tulip: 1200, sakura: 900 });
  assertEquals(both.best, 1200);
  assertEquals(new Set(both.cleared), new Set(["tulip", "sakura"]));
});

Deno.test("the demo player leaves no score behind", () => {
  const after = recordProgress(
    played({ song: songById("tulip"), score: 9999, usedAuto: true }),
    NOTHING,
  );
  assertEquals(after.cleared, []);
  assertEquals(after.bests, { tulip: 0 });
  assertEquals(after.best, 0);
});

Deno.test("a melody out of a URL earns nothing and records nothing", () => {
  const made = buildCustom({
    mml: "o4 l4 | c d e f",
    title: "",
    beatsPerBar: 4,
    clef: "treble",
    left: "",
  });
  if ("error" in made) throw new Error(made.error);

  // A flawless run on it, which on any song of the list would be worth four.
  const run = played({ song: made.song, score: 99_999 });
  assertEquals(keys(run), []);

  const before = remembered({
    cleared: ["tulip"],
    best: 500,
    bests: { tulip: 500 },
  });
  assertEquals(recordProgress(run, before), before);
});
