import { assert, assertAlmostEquals, assertEquals } from "@std/assert";

import type { Tones } from "../islands/audio.ts";
import { type Result, Session } from "../islands/session.ts";
import { type Song, song as makeSong, songById } from "../islands/songs.ts";

/**
 * A session run by hand: a clock the test moves, a frame loop the test steps, and a canvas with a
 * width but nothing to draw on.
 */
function harness(practice: boolean, song: Song = songById("chocho")) {
  let time = 0;
  const frames: FrameRequestCallback[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  g.requestAnimationFrame = (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  };
  g.cancelAnimationFrame = () => {};

  /** Every note sounded, by pitch, in the order it was sounded. */
  const sounded: number[] = [];
  const tones = {
    now: () => time,
    note: (midi: number) => sounded.push(midi),
    tick: () => {},
    unlock: () => Promise.resolve(),
  } as unknown as Tones;
  const canvas = {
    clientWidth: 800,
    clientHeight: 200,
    width: 0,
    height: 0,
    getContext: () => null,
  } as unknown as HTMLCanvasElement;

  let result: Result | null = null;
  const session = new Session({
    song,
    tones,
    practice,
    onFinish: (finished) => result = finished,
  });
  const controller = new AbortController();
  session.attach(
    Array.from({ length: session.staves }, () => canvas),
    controller.signal,
  );

  /** Moves the clock on and runs one frame. */
  const step = (seconds: number) => {
    time += seconds;
    const next = frames.splice(0);
    for (const frame of next) frame(time * 1000);
  };
  return {
    session,
    song,
    step,
    stop: () => controller.abort(),
    result: () => result,
    sounded,
    /** One beat, in seconds. */
    beat: 60 / song.bpm,
    /** One beat, in pixels across the 800-pixel staff. */
    pixels: session.lookahead > 0 ? (800 - 800 * 0.22) / session.lookahead : 0,
  };
}

Deno.test("a swipe is ignored outside 練習", () => {
  const run = harness(false);
  for (let i = 0; i < 20; i++) run.step(0.05);
  const before = run.session.position;
  run.session.beginSeek(400);
  run.session.moveSeek(0);
  run.session.endSeek();
  run.step(0.05);
  assertAlmostEquals(run.session.position, before + 0.05 / run.beat, 1e-6);
  run.stop();
});

Deno.test("dragging to the end in 練習 finishes the song, unrecorded", () => {
  const run = harness(true);
  run.step(0.01);
  run.session.beginSeek(400);
  // Far further than the song is long: clamped to its last bar line.
  run.session.moveSeek(-100000);
  assertEquals(
    run.session.position,
    run.song.bars * run.song.beatsPerBar,
  );
  run.session.endSeek();
  // The tail after the last note, and then the end.
  for (let i = 0; i < 40; i++) run.step(0.1);
  const result = run.result();
  assert(result !== null);
  assertEquals(result.practice, true);
  run.stop();
});

Deno.test("a tap on the staff in 練習 carries on where it was", () => {
  const run = harness(true);
  for (let i = 0; i < 20; i++) run.step(0.05);
  const before = run.session.position;
  run.session.beginSeek(400);
  run.step(1);
  run.session.moveSeek(402);
  run.session.endSeek();
  assertAlmostEquals(run.session.position, before, 1e-6);
  run.stop();
});

Deno.test("dragging in 練習 moves the music, and notes dragged back are played again", () => {
  const run = harness(true);
  run.session.wait = true;
  // Through the count-in to the first note, where the wait holds the music.
  for (let i = 0; i < 200; i++) run.step(0.05);
  assertAlmostEquals(run.session.position, 0, 1e-6);

  // Forwards two bars. The notes skipped are over, so the wait does not pull the music back.
  run.session.beginSeek(400);
  run.session.moveSeek(400 - run.pixels * run.song.beatsPerBar * 2);
  run.session.endSeek();
  for (let i = 0; i < 4; i++) run.step(0.05);
  assert(run.session.position >= 8 - 1e-6);

  // Back past the start: clamped to the count-in bar, then held at the first note again.
  run.session.beginSeek(0);
  run.session.moveSeek(4000);
  assertEquals(run.session.position, -run.song.beatsPerBar);
  run.session.endSeek();
  for (let i = 0; i < 200; i++) run.step(0.05);
  assertAlmostEquals(run.session.position, 0, 1e-6);

  // Playing it lets the music on.
  const first = run.song.notes[0].midi;
  run.session.press(first);
  run.session.release(first);
  for (let i = 0; i < 4; i++) run.step(0.05);
  assert(run.session.position > 0);
  run.stop();
});

/**
 * A song for two hands with nothing in common between them: the right hand only ever plays C5 and
 * D5, the left only C3 and G3, so a pitch says which hand it belongs to.
 */
const TWO_HANDS = makeSong({
  id: "test",
  title: "テスト",
  credit: "",
  lead: "",
  difficulty: 1,
  beatsPerBar: 4,
  mml: "t120 l4 o5 c d c d | c d c d",
  left: "l2 o3 c g | c g",
  custom: true,
}).both!;

const RIGHT = new Set([72, 74]);
const LEFT = new Set([48, 55]);

/** Runs a two-hand song in 練習 to its end, one hand chosen, nothing pressed. */
function oneHand(hand: "right" | "left", wait = false) {
  const run = harness(true, TWO_HANDS);
  run.session.hand = hand;
  run.session.wait = wait;
  for (let i = 0; i < 400; i++) run.step(0.05);
  return run;
}

Deno.test("practising the right hand plays the left hand for the player", () => {
  const run = oneHand("right");
  const result = run.result();
  assert(result !== null);
  assertEquals(result.hand, "right");
  // Every left-hand note sounded, and none of the right hand's: those were the player's to play.
  assertEquals(run.sounded.filter((midi) => LEFT.has(midi)).length, 4);
  assertEquals(run.sounded.filter((midi) => RIGHT.has(midi)).length, 0);
  // The right hand's notes went by unplayed; the left hand's were played for the player.
  assertEquals(result.miss, 8);
  assertEquals(result.perfect, 4);
  run.stop();
});

Deno.test("practising the left hand plays the right hand for the player", () => {
  const run = oneHand("left");
  assertEquals(run.sounded.filter((midi) => RIGHT.has(midi)).length, 8);
  assertEquals(run.sounded.filter((midi) => LEFT.has(midi)).length, 0);
  assertEquals(run.result()?.hand, "left");
  run.stop();
});

Deno.test("with one hand and the wait, the music waits only for that hand", () => {
  const run = harness(true, TWO_HANDS);
  run.session.hand = "left";
  run.session.wait = true;
  // Through the count-in to the first beat, where both hands have a note: the right hand's is
  // played for the player, and the music waits on the left hand's.
  for (let i = 0; i < 200; i++) run.step(0.05);
  assertAlmostEquals(run.session.position, 0, 1e-6);
  assertEquals(run.sounded, [72]);

  // The right hand's next note is due on beat 1, but the left hand's C is still unplayed.
  for (let i = 0; i < 40; i++) run.step(0.05);
  assertAlmostEquals(run.session.position, 0, 1e-6);

  run.session.press(48);
  run.session.release(48);
  // The music moves on and plays the right hand's D on beat 1 by itself, then its C on beat 2,
  // where the wait holds once more, for the left hand's G.
  for (let i = 0; i < 40; i++) run.step(0.05);
  assertAlmostEquals(run.session.position, 2, 1e-6);
  assertEquals(run.sounded, [72, 48, 74, 72]);
  run.stop();
});

Deno.test("a key is not taken for a note of the hand played for the player", () => {
  const run = harness(true, TWO_HANDS);
  run.session.hand = "right";
  // Just short of the first beat, within reach of both hands' first notes.
  for (let i = 0; i < 200; i++) {
    run.step(0.05);
    if (run.session.position > -0.2) break;
  }
  run.session.press(48);
  run.session.release(48);
  for (let i = 0; i < 400; i++) run.step(0.05);
  // The C3 sounded three times — once pressed, twice played for the player — so the left hand's
  // first note was still played for them, not taken by the press.
  assertEquals(run.sounded.filter((midi) => midi === 48).length, 3);
  assertEquals(run.result()?.perfect, 4);
  run.stop();
});

Deno.test("outside 練習 the hand changes nothing: both hands are the player's", () => {
  const run = harness(false, TWO_HANDS);
  run.session.hand = "right";
  for (let i = 0; i < 400; i++) run.step(0.05);
  assertEquals(run.sounded.length, 0);
  const result = run.result();
  assert(result !== null);
  assertEquals(result.hand, "both");
  assertEquals(result.miss, 12);
  run.stop();
});

Deno.test("with the wait, a note played early counts, and the music does not stop for it", () => {
  const run = harness(true);
  run.session.wait = true;
  // Two beats before the first note: far earlier than any timing window.
  while (run.session.position < -2) run.step(0.05);
  const [first] = run.song.notes;
  run.session.press(first.midi);
  run.session.release(first.midi);
  // The first note is done, so the music runs on through its moment instead of holding there.
  for (let i = 0; i < 30; i++) run.step(0.05);
  assert(run.session.position > first.beat + 0.1);
  run.stop();
});

Deno.test("with the wait, playing ahead goes in order: a later note is not taken early", () => {
  const run = harness(true);
  run.session.wait = true;
  while (run.session.position < -2) run.step(0.05);
  const [first, second] = run.song.notes;
  assert(first.midi !== second.midi);
  // The second note's key, before the first has been played: not the next note, so nothing.
  run.session.press(second.midi);
  run.session.release(second.midi);
  for (let i = 0; i < 100; i++) run.step(0.05);
  assertAlmostEquals(run.session.position, first.beat, 1e-6);
  run.stop();
});

Deno.test("without the wait, a note played early is not taken", () => {
  const run = harness(true);
  while (run.session.position < -2) run.step(0.05);
  const [first] = run.song.notes;
  run.session.press(first.midi);
  run.session.release(first.midi);
  for (let i = 0; i < 1000; i++) run.step(0.05);
  const result = run.result();
  assert(result !== null);
  assert(result.miss > 0);
  assertEquals(result.perfect + result.good, 0);
  run.stop();
});
