import { assert, assertAlmostEquals, assertEquals } from "@std/assert";

import type { Tones } from "../islands/audio.ts";
import { type Result, Session } from "../islands/session.ts";
import { songById } from "../islands/songs.ts";

/**
 * A session run by hand: a clock the test moves, a frame loop the test steps, and a canvas with a
 * width but nothing to draw on.
 */
function harness(practice: boolean) {
  let time = 0;
  const frames: FrameRequestCallback[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  g.requestAnimationFrame = (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  };
  g.cancelAnimationFrame = () => {};

  const tones = {
    now: () => time,
    note: () => {},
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
  const song = songById("chocho");
  const session = new Session({
    song,
    tones,
    practice,
    onFinish: (finished) => result = finished,
  });
  const controller = new AbortController();
  session.attach([canvas], controller.signal);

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
