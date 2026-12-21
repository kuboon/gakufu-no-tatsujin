/**
 * The game: pick a song, then play it.
 *
 * This is the only island on the page, and it re-renders exactly three times a song — once per
 * screen. While a song is playing the staff belongs to a canvas and the keys light up through their
 * own class list, so the frame loop never touches the component tree.
 */

import { on, ref } from "@remix-run/ui";
import type { Handle, RemixNode } from "@remix-run/ui";
import { island } from "@kuboon/remix-ssg/client";

import {
  achievement,
  ACHIEVEMENTS,
  earned,
  NO_PROGRESS,
  type Progress,
  readProgress,
  recordProgress,
} from "./achievements.ts";
import { Tones } from "./audio.ts";
import { buildCustom, readSearch, searchFor } from "./custom.ts";
import { GAME_PAGE, report, type Reported } from "./gamecenter.ts";
import {
  keyboardLayout,
  type KeyCap,
  keyRange,
  typingMap,
} from "./keyboard.ts";
import { listenMidi, midiSupported } from "./midi.ts";
import { glowColor, keyColor, noteColor, solfa } from "./music.ts";
import { type Song, SONGS } from "./songs.ts";
import type { Hand, Result } from "./session.ts";
import { Session } from "./session.ts";

type Phase = "select" | "play" | "result";

/**
 * How the songs are played. 練習 has the helpers — the demo player and the wait — and lets the
 * staff be dragged through the song, and says nothing about how well anything was hit. チャレンジ
 * is the song played straight, judged and scored, which is what the records are made of.
 */
type Mode = "practice" | "challenge";

/** Where this device remembers which of the two was picked last. */
const MODE_KEY = "gakufu:mode";

/** The white keys of one octave — the colour legend on the song list. */
const LEGEND = [60, 62, 64, 65, 67, 69, 71];

/**
 * What marks an `<a>` as leaving this page for another document.
 *
 * The client runtime would otherwise treat a same-site link as a navigation to handle itself, and
 * this site is a set of separately built pages rather than one app. Not in the JSX prop types,
 * which is why it is spread rather than written.
 *
 * The href beside it is always absolute, built from the deploy prefix the page hands down. A
 * relative one would resolve against wherever the game happens to be served from, and the game is
 * served at the prefix itself — with a trailing slash on the published site, without one on a PR
 * preview — so the same link would mean two different pages.
 */
const DOCUMENT_LINK = { "rmx-document": "" } as Record<string, string>;

/** Elements that lock the screen to landscape, where the browser lets a page ask. */
interface OrientationLock {
  lock?: (orientation: string) => Promise<void>;
}

