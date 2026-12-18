/**
 * The songs, written in MML.
 *
 * Everything the rest of the game needs — the note times, the tempo, how many bars there are,
 * which keys the keyboard has to show — is derived from the MML, so adding a song is one entry
 * here. The notation itself lives in `mml.ts`.
 *
 * Every melody here is out of copyright: a folk tune of unknown authorship, or a composer who
 * died long enough ago. The credit line on each entry says which.
 */

import type { ClefName } from "./clefs.ts";
import { keyRange, WHITE_KEYS, whiteKeysNeeded } from "./keyboard.ts";
import { inOrder, readMml } from "./mml.ts";
import { type Note, type Rest, silences } from "./music.ts";

/** One staff's worth of a song: the notes one hand reads, in the clef it reads them in. */
export interface Staff {
  clef: ClefName;
  notes: readonly Note[];
  rests: readonly Rest[];
  lowest: number;
  highest: number;
}

/** A playable melody. */
export interface Song {
  id: string;
  title: string;
  credit: string;
  /** One line for the song card. */
  lead: string;
  /** 1–3, shown as stars on the card. */
  difficulty: number;
  bpm: number;
  beatsPerBar: number;
  /** The clef the staff is drawn in. Treble unless a song sits too low for it. */
  clef: ClefName;
  notes: readonly Note[];
  /** Where the melody falls silent, derived from the notes. The staff draws these. */
  rests: readonly Rest[];
  bars: number;
  /** Range the keyboard has to cover. */
  lowest: number;
  highest: number;
  /**
   * A melody that arrived in the page's URL rather than off this list.
   *
   * It plays like any other song and counts for nothing: whoever wrote it chose how hard it is, so
   * a rank earned on it would be a rank they handed themselves.
   */
  custom?: boolean;
  /**
   * Set on a URL melody that is too wide for the keyboard on screen but carries a left hand.
   *
   * Two-hand mode is played on a MIDI keyboard with no keys on screen, so the width that rules the
   * melody out for one hand does not apply there. Such a melody plays only as {@link Song.both}.
   * Songs on the list never carry it: each one is offered for one hand too, and counts toward
   * records and awards that way, so each one still has to fit.
   */
  twoHandsOnly?: boolean;
  /**
   * The song for two hands, when it has a left-hand part written for it.
   *
   * A song of its own rather than a setting on this one: its id is different, so a score for two
   * hands is kept apart from the one for the melody alone, and its notes are both hands together.
   */
  both?: Song;
  /**
   * Set on the two-hand song only: the right hand's staff, then the left's. A song without it is
   * one staff, in {@link Song.clef}.
   */
  staves?: readonly Staff[];
}

export interface SongSpec {
  id: string;
  title: string;
  credit: string;
  lead: string;
  difficulty: number;
  /** MML carries no time signature, so the beats of a bar are named here. */
  beatsPerBar: number;
  clef?: ClefName;
  mml: string;
  /**
   * The left hand, for two-hand mode, drawn on a staff in the bass clef under the melody.
   *
   * Written like {@link SongSpec.mml}, with the same bar lines: the two are read as parts of one
   * song, so a left hand a beat longer or with a bar line out of step fails the build. It can have
   * parts of its own, separated by `,`, for chords. Leave the tempo off, or write the melody's.
   */
  left?: string;
  custom?: boolean;
}

/** The suffix that keeps a song's two-hand version and its records apart from the melody's. */
const BOTH_SUFFIX = ":both";

/**
 * How many notes one melody may hold.
 *
 * Every song on this list is well under a tenth of it. The cap is here because a melody can now
 * come from a URL, and a stranger's link should not be able to hand the page more music than it
 * can draw.
 */
const MAX_NOTES = 2_000;

/**
 * Turns one written entry into the song the game plays.
 *
 * Every check the melody has to pass lives here, so the list below and a melody someone wrote into
 * a URL are held to exactly the same rules — the difference is only who sees the message when one
 * fails: the build, or the person writing it.
 *
 * @throws When the melody cannot be read, cannot be written, or will not fit the keyboard
 */
