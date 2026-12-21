/**
 * A play-through: the clock, the judging, and the frame loop that ties them together.
 *
 * Nothing here re-renders the page. The staff is drawn on a canvas and the keys are lit by toggling
 * a class on the elements they already have, so a whole song plays without the component tree
 * updating once — the island only re-renders when the *screen* changes.
 */

import type { Tones } from "./audio.ts";
import type { Song, Staff } from "./songs.ts";
import { Stage } from "./staff.ts";
import type { NoteState, NoteView } from "./staff.ts";

/** Within this of a note's moment, the hit is perfect. */
const PERFECT_SECONDS = 0.12;
/** Beyond this, the key press is not for that note at all. */
const GOOD_SECONDS = 0.26;
/** A note is missed once it is this far past. */
const MISS_SECONDS = 0.26;
/** How long before a note is due its key starts glowing. */
const CUE_SECONDS = 0.45;
/** Beats of silence before the first note, counted in. */
const COUNT_IN_BEATS = 4;
/** Held after the last note, so the ending has room to ring. */
const TAIL_SECONDS = 1.6;

const POINTS: Record<NoteState, number> = {
  pending: 0,
  perfect: 300,
  good: 100,
  miss: 0,
};

/**
 * Which hand the player plays, on a song for two hands in 練習.
 *
 * With one hand, the other hand's notes are played for them, the way the demo player plays them,
 * so the song still sounds whole while one hand learns its part.
 */
export type Hand = "both" | "right" | "left";

/** How a play-through ended. */
export interface Result {
  song: Song;
  /** Whether the demo player was on at any point, which rules out achievements. */
  usedAuto: boolean;
  /** Whether practice mode held the music for the player at any point. Rules them out too. */
  usedWait: boolean;
  /**
   * Whether the song was played in 練習, where nothing is judged out loud and the player can move
   * through the song by hand. Never a record, whatever else was on.
   */
  practice: boolean;
  /** Which hand was being played when the song ended. Always both outside 練習, or on one staff. */
  hand: Hand;
  score: number;
  maxCombo: number;
  perfect: number;
  good: number;
  miss: number;
  total: number;
  rank: string;
}

interface PlayNote extends NoteView {
  /** When it is due, in seconds on the game clock. */
  at: number;
  /** Which staff it is drawn on: the right hand's at 0, the left hand's at 1. */
  lane: number;
}

export interface SessionOptions {
  song: Song;
  tones: Tones;
  /** Called once, when the last note has rung out. */
  onFinish: (result: Result) => void;
  /**
   * 練習 rather than チャレンジ: no judgement words, no score on screen, and the staff can be
   * swiped to move through the song. The helpers — the demo player and the wait — belong here.
   */
  practice?: boolean;
}

/** How far a finger has to travel before a touch on the staff counts as a swipe rather than a tap. */
const SWIPE_PIXELS = 6;

/** A staff on screen and the notes drawn on it. */
interface Lane {
  staff: Staff;
  notes: PlayNote[];
  stage: Stage | null;
}

/** One play-through of one song. */
export class Session {
  readonly song: Song;
  /** Whether this play-through is 練習. */
  readonly practice: boolean;
  #tones: Tones;
  #onFinish: (result: Result) => void;

  /** Every note of the song, whichever staff it is drawn on: they are judged all together. */
  #notes: PlayNote[];
  #lanes: Lane[];
  #keys = new Map<number, HTMLElement>();
  #cued = new Set<number>();
  #held = new Set<number>();

  #secondsPerBeat: number;
  #origin = 0;
  #pausedAt: number | null = null;
  #running = false;
  #frame = 0;
  #auto = false;
  #autoUsed = false;
  #wait = false;
  #waitUsed = false;
  #hand: Hand = "both";
  /**
   * The moment on the game clock the music is held at, while practice mode waits for the right key.
   * Null while the music runs.
   */
  #holdAt: number | null = null;
  /** When the last note stops sounding, on the game clock. A chord makes this the later of its
   * notes, which is not always the one the list ends with. */
  #end = 0;