export const Game = island(
  "game",
  "Game",
  function Game(handle: Handle<{ base: string }>) {
    const tones = new Tones();

    let phase: Phase = "select";
    let song: Song = SONGS[0];
    let result: Result | null = null;
    let session: Session | null = null;
    // 練習 until this device says otherwise: a first visit should find the helpers within reach.
    let mode: Mode = "practice";
    let auto = false;
    // Practice mode, which holds the music at each note until its key is played. Kept between
    // songs, like the demo player, so a child who needs it does not have to ask for it each time.
    let wait = false;
    // Which hand plays a song drawn on two staves. Picked on the song's card, and in 練習 swapped
    // from above the staves; with one hand, the other is played for the player. Carried on to the
    // next song by つぎの曲, so a hand being learned stays chosen.
    let hand: Hand = "both";
    let reported: Reported | null = null;
    // Whether the run on screen beat this device's record for that song.
    let beatBest = false;
    // What this device remembers, once there is a browser to ask. The page is
    // built ahead of time, so the first render has to be the blank one every
    // visitor's HTML carries; the real record arrives a beat later.
    let progress: Progress | null = null;
    // The melody this page's own URL carries, if it carries one, and why it
    // could not be read if it could not. Both wait for a browser: there is no
    // query string at build time, and a card that appeared out of nowhere
    // would disagree with the HTML every visitor is served.
    let custom: Song | null = null;
    let customError: string | null = null;
    // The query string that carries that melody, readable or not, so the editor link can open the
    // editor with it already written in. Empty when the URL carries no melody.
    let customSearch = "";
    // How far the player has got with a MIDI keyboard, if they asked for one.
    // "unknown" until there is a browser to ask, for the same reason the record
    // above is: the page is built ahead of time, and whether Web MIDI exists is
    // not something the build can answer.
    let midi:
      | "unknown"
      | "unsupported"
      | "off"
      | "asking"
      | "on"
      | "refused" = "unknown";
    let instruments: readonly string[] = [];

    // Held sideways is the only way to play, so a portrait phone stops the clock rather than
    // running the song out behind the notice.
    if (typeof globalThis.matchMedia === "function") {
      const portrait = globalThis.matchMedia("(orientation: portrait)");
      portrait.addEventListener(
        "change",
        (event) => session?.setPaused(event.matches),
        { signal: handle.signal },
      );
    }

    /**
     * Reads what only a browser can answer, the first time this runs in one.
     *
     * The stored record, and whether this browser has Web MIDI at all. Both
     * have to wait for the page to be live: rendering either on the first pass
     * would disagree with the HTML the build wrote, which is a hydration
     * mismatch rather than a difference of opinion.
     */
    function readDevice(): void {
      if (progress !== null) return;
      progress = readProgress();
      midi = midiSupported() ? "off" : "unsupported";
      mode = readMode();

      const spec = readSearch(globalThis.location?.search ?? "");
      if (spec !== null) {
        customSearch = searchFor(spec);
        const built = buildCustom(spec);
        if ("song" in built) custom = built.song;
        else customError = built.error;
      }
      void handle.update();
    }

    /**
     * Connects a MIDI keyboard, on the press of the button that offers it.
     *
     * Asked for rather than assumed: the browser answers with a permission
     * prompt, and one that appears unbidden on a game's front page is a good
     * way to be refused for good. The notes go to whichever song is playing
     * when they arrive, so this outlives any one play-through.
     */
    async function connectMidi(): Promise<void> {
      if (midi === "asking" || midi === "on") return;
      midi = "asking";
      void handle.update();

      const granted = await listenMidi({
        press: (note) => session?.press(note),
        release: (note) => session?.release(note),
        devices: (names) => {
          instruments = names;
          void handle.update();
        },
      }, handle.signal);

      midi = granted ? "on" : "refused";
      void handle.update();
    }

    /** Whether the song on screen is drawn on two staves, with no keyboard under them. */
    function twoStaves(): boolean {
      return (song.staves?.length ?? 1) > 1;
    }

    function keys(): KeyCap[] {
      const { from, to } = keyRange(song.lowest, song.highest);
      return keyboardLayout(from, to);
    }

    function play(chosen: Song, chosenHand: Hand = "both"): void {
      song = chosen;
      hand = chosenHand;
      // The audio clock can only be started from a gesture, and this is one.
      void tones.unlock();
      session?.stop();
      const practice = mode === "practice";
      session = new Session({ song, tones, onFinish: finish, practice });
      // The helpers stay switched on between songs, but only 練習 has them.
      session.auto = practice && auto;
      session.wait = practice && wait;
      session.hand = practice ? hand : "both";
      result = null;
      reported = null;
      phase = "play";
      void handle.update();
    }

    function finish(finished: Result): void {
      // Read before anything is written: whether this is a personal best is a
      // question about the record that stood when the song started.
      const before = progress ?? readProgress();
      beatBest = !finished.practice && !finished.usedAuto &&
        !finished.usedWait &&
        finished.song.custom !== true &&
        finished.score > (before.bests[finished.song.id] ?? 0);
      result = finished;
      session = null;
      phase = "result";
      reported = null;
      void handle.update();
      void award(finished, before);
    }

    /**
     * Reports what the play-through earned, then shows what came back.
     *
     * The screen is already up by the time this runs: reaching the hub can
     * take a moment, and the score should not wait on it.
     */
    async function award(finished: Result, before: Progress): Promise<void> {
      const won = earned(finished, before);
      progress = recordProgress(finished, before, won);
      if (won.length === 0) return;

      const answer = await report(won);
      // A slow answer must not land on a screen that has moved on.
      if (result !== finished) return;
      reported = answer;
      void handle.update();
    }

    function quit(): void {
      session?.stop();
      session = null;
      phase = "select";
      void handle.update();
    }

    /**
     * Plays a song on two staves, with a MIDI keyboard: the only way two hands, or the left hand,
     * can be played, since there is no keyboard on screen for them.
     *
     * Asks for the MIDI keyboard first if it is not connected yet, and starts the song only once it
     * is, so the count-in does not run out behind the browser's permission prompt.
     */
    async function playWithMidi(chosen: Song, which: Hand): Promise<void> {
      // The audio clock has to start inside the press itself, before anything is awaited.
      void tones.unlock();
      if (midi !== "on") await connectMidi();
      if (midi !== "on") return;
      play(chosen, which);
    }

    /**
     * The demo player and the wait, each turning the other off.
     *
     * With both on, the demo player plays each note before the wait can stop for it, so the wait
     * does nothing — and a lit button that does nothing reads as a broken one.
     */
    function toggleAuto(): void {
      auto = !auto;
      if (auto) wait = false;
      applyHelpers();
    }

    function toggleWait(): void {
      wait = !wait;
      if (wait) auto = false;
      applyHelpers();
    }

    function applyHelpers(): void {
      if (session !== null) {
        session.auto = auto;
        session.wait = wait;
      }
      void handle.update();
    }

    function chooseHand(chosen: Hand): void {
      hand = chosen;
      if (session !== null) session.hand = hand;
      void handle.update();
    }

    function chooseMode(chosen: Mode): void {
      if (mode === chosen) return;
      mode = chosen;
      try {
        localStorage.setItem(MODE_KEY, mode);
      } catch {
        // Only a convenience: the next visit starts in 練習 instead.
      }
      void handle.update();
    }

    async function goFullscreen(): Promise<void> {
      try {
        if (document.fullscreenElement === null) {
          await document.documentElement.requestFullscreen();
          await orientation()?.lock?.("landscape");
        } else {
          await document.exitFullscreen();
        }
      } catch {
        // Some browsers only allow this from within a fullscreen gesture, or not at all. The
        // rotate notice covers that case anyway.
      }
    }

    function orientation(): OrientationLock | undefined {
      return globalThis.screen?.orientation as OrientationLock | undefined;
    }

    /** Starts the frame loop, and lets a computer keyboard stand in for the touch one. */
    function attachStage(node: Element, signal: AbortSignal): void {
      const current = session;
      if (current === null) return;
      current.attach([...node.querySelectorAll("canvas")], signal);
      if (current.practice) attachSwipe(node as HTMLElement, current, signal);

      // Two hands are played on MIDI only: there is no keyboard on screen for typing to stand in
      // for, and two hands' worth of keys would not fit on the letters anyway.
      const typed = twoStaves() ? new Map<string, number>() : typingMap(keys());
      globalThis.addEventListener("keydown", (event) => {
        if (event.repeat || event.metaKey || event.ctrlKey) return;
        if (event.key === "Escape") {
          quit();
          return;
        }
        const midi = typed.get(event.key.toLowerCase());
        if (midi !== undefined) {
          event.preventDefault();
          current.press(midi);
        }
      }, { signal });

      globalThis.addEventListener("keyup", (event) => {
        const midi = typed.get(event.key.toLowerCase());
        if (midi !== undefined) current.release(midi);
      }, { signal });
    }

    /**
     * Lets a finger drag the staff through the song, in 練習.
     *
     * Pointer events rather than touch ones, so a mouse drags it too. The pointer is captured, so a
     * finger that slides off the staff and onto the keys still drags rather than playing them.
     */
    function attachSwipe(
      node: HTMLElement,
      current: Session,
      signal: AbortSignal,
    ): void {
      let dragging: number | null = null;
      node.addEventListener("pointerdown", (event) => {
        if (dragging !== null || event.button !== 0) return;
        dragging = event.pointerId;
        node.setPointerCapture(event.pointerId);
        current.beginSeek(event.clientX);
      }, { signal });
      node.addEventListener("pointermove", (event) => {
        if (event.pointerId === dragging) current.moveSeek(event.clientX);
      }, { signal });
      const end = (event: PointerEvent) => {
        if (event.pointerId !== dragging) return;
        dragging = null;
        current.endSeek();
      };
      node.addEventListener("pointerup", end, { signal });
      node.addEventListener("pointercancel", end, { signal });
    }

    /** The choice between 練習 and チャレンジ, as two halves of one switch. */
    function modeSwitch(): RemixNode {
      const choices: [Mode, string, string][] = [
        [
          "practice",
          "練習",
          "まってね・おてほんが使えて、楽譜をゆびで うごかせます。点数は出ません",
        ],
        [
          "challenge",
          "チャレンジ",
          "おたすけなしで弾いて、点数と記録をのこします",
        ],
      ];
      return (
        <div class="modes" role="radiogroup" aria-label="あそびかた">
          {choices.map(([value, label, hint]) => (
            <button
              key={value}
              type="button"
              role="radio"
              class={mode === value ? "modes__choice is-on" : "modes__choice"}
              aria-checked={mode === value ? "true" : "false"}
              title={hint}
              mix={[on("click", () => chooseMode(value))]}
            >
              {label}
            </button>
          ))}
        </div>
      );
    }

    /**
     * Which hand plays, in 練習 on two staves: both, or one while the other is played for them.
     *
     * Above the staves while such a song plays, so a hand can be swapped in the middle of the song
     * without starting over. The first choice is made on the song's card.
     */
    function handSwitch(): RemixNode {
      if (session === null || !session.practice || session.staves < 2) {
        return null;
      }
      const choices: [Hand, string, string][] = [
        ["both", "両手", "両手で弾きます"],
        ["right", "右手", "右手だけ弾きます。左手は自動で鳴ります"],
        ["left", "左手", "左手だけ弾きます。右手は自動で鳴ります"],
      ];
      return (
        <div class="modes" role="radiogroup" aria-label="ひく手">
          {choices.map(([value, label, hint]) => (
            <button
              key={value}
              type="button"
              role="radio"
              class={hand === value ? "modes__choice is-on" : "modes__choice"}
              aria-checked={hand === value ? "true" : "false"}
              title={hint}
              mix={[on("click", () => chooseHand(value))]}
            >
              {label}
            </button>
          ))}
        </div>
      );
    }

    function autoButton(): RemixNode {
      if (mode !== "practice") return null;
      return (
        <button
          type="button"
          class={auto ? "toggle is-on" : "toggle"}
          aria-pressed={auto ? "true" : "false"}
          mix={[on("click", toggleAuto)]}
        >
          おてほん
        </button>
      );
    }

    function waitButton(): RemixNode {
      if (mode !== "practice") return null;
      return (
        <button
          type="button"
          class={wait ? "toggle is-on" : "toggle"}
          aria-pressed={wait ? "true" : "false"}
          title="正しい鍵をおすまで、音符が判定線で まっています"
          mix={[on("click", toggleWait)]}
        >
          まってね
        </button>
      );
    }

    /**
     * The MIDI keyboard's one control, and everything it has to say.
     *
     * Absent where the browser has no Web MIDI — Safari never shipped it —
     * because a button that cannot work is worse than no button.
     */
    function midiButton(): RemixNode {
      if (midi === "unknown" || midi === "unsupported") return null;

      const label = midi === "on"
        ? (instruments.length > 0 ? instruments[0] : "つないでください")
        : midi === "asking"
        ? "きいています…"
        : midi === "refused"
        ? "ゆるされませんでした"
        : "MIDIキーボード";

      return (
        <button
          type="button"
          class={midi === "on" && instruments.length > 0
            ? "toggle is-on"
            : "toggle"}
          aria-pressed={midi === "on" ? "true" : "false"}
          disabled={midi === "asking" || midi === "on"}
          title={midi === "on" && instruments.length > 1
            ? instruments.join("、")
            : undefined}
          mix={[on("click", () => void connectMidi())]}
        >
          {label}
        </button>
      );
    }

    function fullscreenButton(): RemixNode {
      return (
        <button
          type="button"
          class="toggle"
          mix={[on("click", () => void goFullscreen())]}
        >
          全画面
        </button>
      );
    }

    /**
     * The song list.
     *
     * The grid fills the width rather than fixing a column count: there are
     * three songs today and there will be more, and the list is meant to grow
     * downwards into a scroll rather than squeeze.
     */
    function selectScreen(): RemixNode {
      const record = progress ?? NO_PROGRESS;

      return (
        <section class="select">
          <header class="select__head">
            <div>
              <div class="select__titlerow">
                <h1 class="select__title">楽譜の達人</h1>
                {modeSwitch()}
              </div>
              <p class="select__lead">
                音の高さは色。流れてくる音符と同じ色の鍵をおす。
              </p>
            </div>
            <div class="legend">
              <span class="legend__label">音と色</span>
              <span class="legend__keys">
                {LEGEND.map((midi) => (
                  <span
                    key={midi}
                    class="legend__key"
                    style={`--face:${noteColor(midi)}`}
                  >
                    {solfa(midi)}
                  </span>
                ))}
              </span>
            </div>
          </header>

          <div class="select__body">
            <ul class="songs" mix={[ref(readDevice)]}>
              {customCard()}
              {SONGS.map((choice) => (
                <li key={choice.id}>
                  {withHands(choice)
                    ? handsCard(choice, record)
                    : plainCard(choice, record)}
                </li>
              ))}
            </ul>
            <div class="select__fade" aria-hidden="true"></div>
          </div>

          <footer class="select__foot">
            <div class="select__side">
              {waitButton()}
              {autoButton()}
              {midiButton()}
              <a
                class="toggle"
                href={`${handle.props.base}/make${customSearch}`}
                {...DOCUMENT_LINK}
              >
                {customSearch === "" ? "曲をつくる" : "この曲を編集"}
              </a>
              <span class="select__hint">
                {mode === "practice"
                  ? "練習では 楽譜をゆびで うごかせます"
                  : "スマホは横向き・パソコンは A〜L キーでも弾けます"}
              </span>
            </div>
            <div class="select__side">
              <a
                class="toggle is-award"
                href={GAME_PAGE}
                target="_blank"
                rel="noopener"
              >
                実績
                <span class="toggle__count">
                  {record.awards.length} / {ACHIEVEMENTS.length}
                </span>
              </a>
              {fullscreenButton()}
            </div>
          </footer>
        </section>
      );
    }

    /**
     * The card for the melody this page's URL carried, at the top of the list.
     *
     * Present only when there is one, which is why it is a card rather than a
     * screen of its own: a link hands someone a melody, and the rest of the
     * list is still there to play afterwards. A link that cannot be read shows
     * the reason and a way into the editor with the same notation loaded, so
     * the fix is one page away.
     *
     * A link that carries a left hand gets the same hand buttons as any song
     * with one. A melody too wide for the keys on screen can only be played
     * with two hands, so where there is no MIDI to play it on, the card says so
     * rather than vanishing, and whoever opened the link knows where it went.
     */
    function customCard(): RemixNode {
      if (customError !== null) {
        return (
          <li key="custom" class="songs__custom">
            <div class="song song--broken">
              <span class="song__head">
                <span class="song__title">URLの楽譜が読めません</span>
              </span>
              <span class="song__credit">{customError}</span>
              <span class="song__spacer"></span>
              <a
                class="song__state"
                href={`${handle.props.base}/make${
                  globalThis.location?.search ?? ""
                }`}
                {...DOCUMENT_LINK}
              >
                なおす
              </a>
            </div>
          </li>
        );
      }

      const mine = custom;
      if (mine === null) return null;

      if (withHands(mine)) {
        return (
          <li key="custom" class="songs__custom">
            {handsCard(mine, null)}
          </li>
        );
      }

      if (mine.twoHandsOnly === true) {
        return (
          <li key="custom" class="songs__custom">
            <div class="song song--broken">
              <span class="song__head">
                <span class="song__title">{mine.title}</span>
                <span class="song__badge">URLの曲</span>
              </span>
              <span class="song__credit">
                鍵盤におさまらない曲です。MIDIキーボードをつなげるブラウザで、両手で弾いてください。
              </span>
            </div>
          </li>
        );
      }

      return (
        <li key="custom" class="songs__custom">
          <button
            type="button"
            class="song song--custom"
            title={mine.lead}
            mix={[on("click", () => play(mine))]}
          >
            <span class="song__head">
              <span class="song__title">{mine.title}</span>
              <span class="song__badge">URLの曲</span>
            </span>
            <span class="song__credit">
              {mine.bars}小節・♩={mine.bpm}
            </span>
            <span class="song__colors">
              {scaleOf(mine).map((midi) => (
                <span
                  key={midi}
                  class="dot"
                  style={`background:${noteColor(midi)}`}
                  title={solfa(midi)}
                >
                </span>
              ))}
            </span>
            <span class="song__spacer"></span>
            <span class="song__state">
              <span aria-hidden="true">▷</span>
              記録はのこりません
            </span>
          </button>
        </li>
      );
    }

    /** The card of a song played one way only: the melody, on the keys on screen. */
    function plainCard(choice: Song, record: Progress): RemixNode {
      return (
        <button
          type="button"
          class="song"
          title={choice.lead}
          mix={[on("click", () => play(choice))]}
        >
          <span class="song__head">
            <span class="song__title">{choice.title}</span>
            <span class="song__stars">
              {stars(choice.difficulty)}
            </span>
          </span>
          <span class="song__credit">
            {choice.bars}小節・{choice.credit}
          </span>
          <span class="song__colors">
            {scaleOf(choice).map((midi) => (
              <span
                key={midi}
                class="dot"
                style={`background:${noteColor(midi)}`}
                title={solfa(midi)}
              >
              </span>
            ))}
          </span>
          <span class="song__spacer"></span>
          {songState(choice, record)}
        </button>
      );
    }

    /**
     * Whether a song's card offers a choice of hands: it has a left hand written for it, and the
     * browser has Web MIDI to play two staves on. Without MIDI, the card plays the melody alone.
     */
    function withHands(choice: Song): boolean {
      return choice.both !== undefined && midi !== "unknown" &&
        midi !== "unsupported";
    }

    /**
     * The card of a song with a left hand: the song, and a button for each way to play it.
     *
     * 右手 is the melody alone on the keys on screen, as on any other card. 左手 and 両手 are the
     * two staves on a MIDI keyboard; 左手 plays the right hand for the player, so it is a 練習
     * thing, and チャレンジ leaves it out. A link's melody too wide for the keys has no 右手.
     *
     * @param record This device's record, or null for a link's melody, which keeps none
     */
    function handsCard(choice: Song, record: Progress | null): RemixNode {
      const two = choice.both;
      if (two === undefined) return null;
      const hands: [string, string, () => void][] = [];
      if (choice.twoHandsOnly !== true) {
        hands.push([
          "右手",
          "右手の旋律だけを、画面の鍵盤でも弾けます",
          () => play(choice),
        ]);
      }
      if (mode === "practice") {
        hands.push([
          "左手",
          "左手だけ弾きます。右手は自動で鳴ります。MIDIキーボードで弾きます",
          () => void playWithMidi(two, "left"),
        ]);
      }
      hands.push([
        "両手",
        "右手と左手の2段で弾きます。MIDIキーボードで弾きます",
        () => void playWithMidi(two, "both"),
      ]);

      const link = record === null;
      return (
        <div
          class={link ? "song song--hands song--custom" : "song song--hands"}
          title={choice.lead}
        >
          <span class="song__head">
            <span class="song__title">{choice.title}</span>
            {link
              ? <span class="song__badge">URLの曲</span>
              : <span class="song__stars">{stars(choice.difficulty)}</span>}
          </span>
          <span class="song__credit">
            {link
              ? `${choice.bars}小節・♩=${choice.bpm}`
              : `${choice.bars}小節・${choice.credit}`}
          </span>
          <span class="song__colors">
            {scaleOf(two).map((midi) => (
              <span
                key={midi}
                class="dot"
                style={`background:${noteColor(midi)}`}
                title={solfa(midi)}
              >
              </span>
            ))}
          </span>
          <span class="song__spacer"></span>
          <span class="song__foot">
            {record === null
              ? <span class="song__state">記録はのこりません</span>
              : songState(choice, record)}
            <span class="song__hands" role="group" aria-label="ひく手">
              {hands.map(([label, hint, start]) => (
                <button
                  key={label}
                  type="button"
                  class="song__hand"
                  title={hint}
                  mix={[on("click", start)]}
                >
                  {label}
                </button>
              ))}
            </span>
          </span>
        </div>
      );
    }

    /** The one line under a song card: never played, or cleared and the best score. */
    function songState(choice: Song, record: Progress): RemixNode {
      const best = record.bests[choice.id] ?? 0;
      if (!record.cleared.includes(choice.id)) {
        return (
          <span class="song__state">
            <span aria-hidden="true">▷</span>
            はじめて
          </span>
        );
      }
      return (
        <span class="song__state is-cleared">
          <span aria-hidden="true">✓</span>
          クリア
          {best > 0
            ? <span class="song__best">{best.toLocaleString("ja-JP")}</span>
            : null}
        </span>
      );
    }

    function playScreen(): RemixNode {
      const staves = session?.staves ?? 1;
      const classes = ["play"];
      if (staves > 1) classes.push("play--both");
      if (session?.practice === true) classes.push("play--practice");
      return (
        <section class={classes.join(" ")}>
          <div class="stage">
            <div class="stage__staves" mix={[ref(attachStage)]}>
              {Array.from(
                { length: staves },
                (_, index) => (
                  <canvas key={index} class="stage__canvas"></canvas>
                ),
              )}
            </div>
            <div class="stage__bar">
              {handSwitch()}
              {waitButton()}
              {autoButton()}
              <button
                type="button"
                class="stage__quit"
                aria-label="曲をえらぶ"
                mix={[on("click", quit)]}
              >
                ✕
              </button>
            </div>
          </div>
          {staves > 1 ? null : keyboard()}
        </section>
      );
    }

    function keyboard(): RemixNode {
      return (
        <div class="keyboard">
          {keys().map((key) => (
            <button
              key={key.midi}
              type="button"
              class={key.black ? "key key--black" : "key"}
              style={`left:${percent(key.left)};width:${
                percent(key.width)
              };--face:${keyColor(key.midi)};--cue:${
                noteColor(key.midi)
              };--glow:${glowColor(key.midi)}`}
              aria-label={solfa(key.midi)}
              mix={[
                ref((node, signal) =>
                  session?.bindKey(key.midi, node as HTMLElement, signal)
                ),
                on("pointerdown", (event) => {
                  event.preventDefault();
                  session?.press(key.midi);
                }),
                on("pointerup", () => session?.release(key.midi)),
                on("pointercancel", () => session?.release(key.midi)),
                on("pointerleave", () => session?.release(key.midi)),
              ]}
            >
              <span class="key__label">{solfa(key.midi)}</span>
            </button>
          ))}
        </div>
      );
    }

    /**
     * What the play-through earned.
     *
     * A chip per achievement, saying whether the hub has it. Whatever it could
     * not take is waiting in the SDK's queue, and one link at the end records
     * all of it — including anything left over from an earlier play. The link
     * is a link the player chooses to follow, never a window this page opens.
     */
    function awards(): RemixNode {
      if (reported === null || reported.results.length === 0) return null;
      const answer = reported;

      return (
        <div class="awards">
          <span class="awards__label">もらった実績</span>
          <ul class="awards__list">
            {answer.results.map((entry) => {
              const won = achievement(entry.key);
              if (won === undefined) return null;

              return (
                <li key={entry.key}>
                  <span
                    class={entry.recorded
                      ? "award__chip is-recorded"
                      : "award__chip is-waiting"}
                  >
                    <span class="award__title">{won.title}</span>
                    {won.points > 0
                      ? <span class="award__points">+{won.points}</span>
                      : null}
                  </span>
                </li>
              );
            })}
          </ul>
          {answer.claimUrl !== null
            ? (
              <a
                class="award__chip awards__claim"
                href={answer.claimUrl}
                target="_blank"
                rel="noopener"
              >
                実績を記録する
                <span class="award__points">{answer.pending}件</span>
              </a>
            )
            : null}
        </div>
      );
    }

    function resultScreen(): RemixNode {
      const summary = result;
      if (summary === null) return selectScreen();
      const next = nextSong(summary.song);
      // Two staves need the MIDI keyboard, which the next song may have to ask for again.
      const playNext = () => {
        if (next.staves === undefined) play(next);
        else void playWithMidi(next, summary.hand);
      };
      const actions = (
        <div class="result__actions">
          <button
            type="button"
            class="primary"
            mix={[on("click", playNext)]}
          >
            つぎの曲：{next.title}
          </button>
          <button
            type="button"
            class="toggle"
            mix={[on("click", () => play(summary.song, summary.hand))]}
          >
            もういちど
          </button>
          <button type="button" class="toggle" mix={[on("click", quit)]}>
            曲をえらぶ
          </button>
        </div>
      );

      // 練習 keeps no score, so its end has no rank and no counts: only where to go next.
      if (summary.practice) {
        return (
          <section class="result result--practice">
            <div class="result__main">
              <div>
                <span class="result__rank-label">れんしゅう</span>
                <h2 class="result__title">{summary.song.title}</h2>
                <p class="result__note">{verdict(summary)}</p>
              </div>
              {awards()}
              {actions}
            </div>
          </section>
        );
      }

      return (
        <section class="result">
          <div class="result__rank">
            <span class="result__rank-label">ランク</span>
            <span class="result__grade">{summary.rank}</span>
            <span class="result__score">
              <strong>{summary.score.toLocaleString("ja-JP")}</strong>
              <span>てん</span>
            </span>
            {beatBest ? <span class="result__best">自己ベスト更新</span> : null}
          </div>

          <div class="result__main">
            <div>
              <h2 class="result__title">{summary.song.title}</h2>
              <p class="result__note">{verdict(summary)}</p>
            </div>

            <ul class="result__stats">
              <li class="is-perfect">
                <span>バッチリ</span>
                <strong>{summary.perfect}</strong>
              </li>
              <li class="is-good">
                <span>ナイス</span>
                <strong>{summary.good}</strong>
              </li>
              <li class="is-miss">
                <span>ミス</span>
                <strong>{summary.miss}</strong>
              </li>
              <li>
                <span>最大コンボ</span>
                <strong>{summary.maxCombo}</strong>
              </li>
            </ul>

            {awards()}

            {actions}
          </div>
        </section>
      );
    }

    /** The notice a portrait phone gets instead of the game. */
    function rotateScreen(): RemixNode {
      return (
        <div class="rotate">
          <div class="rotate__brand">
            <p class="rotate__title">楽譜の達人</p>
            <div class="rotate__hues">
              {LEGEND.map((midi) => (
                <span
                  key={midi}
                  class="dot"
                  style={`background:${noteColor(midi)}`}
                >
                </span>
              ))}
            </div>
          </div>
          <div class="rotate__middle">
            <div class="rotate__phone" aria-hidden="true"></div>
            <div>
              <p class="rotate__text">画面を よこ向きに してね</p>
              <p class="rotate__sub">
                五線譜と鍵盤が よこ長の画面いっぱいに出ます
              </p>
            </div>
          </div>
          <p class="rotate__foot">えんそう中なら、そのまま まっています</p>
        </div>
      );
    }

    return () => (
      <div class="game">
        {phase === "select"
          ? selectScreen()
          : phase === "play"
          ? playScreen()
          : resultScreen()}
        {rotateScreen()}
      </div>
    );
  },
);