export function song(spec: SongSpec): Song {
  const { mml, left, clef = "treble", ...rest } = spec;
  const { notes, bars, bpm } = readMml(mml, spec.beatsPerBar);
  checkCount(notes);
  const { lowest, highest } = rangeOf(notes);

  // The keyboard is one fixed width for every song, so a song too wide for it
  // has to be caught here — at import, which means at build — rather than
  // narrowing the keys for everyone else. A link's melody with a left hand is
  // the one exception: it can still be played with two hands, where there is
  // no keyboard on screen to fit.
  const twoHandsOnly = spec.custom === true && left !== undefined &&
    whiteKeysNeeded(lowest, highest) > WHITE_KEYS;
  if (!twoHandsOnly) keyRange(lowest, highest);

  const melody: Song = {
    ...rest,
    clef,
    bpm,
    notes,
    rests: silences(notes, spec.beatsPerBar, bars),
    bars,
    lowest,
    highest,
    ...(twoHandsOnly ? { twoHandsOnly } : {}),
  };
  if (left === undefined) return melody;
  return { ...melody, both: twoHands(melody, mml, left) };
}

/**
 * The two-hand version of a song: its melody on one staff and the left hand on another.
 *
 * Both hands are read as one piece of MML, so they are held to each other's bar lines, length and
 * tempo by the same checks that hold the parts of a chord together. There is no keyboard on screen
 * in this mode — it is played on a MIDI keyboard — so the left hand has no range to fit.
 */
function twoHands(melody: Song, mml: string, left: string): Song {
  const { beatsPerBar } = melody;
  const rightParts = readMml(mml, beatsPerBar).voices.length;
  // On a line of its own, so a comment at the end of the melody cannot swallow the left hand.
  const both = readMml(`${mml}\n,${left}`, beatsPerBar);
  if (both.bars !== melody.bars) {
    throw new Error(
      `左手が${both.bars}小節、右手が${melody.bars}小節です。同じ長さにしてください。`,
    );
  }

  const leftNotes = inOrder(both.voices.slice(rightParts).flat());
  if (leftNotes.length === 0) {
    throw new Error("左手に音符がひとつもありません。");
  }
  checkCount(both.notes);

  const staff = (clef: ClefName, notes: Note[]): Staff => ({
    clef,
    notes,
    rests: silences(notes, beatsPerBar, melody.bars),
    ...rangeOf(notes),
  });

  return {
    ...melody,
    id: melody.id + BOTH_SUFFIX,
    notes: both.notes,
    ...rangeOf(both.notes),
    staves: [
      staff(melody.clef, [...melody.notes]),
      staff("bass", leftNotes),
    ],
  };
}

function checkCount(notes: readonly Note[]): void {
  if (notes.length === 0) throw new Error("音符がひとつもありません。");
  if (notes.length > MAX_NOTES) {
    throw new Error(
      `音符が${notes.length}個あります。${MAX_NOTES}個までです。`,
    );
  }
}

function rangeOf(notes: readonly Note[]): { lowest: number; highest: number } {
  const pitches = notes.map((note) => note.midi);
  return { lowest: Math.min(...pitches), highest: Math.max(...pitches) };
}