  #score = 0;
  #combo = 0;
  #maxCombo = 0;
  #counts: Record<NoteState, number> = {
    pending: 0,
    perfect: 0,
    good: 0,
    miss: 0,
  };
  #flash: { state: NoteState; at: number } | null = null;
  #nextTick = -COUNT_IN_BEATS;
  /**
   * A swipe across the staff in progress, in 練習: where the finger started, the beat the music
   * stood at then, and the beat the finger has dragged it to. The clock stands still meanwhile.
   */
  #seek: { x: number; from: number; beat: number; moved: boolean } | null =
    null;

  constructor(options: SessionOptions) {
    this.song = options.song;
    this.practice = options.practice === true;
    this.#tones = options.tones;
    this.#onFinish = options.onFinish;
    this.#secondsPerBeat = 60 / options.song.bpm;
    const song = options.song;
    const staves: readonly Staff[] = song.staves ?? [{
      clef: song.clef,
      notes: song.notes,
      rests: song.rests,
      lowest: song.lowest,
      highest: song.highest,
    }];
    this.#lanes = staves.map((staff, lane) => ({
      staff,
      notes: staff.notes.map((note) => ({
        midi: note.midi,
        beat: note.beat,
        beats: note.beats,
        state: "pending",
        judgedAt: 0,
        at: 0,
        lane,
      })),
      stage: null,
    }));
    this.#notes = this.#lanes.flatMap((lane) => lane.notes);
  }

  /** How many staves the song is drawn on, so the page can give each a canvas. */
  get staves(): number {
    return this.#lanes.length;
  }

  /** Where the music stands, in beats: negative in the count-in, held still while it waits. */
  get position(): number {
    if (this.#seek !== null) return this.#seek.beat;
    const now = this.#pausedAt ?? this.#tones.now();
    return ((this.#holdAt ?? now) - this.#origin) / this.#secondsPerBeat;
  }

  /** How many beats of music are visible ahead of the judgement line. */
  get lookahead(): number {
    return this.song.beatsPerBar * 2;
  }

  /** Plays itself, for a demo or for a look at a song before trying it. */
  get auto(): boolean {
    return this.#auto;
  }

  set auto(on: boolean) {
    this.#auto = on;
    // Sticky: turning it back off does not make the notes you skipped yours.
    if (on) this.#autoUsed = true;
  }

  /**
   * Practice mode: when a note reaches the judgement line, the music stops there and waits for its
   * key, however long that takes. Nothing is ever missed, so nothing it plays is a record.
   */
  get wait(): boolean {
    return this.#wait;
  }

  set wait(on: boolean) {
    this.#wait = on;
    // Sticky for the same reason as the demo player.
    if (on) this.#waitUsed = true;
  }

  /**
   * One hand at a time, in 練習 on a song for two hands: the other hand's notes are played for the
   * player as they come due, and a key press is judged against the chosen hand's notes only.
   *
   * Has no effect outside 練習 or on a song drawn on one staff, where there is only one way to play.
   * Not sticky like the helpers above: 練習 keeps no record for it to rule out.
   */
  get hand(): Hand {
    return this.#hand;
  }

  set hand(hand: Hand) {
    this.#hand = hand;
  }

  /** Whether the player plays the notes on this staff, rather than having them played for them. */
  #yours(lane: number): boolean {
    if (!this.practice || this.#lanes.length < 2 || this.#hand === "both") {
      return true;
    }
    return lane === (this.#hand === "right" ? 0 : 1);
  }

  /**
   * Takes over the canvases, one per staff from the top, and starts the clock. Runs until the
   * signal aborts.
   */
  attach(canvases: readonly HTMLCanvasElement[], signal: AbortSignal): void {
    this.#lanes.forEach((lane, index) => {
      const canvas = canvases[index];
      lane.stage = canvas === undefined ? null : new Stage(canvas);
      lane.stage?.fit();
    });

    // The first note starts one count-in bar after the music has scrolled in from the right edge.
    const leadIn = (this.lookahead + COUNT_IN_BEATS) * this.#secondsPerBeat;
    this.#origin = this.#tones.now() + leadIn;
    for (const note of this.#notes) {
      note.at = this.#origin + note.beat * this.#secondsPerBeat;
      this.#end = Math.max(
        this.#end,
        note.at + note.beats * this.#secondsPerBeat,
      );
    }

    this.#running = true;
    const step = () => {
      if (signal.aborted) return;
      this.#tick();
      this.#frame = requestAnimationFrame(step);
    };
    this.#frame = requestAnimationFrame(step);

    globalThis.addEventListener("resize", () => {
      for (const lane of this.#lanes) lane.stage?.fit();
    }, { signal });
    signal.addEventListener("abort", () => {
      cancelAnimationFrame(this.#frame);
      this.#running = false;
    });
  }

  /** Binds a key element so it can be lit without re-rendering. */
  bindKey(midi: number, element: HTMLElement, signal: AbortSignal): void {
    this.#keys.set(midi, element);
    signal.addEventListener("abort", () => {
      if (this.#keys.get(midi) === element) this.#keys.delete(midi);
    });
  }

  /** Plays a key: sounds it, and judges the note it was meant for. */
  press(midi: number): void {
    if (this.#held.has(midi)) return;
    this.#held.add(midi);
    this.#keys.get(midi)?.classList.add("is-down");

    const now = this.#tones.now();
    // While the music is held, the note it waits on is due right now, however late the press.
    const clock = this.#holdAt ?? now;
    // Practice mode lets the player get ahead of the music: it waits for them, so a key found
    // before its note arrives has been found, and making them press it again once the music stops
    // only reads as the game ignoring them.
    const target = this.#nearest(midi, clock) ??
      (this.#wait ? this.#upcoming(midi, clock) : undefined);
    this.#tones.note(midi, now, (target?.beats ?? 1) * this.#secondsPerBeat);

    if (target === undefined) return;
    const off = Math.abs(target.at - clock);
    this.#judge(target, off <= PERFECT_SECONDS ? "perfect" : "good", now);
  }

  /** Releases a key. */
  release(midi: number): void {
    this.#held.delete(midi);
    this.#keys.get(midi)?.classList.remove("is-down");
  }

  /** Stops the clock while the phone is held the wrong way up. */
  setPaused(paused: boolean): void {
    if (!this.#running) return;
    if (paused && this.#pausedAt === null) {
      this.#pausedAt = this.#tones.now();
    } else if (!paused && this.#pausedAt !== null) {
      this.#resume();
    }
  }

  /** Starts the clock again from where it was stopped, as if no time had passed. */
  #resume(): void {
    if (this.#pausedAt === null) return;
    const stopped = this.#tones.now() - this.#pausedAt;
    this.#shift(stopped);
    // A note practice mode was waiting on has moved with the rest, so the hold moves with it.
    if (this.#holdAt !== null) this.#holdAt += stopped;
    this.#pausedAt = null;
  }

  /**
   * A finger goes down on the staff, in 練習: the music stops where it is, ready to be dragged.
   *
   * @param x Where the finger is, in CSS pixels across the page
   */
  beginSeek(x: number): void {
    if (!this.practice || !this.#running || this.#seek !== null) return;
    const beat = this.position;
    if (this.#pausedAt === null) this.#pausedAt = this.#tones.now();
    this.#seek = { x, from: beat, beat, moved: false };
  }

  /**
   * The finger moves: the staff follows it, the way a page follows a finger.
   *
   * Dragging left pulls the music that is coming towards the judgement line, so it moves the song
   * forwards; dragging right brings back what has gone by. The song can be dragged back as far as
   * the count-in bar before its first note, and forwards as far as its last bar line.
   */
  moveSeek(x: number): void {
    const seek = this.#seek;
    if (seek === null) return;
    const perBeat = this.#lanes[0]?.stage?.pixelsPerBeat(this.lookahead) ?? 0;
    if (perBeat <= 0) return;
    if (Math.abs(x - seek.x) >= SWIPE_PIXELS) seek.moved = true;
    if (!seek.moved) return;
    const last = this.song.bars * this.song.beatsPerBar;
    seek.beat = Math.min(
      last,
      Math.max(-COUNT_IN_BEATS, seek.from - (x - seek.x) / perBeat),
    );
  }

  /** The finger lifts: the music carries on from wherever the staff was left. */
  endSeek(): void {
    const seek = this.#seek;
    if (seek === null) return;
    this.#seek = null;
    if (!seek.moved) {
      // A tap, not a swipe: carry on exactly where it stopped.
      this.#resume();
      return;
    }
    this.#jump(seek.beat);
  }

  /**
   * Puts the music at this beat and sets it going from there.
   *
   * Every note from here on is waiting to be played again, so a phrase dragged back can be played
   * once more. Notes before it are over, whether or not they were played: left waiting, practice
   * mode would hold the music at one of them, back where the player just dragged away from.
   */
  #jump(beat: number): void {
    const now = this.#tones.now();
    this.#origin = now - beat * this.#secondsPerBeat;
    this.#end = 0;
    for (const note of this.#notes) {
      note.at = this.#origin + note.beat * this.#secondsPerBeat;
      this.#end = Math.max(
        this.#end,
        note.at + note.beats * this.#secondsPerBeat,
      );
      if (note.beat >= beat - 1e-6) {
        note.state = "pending";
        note.judgedAt = 0;
      } else if (note.state === "pending") {
        note.state = "miss";
        note.judgedAt = now;
      }
    }
    this.#holdAt = null;
    this.#pausedAt = null;
    this.#flash = null;
    this.#combo = 0;
    // The next tick is the next beat of the count-in, or the next downbeat once the song is under way.
    const perBar = this.song.beatsPerBar;
    this.#nextTick = beat < 0
      ? Math.ceil(beat)
      : Math.ceil(beat / perBar - 1e-6) * perBar;
  }

  /** Moves the rest of the song later by this many seconds, after the clock has stood still. */
  #shift(seconds: number): void {
    this.#origin += seconds;
    this.#end += seconds;
    for (const note of this.#notes) note.at += seconds;
  }

  /**
   * Holds or lets go of the music, for practice mode.
   *
   * The music is held at the first note still waiting once its moment arrives, and let go once
   * every note due at that moment has been played — all of a chord, not just one of its notes.
   * Letting go moves the rest of the song later by however long the wait was, so the music picks
   * up exactly where it stopped.
   *
   * @returns The moment on the game clock the music stands at
   */
  #hold(now: number): number {
    let next = Infinity;
    for (const note of this.#notes) {
      if (note.state === "pending") next = Math.min(next, note.at);
    }

    if (this.#holdAt !== null && (!this.#wait || next > this.#holdAt)) {
      const waited = now - this.#holdAt;
      this.#shift(waited);
      // The next note moved with the rest, and has to be compared where it is now.
      next += waited;
      this.#holdAt = null;
    }
    if (this.#holdAt === null && this.#wait && next <= now) {
      this.#holdAt = next;
    }
    return this.#holdAt ?? now;
  }

  /** Gives up on the play-through. */
  stop(): void {
    cancelAnimationFrame(this.#frame);
    this.#running = false;
    for (const midi of [...this.#held]) this.release(midi);
  }

  /** The nearest note of this pitch still waiting to be played. */
  #nearest(midi: number, now: number): PlayNote | undefined {
    let best: PlayNote | undefined;
    for (const note of this.#notes) {
      if (note.midi !== midi || note.state !== "pending") continue;
      // The other hand's notes are played for the player, so a key is never taken for one of them.
      if (!this.#yours(note.lane)) continue;
      const off = Math.abs(note.at - now);
      if (off > GOOD_SECONDS) continue;
      if (best === undefined || off < Math.abs(best.at - now)) best = note;
    }
    return best;
  }

  /**
   * The note of this pitch among the next ones practice mode would wait for, however early: the
   * earliest notes still waiting for the player, all of a chord, if they are on screen yet.
   *
   * Only those, and not any note further on, so playing ahead still goes in the order the song
   * does: a key that comes up twice is taken for its next time, never a later one.
   */
  #upcoming(midi: number, clock: number): PlayNote | undefined {
    let next = Infinity;
    for (const note of this.#notes) {
      if (note.state === "pending" && this.#yours(note.lane)) {
        next = Math.min(next, note.at);
      }
    }
    if (next - clock > this.lookahead * this.#secondsPerBeat) return undefined;
    for (const note of this.#notes) {
      if (note.midi !== midi || note.state !== "pending") continue;
      if (this.#yours(note.lane) && Math.abs(note.at - next) < 1e-6) {
        return note;
      }
    }
    return undefined;
  }

  #judge(note: PlayNote, state: NoteState, now: number): void {
    note.state = state;
    note.judgedAt = now;
    this.#counts[state]++;
    this.#flash = { state, at: now };

    if (state === "miss") {
      this.#combo = 0;
      return;
    }
    this.#combo++;
    this.#maxCombo = Math.max(this.#maxCombo, this.#combo);
    this.#score += POINTS[state] + Math.min(this.#combo, 20) * 10;
  }

  #tick(): void {
    if (this.#lanes[0]?.stage == null) return;

    // Two clocks. `now` keeps running, and paces what only animates — a judgement popping, the
    // flash of a word. `clock` is where the music stands, which practice mode can hold still.
    const now = this.#pausedAt ?? this.#tones.now();
    // The demo player goes first, so it plays a note before practice mode can wait on it.
    this.#autoPlay(this.#holdAt ?? now, now);
    const clock = this.#hold(now);
    // While a finger drags the staff, what is drawn is where the finger has put it.
    const beat = this.#seek?.beat ??
      (clock - this.#origin) / this.#secondsPerBeat;

    // Dragging is silent: a swipe across ten bars would otherwise tick out all ten.
    if (this.#seek === null) this.#countIn(clock, beat);

    for (const note of this.#notes) {
      if (note.state === "pending" && clock - note.at > MISS_SECONDS) {
        this.#judge(note, "miss", now);
      }
    }

    this.#cue(clock);

    const played = Math.max(0, beat) / (this.song.bars * this.song.beatsPerBar);
    this.#lanes.forEach((lane, index) => {
      lane.stage?.draw({
        now,
        beat,
        beatsPerBar: this.song.beatsPerBar,
        bars: this.song.bars,
        lookahead: this.lookahead,
        notes: lane.notes,
        clef: lane.staff.clef,
        score: this.#score,
        combo: this.#combo,
        practice: this.practice,
        bar: Math.min(
          this.song.bars,
          Math.max(1, Math.floor(beat / this.song.beatsPerBar) + 1),
        ),
        progress: Math.min(1, played),
        // 練習 says nothing about how well a note was hit.
        flash: this.practice ? null : this.#flash,
        rests: lane.staff.rests,
        lowest: lane.staff.lowest,
        highest: lane.staff.highest,
        hud: index === 0,
        // The hand being played for the player is drawn faintly, so the eye goes to the other one.
        faint: !this.#yours(index),
      });
    });

    if (this.#running && clock > this.#end + TAIL_SECONDS) {
      this.stop();
      this.#onFinish(this.#result());
    }
  }

  /**
   * Plays every note that is due, while the demo player is on — and, while one hand is being
   * practised, the other hand's notes all the time.
   */
  #autoPlay(clock: number, now: number): void {
    for (const note of this.#notes) {
      if (note.state !== "pending" || note.at > clock) continue;
      if (!this.#auto && this.#yours(note.lane)) continue;
      this.#tones.note(
        note.midi,
        Math.max(note.at, now),
        note.beats * this.#secondsPerBeat,
      );
      this.#judge(note, "perfect", now);
    }
  }

  /** Ticks out the count-in bar, and marks every downbeat after it. */
  #countIn(now: number, beat: number): void {
    while (this.#nextTick <= beat) {
      const at = this.#origin + this.#nextTick * this.#secondsPerBeat;
      const downbeat = this.#nextTick % this.song.beatsPerBar === 0;
      if (this.#nextTick < 0) {
        this.#tones.tick(Math.max(at, now), downbeat);
        this.#nextTick += 1;
      } else {
        if (downbeat) this.#tones.tick(Math.max(at, now), false);
        this.#nextTick += this.song.beatsPerBar;
      }
    }
  }

  /** Lights the key of every note that is nearly due. */
  #cue(now: number): void {
    const due = new Set<number>();
    for (const note of this.#notes) {
      if (note.state !== "pending") continue;
      if (note.at - now < CUE_SECONDS && note.at - now > -MISS_SECONDS) {
        due.add(note.midi);
      }
    }

    for (const midi of this.#cued) {
      if (!due.has(midi)) this.#keys.get(midi)?.classList.remove("is-cued");
    }
    for (const midi of due) {
      if (!this.#cued.has(midi)) this.#keys.get(midi)?.classList.add("is-cued");
    }
    this.#cued = due;
  }

  #result(): Result {
    const total = this.#notes.length;
    const hit = this.#counts.perfect + this.#counts.good;
    const accuracy = total === 0
      ? 0
      : (this.#counts.perfect + hit) / (total * 2);
    return {
      song: this.song,
      usedAuto: this.#autoUsed,
      usedWait: this.#waitUsed,
      practice: this.practice,
      hand: this.practice && this.#lanes.length > 1 ? this.#hand : "both",
      score: this.#score,
      maxCombo: this.#maxCombo,
      perfect: this.#counts.perfect,
      good: this.#counts.good,
      miss: this.#counts.miss,
      total,
      rank: accuracy >= 0.95
        ? "S"
        : accuracy >= 0.8
        ? "A"
        : accuracy >= 0.6
        ? "B"
        : "C",
    };
  }
}