/** The pitches a song uses, low to high — the colours on its card. */
function scaleOf(song: Song): number[] {
  return [...new Set(song.notes.map((note) => note.midi))].sort((a, b) =>
    a - b
  );
}

/**
 * The song after this one on the list, wrapping round at the end, and the first one after a link's
 * melody. Two staves stay two staves where the next song has a left hand to fill the second.
 */
function nextSong(current: Song): Song {
  const index = SONGS.findIndex((song) =>
    song.id === current.id || song.both?.id === current.id
  );
  const next = SONGS[(index + 1) % SONGS.length] ?? current;
  return current.staves !== undefined && next.both !== undefined
    ? next.both
    : next;
}

/** One line on what the run was, so the four counts read as detail. */
function verdict(result: Result): string {
  if (result.practice) {
    if (result.usedAuto) return "おてほんを 最後まで ききました。";
    if (result.hand !== "both") {
      const played = result.hand === "right" ? "右手" : "左手";
      return `${played}を 最後まで 練習しました。つぎは もう片方か 両手で。`;
    }
    return "最後まで 練習しました。点数は チャレンジで。";
  }
  if (result.usedAuto) {
    return "おてほんで さいせいしました。じぶんで弾くと記録がのこります。";
  }
  if (result.usedWait) {
    return "まってねモードで 最後まで弾けました。つぎは まってね なしで。";
  }
  if (result.miss === 0 && result.good === 0) return "全部バッチリ。文句なし。";
  if (result.miss === 0) {
    return `ミスなし。全部バッチリまで、あと ${result.good}つ。`;
  }
  return `ひろえなかったのが ${result.miss}つ。あと すこし。`;
}

/** Which of 練習 and チャレンジ this device picked last, 練習 if it never picked. */
function readMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === "challenge"
      ? "challenge"
      : "practice";
  } catch {
    return "practice";
  }
}

function stars(difficulty: number): string {
  return "★".repeat(difficulty) + "☆".repeat(3 - difficulty);
}

function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(4)}%`;
}