export const SONGS: readonly Song[] = [
  song({
    id: "tulip",
    title: "さいた さいた",
    credit: "チューリップ／近藤宮子 作詞・井上武士 作曲",
    lead: "ドレミだけで始まる、いちばんやさしい一曲。",
    difficulty: 1,
    beatsPerBar: 4,
    mml: `
      t104 l4 o4 | c d e2 | c d e2 | g e d c | d e d2
      | c d e2 | c d e2 | g e d c | d e c2
      | g g e g | a a g2 | e e d d | c1
    `,
  }),
  song({
    id: "chocho",
    title: "ちょうちょう",
    credit: "ドイツ民謡／野村秋足ほか 作詞",
    lead: "ソから下りてくる。ならんだ音をそのまま読む練習に。",
    difficulty: 1,
    beatsPerBar: 4,
    // As the Japanese song is sung, which repeats its second line to end on ミ. The German
    // original holds some of these notes as half notes instead, and ends on ド.
    mml: `
      t108 l4 o4 | g e e2 | f d d2 | c d e f | g g g2
      | g e e e | f d d d | c e g g | e e e2
      | d d d d | d e f2 | e e e e | e f g2
      | g e e e | f d d d | c e g g | e e e2
    `,
  }),
  song({
    id: "kaeru",
    title: "かえるのうた",
    credit: "ドイツ民謡／岡本敏明 訳詞",
    lead: "ドから順に上って、また下りる。休符のあいだも数える。",
    difficulty: 1,
    beatsPerBar: 4,
    mml: `
      t120 l4 o4 | c d e f | e d c2 | e f g a | g f e2
      | c r c r | c r c r | l8 c c d d e e f f | l4 e d c2
    `,
  }),
  song({
    id: "mary",
    title: "メリーさんのひつじ",
    credit: "アメリカ民謡（Mary Had a Little Lamb）",
    lead: "付点から入る、ミレドの行き来。",
    difficulty: 1,
    beatsPerBar: 4,
    mml: `
      t120 l4 o4 | e. d8 c d | e e e2 | d d d2 | e g g2
      | e. d8 c d | e e e e | d d e d | c1
    `,
  }),
  song({
    id: "kirakira",
    title: "きらきら星",
    credit: "フランス民謡（Ah! vous dirai-je, maman）",
    lead: "同じ音がふたつずつ。まずは高さだけを追えばいい。",
    difficulty: 1,
    beatsPerBar: 4,
    mml: `
      t112 l4 o4
      [ c c g g | a a g2 | f f e e | d d c2 ]1
      [ g g f f | e e d2 ]2
      c c g g | a a g2 | f f e e | d d c2
    `,
  }),
  song({
    id: "london",
    title: "ロンドン橋",
    credit: "イングランド民謡（London Bridge Is Falling Down）",
    lead: "2拍子。小節が短いので、小節線がすぐ次に来る。",
    difficulty: 2,
    beatsPerBar: 2,
    mml: `
      t120 l4 o4 | g8. a16 g8 f8 | e8 f8 g4 | d8 e8 f4 | e8 f8 g4
      | g8. a16 g8 f8 | e8 f8 g4 | d4 g4 | e8 c4.
    `,
  }),
  song({
    id: "saints",
    title: "聖者の行進",
    credit: "アメリカ民謡（When the Saints Go Marching In）",
    lead: "♩=180。休符から入る4音の出だしをそろえる。",
    difficulty: 2,
    beatsPerBar: 4,
    mml: `
      t180 l4 o4 r c e f | g1 | r c e f | g1
      | r c e f | g2 e2 | c2 e2 | d1
      | r e e d | c1 | e2 g2 | g f2.
      | r2 e f | g2 e2 | c2 d2 | c1
    `,
  }),
  song({
    id: "alps",
    title: "アルプス一万尺",
    credit: "アメリカ民謡（Yankee Doodle）",
    lead: "下のシまで下りる。加線の下に慣れる一曲。",
    difficulty: 2,
    beatsPerBar: 4,
    mml: `
      t132 l4 o4 | c c d e | c e d2 | c c d e | c2 <b2
      | >c c d e | f e d c | <b g a b | >c2 c2
    `,
  }),
  song({
    id: "birthday",
    title: "ハッピーバースデー",
    credit: "M. J. ヒル 作曲",
    lead: "3拍子。1拍の弱起から入り、ソからソまで1オクターブ動く。",
    difficulty: 2,
    beatsPerBar: 3,
    mml: `
      t112 l4 o4 g8. g16 | a g >c | <b2 g8. g16 | a g >d
      | c2 <g8. g16 | >g e c | <b a >f8. f16 | e c d | c2.
    `,
  }),
  song({
    id: "susanna",
    title: "オー・スザンナ",
    credit: "S. C. フォスター 作曲",
    lead: "弱起で入る。後半4小節がコーラス。",
    difficulty: 2,
    beatsPerBar: 4,
    mml: `
      t132 l4 o4 c8 d8 | e g g. a8 | g e c. d8 | e e d c | d2. c8 d8
      | e g g. a8 | g e c. d8 | e e d d | c2. r4
      | f f a. a8 | g g e. c8 | c d e e | d2 c2
    `,
  }),
  song({
    id: "sakura",
    title: "さくら さくら",
    credit: "日本古謡",
    lead: "都節の音階。加線の下のシまで下りて、最後は全音符でしめる。",
    difficulty: 2,
    beatsPerBar: 4,
    mml: `
      t72 l4 o4 | a a b2 | a a b2
      | a b >c <b | a b8 a8 f2
      | e c e f | e e8 c8 <b2
      | >a b >c <b | a b8 a8 f2
      | e c e f | e e8 c8 <b2
      | >a a b2 | a a b2
      | e f b8 a8 f | e1
    `,
  }),
  song({
    id: "joy",
    title: "喜びの歌",
    credit: "L. v. ベートーヴェン 作曲（交響曲第9番より）",
    lead: "となりの音へ一歩ずつ。12小節めだけ、加線の下のソへ跳ぶ。",
    difficulty: 2,
    beatsPerBar: 4,
    // The theme as it is sung, moved from D major to C so the hands stay on the white keys.
    // The orchestra enters the last line a beat early, tied over the bar; the sung version
    // waits for the downbeat, and so does this.
    mml: `
      t120 l4 o4 | e e f g | g f e d | c c d e | e. d8 d2
      | e e f g | g f e d | c c d e | d. c8 c2
      | d d e c | d e8 f8 e c | d e8 f8 e d | c d <g2
      | >e e f g | g f e d | c c d e | d. c8 c2
    `,
  }),
  song({
    id: "jingle",
    title: "ジングルベル",
    credit: "J. L. ピアポント 作曲",
    lead: "♩=144。八分音符がはねるところが2か所ある。",
    difficulty: 2,
    beatsPerBar: 4,
    mml: `
      t144 l4 o4 | e e e2 | e e e2 | e g c. d8 | e1
      | f f f f | f e e e8 e8 | e d d e | d2 g2
      | e e e2 | e e e2 | e g c. d8 | e1
      | f f f f | f e e e8 e8 | g g f d | c1
    `,
  }),
  song({
    id: "neko",
    title: "ねこふんじゃった",
    credit: "作曲者不詳（ヨーロッパの伝承曲）",
    lead:
      "黒鍵ばかりの和音。二声で書いてあるので、二つの音が同時に降ってくる。",
    difficulty: 3,
    beatsPerBar: 4,
    // Two parts, which is what makes the thirds and sixths of the right hand. The 20th and 24th
    // bars are the one place the right hand rests for a whole bar; the left hand's answer is
    // written into the upper part there, so the game does not stop for a bar and a third.
    //
    // The printed score writes the opening eight bars out a third time after this, before the
    // ending. Played straight through that reads as the song starting over, so it is left out and
    // the ending follows the 24th bar.
    mml: `
      t180 l4 o4 | r2. e-8 d-8
      | [ r4 g-4 g-4 e-8 d-8 |]2 r4 g-4 r4 g-4
      | [ r4 f4 f4 e-8 d-8 |]3 r4 f4 r4 f4
      | [ r4 g-4 g-4 e-8 d-8 |]3 r4 g-4 r4 g-4
      | [ r4 f4 f4 e-8 d-8 |]3 r4 f4 r4 f4
      | r4 g-4 g-4 e-8 d-8 | [ r4 g-4 r4 g-4 |]2 o3 g-4 f4 g-4 g4
      | o4 r4 f4 f4 e-8 d-8 | [ r4 f4 r4 f4 |]2 o3 a-4 g4 a-4 a4
      | o4 r4 g-4 g-4 r4 | g-4 d-8 d-8 d4 d-4 | r4 f4 g-4 r4 |
      ,
      l4 o3 | r1
      | [ r4 b-4 b-4 r4 |]2 r4 b-4 r4 b-4
      | o4 [ r4 c-4 c-4 r4 |]3 r4 c-4 r4 c-4
      | o3 [ r4 b-4 b-4 r4 |]3 r4 b-4 r4 b-4
      | o4 [ r4 c-4 c-4 r4 |]3 r4 c-4 r4 c-4
      | o3 r4 b-4 b-4 r4 | [ r4 b-4 r4 b-4 |]2 r1
      | o4 r4 c-4 c-4 r4 | [ r4 c-4 r4 c-4 |]2 r1
      | o3 r4 b-4 b-4 r4 | b-4 r2. | r4 o4 c-4 o3 b-4 r4 |
    `,
  }),
];

/** The songs that have a left hand written for them, as their two-hand versions. */
export const BOTH_SONGS: readonly Song[] = SONGS.flatMap((one) =>
  one.both === undefined ? [] : [one.both]
);

/** Looks a song up by id, falling back to the first one. */
export function songById(id: string): Song {
  return SONGS.find((song) => song.id === id) ?? SONGS[0];
}
