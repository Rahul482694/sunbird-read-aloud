// @description Reads a message aloud from its long-press menu
// @version 2.16.0
// @author Rahul482694
// @permissions hooks http gateway
// @platform android

// Read aloud
//
// Adds "Read aloud" to the long-press menu on a message, next to Copy and
// Create Thread. Tapping it speaks the message through Discord's own player
// view, so the sound comes out of the phone the same way a voice message does.
//
// One engine: the message plays inside Discord through Discord's own player.
// The first voice is Edge's Ava, fetched through the relay on his own site;
// then Google's translate voice; then soundoftext, for when Google throttles
// the phone's address (it did: HTTP 429); then the browser as a last resort.
//
// 2.16.0: reliability and latency fixes:
//   - cancelAsks() rejects waiting promises and clears inflight synchronously,
//     fixing the silent hang after Stop or tapping a new message.
//   - resting keys now use freeapi:<voice> consistently so one failing voice
//     never disables every other Edge voice, and startup warmup is skipped
//     when Ava is off or Hindi is selected (and never rests a voice on failure).
//   - manual reads prefetch pieces 1..3 alongside piece 0 to fill all four
//     relay slots immediately instead of waiting for piece 0 to finish first.
//   - auto-read skips coalescing for already cached or in-flight messages, and
//     calls nudge() directly when playback finishes instead of waiting 250 ms.
//   - Google keeps full 190-char first chunks, remembers "good" for 30 min,
//     and soundoftext polls every 300 ms instead of 600 ms.
//   - fixes final-try 5xx reporting, single retry on thrown network errors,
//     auto-read browser guard, per-piece errors, soundoftext cancellation,
//     map eviction (cachePath/speechMs), unload cleanup, ellipsis collapsing,
//     and dead code/setting description mismatches.
//
// 2.15.3: a stumble at the relay gets one quiet retry before the voice changes.
// The chain used to jump straight to Google's voice on any 5xx, so a single bad
// moment - a restart, a provider hiccup - was heard as the wrong voice, which is
// the thing he notices most. It now waits 900 ms and asks the relay once more;
// only a second failure moves on.
//
// 2.15.2: a relay that stumbles no longer takes Ava away for half an hour. Any
// failed answer from the relay used to rest the voice for the full 30 minutes,
// so one 502, one restart of his server, one slow provider call and every read
// for the next half hour came out in Google's voice. A 5xx or a network failure
// now rests it for a minute; only a real refusal (401/403) keeps the long rest.
//
// 2.15.1: a message that already fits in one piece stays in one piece. 2.15.0
// split anything over 90 characters into a short first piece and a remainder,
// which gave a 100-character message two calls and a join where one call was
// enough.
//
// 2.15.0: the first piece of a message is kept to 90 characters. The provider
// takes much longer on a long clip than on a short one: measured on the live
// relay, a 190-character line came back in 8.0 to 12.3 s, a 90-character one
// in 2.9 to 3.8 s, and a 45-character one in 3.0 to 5.7 s. The first word is
// what he waits for, so it is asked for in a short piece; the rest of the
// message keeps the longer size so there are fewer joins to hear.
//
// 2.14.0: four asks at once instead of three. Measured on the live relay, eight
// fresh pieces took 13.8 s three at a time and 9.7 s four at a time, every one
// of them a 200. Four is also exactly what the relay lets through to the voice
// service at once, so this uses the last slot and no more.
//
// 2.13.0 is his ask for proper logs: every source in the chain says which voice
// it was trying, what came back in words (refused with a status, throttled,
// timed out, network error, empty body, malformed reply), the host and path
// only (never the token or the message), how long it took, and what the chain
// did next. One line per attempt, and one line only for a failure that repeats.
//
// 2.12.0, from his note about the delay:
//   - the first piece of a read no longer waits behind prefetched pieces; a
//     press used to queue behind up to three relay requests of 2-5 s each.
//   - Google's "is it there" check is a HEAD now instead of downloading the
//     whole clip, which the player then downloaded a second time. Google still
//     answers 429 to a HEAD when it is throttling, so the fallback stays.
//
// 2.11.0 is the code review he sent, checked line by line:
//   - "auto" is no longer sent as a voice id. The provider answers 400 to it,
//     so on the default setting every English line fell through to Google.
//   - the relay is asked for a real voice, and Speed reaches it as a rate, so
//     Ava slows down too instead of only Google.
//   - a piece is cached by its text AND its voice AND its speed, so changing
//     the voice no longer replays the old one from the cache.
//   - a voice that refuses is remembered per voice, which is what the check
//     was reading all along.
//   - Stop and a channel change drop the requests still waiting for a slot.
//   - a long piece is cut at a sentence end, then a comma, then a space.
//   - the failure toast carries the real reason instead of a fixed sentence.
//   - SPEAK_PAGE, base64() and forget() are gone; nothing used them.
//
// 2.10.0 asks the relay for a piece's length (prep=1) instead of the piece
// itself: the clip is then downloaded once, by the player, instead of twice,
// and its exact length in milliseconds times the timer that moves the reader
// on. An older relay simply answers with the audio, which is handled too.
//
// 2.9.0 asks the relay for up to three pieces at the same moment, so a burst
// is prepared three times faster than when each clip waited for the one
// before it.
//
// Latency, which is most of what this version is about:
//   - a host that refuses is remembered, with an expiry, so a press does not
//     pay for the refusal again;
//   - a host known to work is used with no check at all: the player is mounted
//     on its URL straight away;
//   - the fallback synthesis starts at the same time as the check rather than
//     after it;
//   - the remaining pieces are all fetched at once, and every piece is cached
//     by its text, so a second press on the same message is instant.

(() => {
  // The mp3s end with about half a second of near-silence after the last word,
  // so the player is left running that long instead of being torn down on the
  // final "finished", which is what made the ending sound cut off.
  const TAIL_MS = 900;
  // How long past the spoken length the player is left alone, so a piece that
  // has to be made again still gets its chance to start.
  const COLD_MS = 3000;
  // A later piece is already made when it is mounted, so it needs only a small
  // margin past its spoken length.
  const PIECE_TAIL_MS = 1200;
  const AID = "read-aloud-player";

  // The voice relay: a small route on his own site. It asks freeapi.pro for the
  // mp3 and hands it back as a plain address, because the player accepts a data:
  // URI and then plays nothing.
  const RELAY = "http://176.100.37.77:30182/tts";
  const RELAY_TOKEN = "sbx7f2c9d41a8e63b5f0d2";

  // How long a refusal is honoured before that host is tried again.
  const REFUSED_MS = 30 * 60 * 1000;
  const GOOD_MS = 10 * 60 * 1000;
  const GOOGLE_GOOD_MS = 30 * 60 * 1000;
  // A server error or a dropped connection is not a refusal: the voice is
  // rested briefly, not for half an hour.
  const STUMBLE_MS = 60 * 1000;

  function restFor(status) {
    if (status === 401 || status === 403) return REFUSED_MS;
    if (!status || status >= 500) return STUMBLE_MS;
    return 5 * 60 * 1000;
  }
  const CACHE_LIMIT = 60;

  // Only the languages with a voice of their own behind them. English has
  // three, because Google speaks each with a different accent; Hindi has one
  // language and two voices, and the voices are in the Voice setting.
  const VOICES = [
    { value: "en", label: "English (US)" },
    { value: "en-GB", label: "English (UK)" },
    { value: "en-IN", label: "English (India)" },
    { value: "hi", label: "Hindi" },
  ];

  const SOT_VOICE = {
    en: "en-US",
    "en-GB": "en-GB",
    "en-IN": "en-US",
    hi: "hi-IN",
    bn: "bn-IN",
    es: "es-ES",
    fr: "fr-FR",
    de: "de-DE",
    ja: "ja-JP",
    ru: "ru-RU",
    pt: "pt-BR",
    id: "id-ID",
  };

  // freeapi.pro answers with Edge voices: they sound like a person rather than
  // the flat translate voice. It fails per voice, not per service, so the
  // plugin retries once and then remembers the voice that failed.
  const EDGE_VOICES = [
    { value: "auto", label: "Automatic (by language)" },
    { value: "voice-110", label: "Ava (English and Hindi)" },
    { value: "voice-112", label: "Brian (English)" },
    { value: "voice-115", label: "Emma (English)" },
    { value: "voice-119", label: "Jenny (English)" },
    { value: "voice-118", label: "Guy (English)" },
    { value: "voice-107", label: "Andrew (English)" },
    { value: "voice-166", label: "Swara (Hindi)" },
    { value: "voice-165", label: "Madhur (Hindi)" },
  ];

  const settings = phoenix.settings.define({
    autoRead: {
      type: "switch",
      title: "Read new messages in the channel I have open",
      description: "Only the channel on your screen. It follows you to another server, stays silent on the channel list, and never reads your own messages. Needs Sunbird v0.8.5 or newer",
      default: false,
    },

    voice: {
      type: "select",
      title: "Language",
      description: "Decides which voice reads: Hindi uses Google's Hindi voice, English uses Ava. It does not look at the message itself",
      options: VOICES,
      default: "en",
    },

    voiceEdge: {
      type: "select",
      title: "Voice",
      description: "Automatic follows the Language setting: Hindi reads with Google's Hindi voice, English reads with Ava. Pick a voice here to use it for everything instead",
      options: EDGE_VOICES,
      default: "auto",
    },

    useEdge: {
      type: "switch",
      title: "Microsoft voice (Ava) for English",
      description: "Off skips the Microsoft voice completely and reads English with Google's voice. Hindi is unaffected: it already uses Google",
      default: true,
    },

    speed: {
      type: "select",
      title: "Speed",
      description: "In Discord only; the phone voice uses the phone's own setting",
      options: [
        { value: "1", label: "Normal" },
        { value: "0.85", label: "A little slower" },
        { value: "0.7", label: "Slower" },
      ],
      default: "1",
    },

    who: {
      type: "switch",
      title: "Say who wrote it",
      description: "Start with the author's name, so a message out of context still makes sense",
      default: true,
    },
  });

  // A language that is no longer offered (Tamil, Urdu, anything dropped) falls
  // back to English instead of leaving the plugin with a voice it cannot use.
  if (VOICES.every((choice) => choice.value !== settings.voice)) {
    try {
      log("language " + settings.voice + " is no longer offered, back to English");
    } catch {}
    try {
      settings.voice = "en";
    } catch {}
  }

  let speaking = null;

  // Auto-read, kept beside the press path rather than inside it: a press calls
  // read() exactly as 2.2.0 does, and a watcher starts the next automatic read
  // only once nothing is speaking.
  let autoQueue = [];
  const readIds = new Set();
  // Up to four pieces are asked for at the same moment: the relay holds six
  // requests per client and talks to the voice service four at a time, so four
  // is the last slot without queueing inside the relay. Measured on the live
  // relay with eight fresh pieces: one at a time 36.2 s, three at a time 13.8 s,
  // four at a time 9.7 s.
  const ASK_AT_ONCE = 4;
  let asking = 0;
  const askWaiters = [];
  function serial(task) {
    return new Promise((resolve, reject) => {
      if (!alive) {
        reject(new Error("cancelled"));
        return;
      }
      const waiter = {
        reject,
        run: () => {
          if (!alive) {
            reject(new Error("cancelled"));
            return;
          }
          asking += 1;
          const done = () => {
            asking -= 1;
            const next = askWaiters.shift();
            if (next) next.run();
          };
          Promise.resolve().then(task).then(
            (value) => { done(); resolve(value); },
            (err) => { done(); reject(err); }
          );
        },
      };
      if (asking < ASK_AT_ONCE) waiter.run();
      else askWaiters.push(waiter);
    });
  }
  // How many sentences ahead of playback are kept made. The relay is serial,
  // so this does not make audio faster; it stops the reader waiting at the end
  // of a message. The cap is what keeps a fifty-message burst from filling the
  // relay with audio he may never hear.
  const PREFETCH_PIECES = 8;
  // How many waiting messages one request may carry. The cap keeps a clip
  // short enough that a channel change still cuts it promptly.
  const COALESCE_MAX = 3;
  const inflight = new Map();
  // Why the last piece could not be made, as a fallback when no piece error is set.
  let lastAskError = "";

  // One request per sentence, through the serial queue, shared by the player
  // and the prefetcher, so the same sentence is never asked for twice.
  function ensureAudio(part, state, priority, index) {
    const key = pieceKey(part);
    const known = cache.get(key);
    if (known) return Promise.resolve(known);
    if (inflight.has(key)) return inflight.get(key);
    const holder = state || { path: speaking ? speaking.path : null };
    const start = () => resolveUrl(part, holder, true);
    const done = (priority ? start() : serial(start))
      .catch((err) => {
        const msg = reason(err);
        if (msg !== "cancelled") {
          warn("piece: " + msg);
          lastAskError = msg;
          if (state && state.errors && index !== undefined) state.errors[index] = msg;
        }
        return null;
      })
      .then((url) => {
        if (inflight.get(key) === done) inflight.delete(key);
        return url;
      });
    inflight.set(key, done);
    return done;
  }

  function askPiece(state, index) {
    if (state.urls[index]) return state.urls[index];
    state.asked[index] = Date.now();
    // The piece he is waiting for goes out at once, not behind the prefetched
    // pieces already in the queue: on a press that wait could be 5 s.
    state.urls[index] = ensureAudio(state.parts[index], state, index === 0, index);
    return state.urls[index];
  }

  // Everything still to be spoken, in the order it will be spoken: what is
  // playing now and its remaining sentences, then each queued message in turn.
  function planAhead() {
    const plan = [];
    if (speaking) {
      for (let i = speaking.index + 1; i < speaking.parts.length; i += 1) {
        plan.push(speaking.parts[i]);
      }
    }
    for (let i = 0; i < autoQueue.length; i += 1) {
      const body = spoken(autoQueue[i]);
      if (!body) continue;
      const parts = piecesWith((lead(autoQueue[i]) + body).trim());
      for (let j = 0; j < parts.length; j += 1) plan.push(parts[j]);
    }
    return plan;
  }

  // Keeps the next PREFETCH_PIECES sentences made, in playback order.
  function prefetchNext() {
    if (!speaking && !autoQueue.length) return;
    const plan = planAhead();
    let budget = PREFETCH_PIECES;
    let ready = 0;
    let made = 0;
    for (let i = 0; i < plan.length && budget > 0; i += 1) {
      const part = plan[i];
      if (cache.has(pieceKey(part))) {
        ready += 1;
        continue;
      }
      if (inflight.has(pieceKey(part))) continue;
      budget -= 1;
      made += 1;
      const started = Date.now();
      ensureAudio(part).then((url) => {
        if (url) log("prefetch made in " + (Date.now() - started) + " ms");
      });
    }
    if (made) log("prefetch: " + ready + " ready, " + made + " to make");
  }

  let meId = null;
  let alive = true;
  let started = false;

  function autoAdd(message) {
    if (settings.autoRead !== true) return;
    if (typeof phoenix.here !== "function") return;
    let here = null;
    try {
      here = phoenix.here();
    } catch (err) {
      return;
    }
    if (!here || !here.channelId) return;
    if (!message || message.channel_id !== here.channelId) return;
    const me = here.userId || meId;
    if (me && message.author && message.author.id === me) return;
    if (!message.id || readIds.has(message.id)) return;
    readIds.add(message.id);
    if (readIds.size > 200) readIds.delete(readIds.values().next().value);
    if (!spoken(message)) return;
    // Nothing is dropped: every message is read, in the order it arrived, and
    // the queue keeps draining after the channel goes quiet.
    autoQueue.push(message);
    log("queued, " + autoQueue.length + " waiting");
    nudge();
    prefetchNext();
  }

  // Still the channel he has open? Leaving it clears what is left, since those
  // messages belong to a channel he is no longer looking at.
  function stillOpen(message) {
    if (typeof phoenix.here !== "function") return true;
    try {
      const here = phoenix.here();
      return Boolean(here && here.channelId && message && here.channelId === message.channel_id);
    } catch (err) {
      return true;
    }
  }

  function isWarm(message) {
    const body = spoken(message);
    if (!body) return false;
    const parts = piecesWith((lead(message) + body).trim());
    for (let i = 0; i < parts.length; i += 1) {
      const key = pieceKey(parts[i]);
      if (cache.has(key) || inflight.has(key)) return true;
    }
    return false;
  }

  function nudge() {
    if (speaking || !autoQueue.length) return;
    if (!stillOpen(autoQueue[0])) {
      log("channel changed, clearing " + autoQueue.length + " waiting");
      autoQueue = [];
      return;
    }
    const next = autoQueue.shift();
    // With a backlog, up to three waiting messages go in one request: one
    // provider call costs the same whatever its length, so three short lines
    // read as one clip cost one synthesis instead of three. A lone message is
    // never held back waiting for company, and messages already prefetched or
    // cached are played as-is instead of throwing away that work.
    let chosen = next;
    if (autoQueue.length && !isWarm(next)) {
      const said = [(lead(next) + spoken(next)).trim()];
      const ids = [next.id];
      while (ids.length < COALESCE_MAX && autoQueue.length) {
        const more = autoQueue[0];
        if (isWarm(more)) break;
        const text = (lead(more) + spoken(more)).trim();
        if (!text) {
          autoQueue.shift();
          continue;
        }
        if (said.join(". ").length + 2 + text.length > PIECE_MAX) break;
        said.push(text);
        ids.push(more.id);
        autoQueue.shift();
      }
      if (ids.length > 1) {
        log("coalesced " + ids.length + " messages into one request");
        chosen = {
          id: "group:" + ids.join("+"),
          content: said.join(". "),
          author: null,
          attachments: [],
        };
      }
    }
    read(chosen, true).catch((err) => warn("auto-read failed: " + reason(err)));
  }

  // One tiny request when the plugin loads, through the same queue as a read:
  // it primes the relay's connection to the voice provider and its cache, and
  // it is skipped if Ava is off, Hindi is first, or a read has already started.
  phoenix.sleep(1500).then(() => {
    if (started || !alive || settings.useEdge === false || orderFor()[0] !== "freeapi") return;
    serial(() => askFreeapi("Okay.", true)).catch(() => {});
  });

  (async () => {
    while (alive) {
      await phoenix.sleep(250);
      if (!alive) continue;
      nudge();
    }
  })();

  // The channel on screen, watched so that switching channel, switching server
  // or going back to the channel list cuts the audio at once, mid-word,
  // instead of after the message that is playing.
  let watching = null;

  function openChannel() {
    if (typeof phoenix.here !== "function") return null;
    try {
      const here = phoenix.here();
      return here && here.channelId ? here.channelId : null;
    } catch (err) {
      return null;
    }
  }

  // A stop drops the requests still waiting for a slot, rejecting them and
  // clearing inflight synchronously so nothing ever hangs on a dead promise.
  function cancelAsks() {
    const waiters = askWaiters.splice(0, askWaiters.length);
    for (let i = 0; i < waiters.length; i += 1) {
      waiters[i].reject(new Error("cancelled"));
    }
    inflight.clear();
    if (waiters.length) log("dropped " + waiters.length + " waiting voice requests");
  }

  function hardStop(reason) {
    const had = speaking !== null || autoQueue.length > 0;
    autoQueue = [];
    cancelAsks();
    stop();
    if (had) log("stopped at once: " + reason + ", queue dropped");
  }

  (async () => {
    while (alive) {
      await phoenix.sleep(400);
      if (!alive) continue;
      const channel = openChannel();
      if (watching === null) {
        watching = channel;
        continue;
      }
      if (channel !== watching) {
        watching = channel;
        hardStop(channel ? "moved to another channel" : "left the channel");
      }
    }
  })();

  // path -> { ok: true|false, until: epoch ms }. Kept on disk, so a reload
  // does not pay for a refusal again.
  const memory = (() => {
    try {
      const saved = phoenix.storage.get("paths");
      return saved && typeof saved === "object" ? saved : {};
    } catch {
      return {};
    }
  })();

  // A piece is cached by what it says and how it is said: the same line in
  // another voice or at another speed is a different clip. Keying on the text
  // alone is why changing the voice replayed the old one.
  function pieceKey(part) {
    const voice = settings.useEdge !== false ? edgeVoice() : "google-" + (settings.voice || "en");
    return voice + "|" + (settings.speed || "1") + "|" + part;
  }

  // piece key -> mp3 URL, so pressing the same message twice is instant.
  const cache = new Map();
  const cachePath = new Map();
  // piece text -> how long that piece actually is, in milliseconds, as the
  // relay measured it. The character estimate is only a fallback now.
  const speechMs = new Map();

  function log(text) {
    try {
      phoenix.log.info("[read-aloud] " + text);
    } catch {}
  }

  function warn(text) {
    try {
      phoenix.log.warn("[read-aloud] " + text);
    } catch {}
  }

  function toast(text) {
    try {
      phoenix.ui.toast(text);
    } catch {}
  }

  function reason(err) {
    return String(err && err.message ? err.message : err);
  }

  // What a failure was, in words that need no developer beside them.
  function describe(err) {
    if (!err) return "unknown problem";
    if (err.status === 429) return "throttled, HTTP 429";
    if (err.status) return "refused, HTTP " + err.status;
    const text = reason(err);
    if (/abort|timed out/i.test(text)) return "timed out";
    if (/network|failed to fetch|networkerror|offline|socket/i.test(text)) return "network error (" + text + ")";
    if (/only \d* ?bytes/i.test(text)) return "empty body (" + text + ")";
    if (/json|parse|unexpected/i.test(text)) return "malformed reply (" + text + ")";
    return text;
  }

  // Host and path only: the relay's address carries the token and the message
  // in its query, and neither belongs in a log.
  function where(url) {
    const match = String(url || "").match(/^https?:\/\/([^/?#]+)([^?#]*)/i);
    return match ? match[1] + (match[2] || "/") : "the relay";
  }

  // A short piece of the text, so a line can be matched to a message without
  // the whole message landing in the log.
  function excerpt(part) {
    const text = String(part || "").replace(/\s+/g, " ").trim();
    return text.length > 40 ? text.slice(0, 40) + "..." : text;
  }

  function sourceName(name) {
    if (name === "freeapi") return "Ava (relay)";
    if (name === "google") return "Google";
    if (name === "soundoftext") return "soundoftext";
    return name || "voice";
  }

  function voiceOf(name) {
    return name === "freeapi" ? edgeVoice() : (settings.voice || "en");
  }

  function whereFor(name, part) {
    if (name === "freeapi") return where(relayUrl(part));
    if (name === "google") return "translate.google.com/translate_tts";
    if (name === "soundoftext") return "api.soundoftext.com/sounds";
    return name;
  }

  // One line per distinct failure: a host that refuses every piece should not
  // fill the console with the same sentence fifty times.
  const told = new Set();
  function tellOnce(key, text) {
    if (told.has(key)) return;
    told.add(key);
    if (told.size > 40) told.delete(told.values().next().value);
    warn(text);
  }

  function save() {
    try {
      phoenix.storage.set("paths", memory);
    } catch {}
  }

  function status(path) {
    const entry = memory[path];
    if (!entry || !entry.until || entry.until < Date.now()) return "unknown";
    return entry.ok ? "good" : "refused";
  }

  function remember(path, ok, ms) {
    const earlier = memory[path] || {};
    memory[path] = { ok: ok, until: Date.now() + ms, refusedOnce: !ok || earlier.refusedOnce === true };
    save();
  }

  function keyFor(name) {
    return name === "freeapi" ? "freeapi:" + edgeVoice() : name;
  }

  function rememberSpeechMs(part, ms) {
    const key = pieceKey(part);
    speechMs.set(key, ms);
    while (speechMs.size > CACHE_LIMIT * 2) speechMs.delete(speechMs.keys().next().value);
  }

  function remember_url(part, url, from) {
    const key = pieceKey(part);
    cache.set(key, url);
    if (from) cachePath.set(key, from);
    while (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
      cachePath.delete(oldest);
    }
  }

  // The message as something worth saying out loud: no markdown, no mentions,
  // no raw links, no custom emoji ids.
  function spoken(message) {
    let text = message && typeof message.content === "string" ? message.content : "";

    text = text
      .replace(/```[\s\S]*?```/g, " a code block. ")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/<a?:[A-Za-z0-9_]+:\d+>/g, "")
      .replace(/<@[!&]?\d+>/g, " someone ")
      .replace(/<#\d+>/g, " a channel ")
      .replace(/<t:\d+(?::[tTdDfFR])?>/g, " a time ")
      .replace(/https?:\/\/\S+/g, " a link ")
      .replace(/[\\*_~|]/g, "")
      .replace(/^>+\s?/gm, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, ". ")
      .replace(/\.(\s*\.)+/g, ".")
      .replace(/\s+/g, " ")
      .trim();

    if (!text && message) {
      const attachments = Array.isArray(message.attachments) ? message.attachments : [];
      const names = attachments
        .map((file) => (file && file.filename ? String(file.filename) : ""))
        .filter(Boolean);
      if (names.length) text = "an attachment, " + names.join(", ");
    }

    return text;
  }

  function lead(message) {
    if (!settings.who) return "";
    const author = message && message.author ? message.author : null;
    const name = author ? author.global_name || author.username : "";
    return name ? name + " said. " : "";
  }

  // Split at a sentence end, then at a comma, then at a space, so a piece
  // never breaks a word in half.
  // One request per message, not per sentence. A single provider call costs
  // the same whatever its length (2.1 to 6.5 s measured), so splitting a
  // message into sentences multiplies the cost for no gain. The relay only
  // splits text itself above 200 characters, so a piece is kept just under
  // that: one request, one call, one continuous mp3, no join to hear.
  const PIECE_MAX = 190;
  const PIECE_MIN = 60;

  // The first piece short, the rest as long as they were: the first word is
  // what he waits for, and a short clip comes back far sooner.
  const FIRST_PIECE_MAX = 90;

  function piecesWith(text) {
    const whole = String(text || "").trim();
    // One piece already, or Google is first (fast start without the relay's
    // 8-12 s long-clip penalty): leave the full piece size alone.
    if (whole.length <= PIECE_MAX || orderFor()[0] !== "freeapi") return pieces(whole);
    const head = pieces(whole, FIRST_PIECE_MAX);
    if (head.length < 2) return head;
    const first = head[0];
    const rest = whole.slice(whole.indexOf(first) + first.length).trim();
    return [first].concat(pieces(rest));
  }

  function pieces(text, max) {
    const limit = max || PIECE_MAX;
    const out = [];
    let rest = String(text || "").trim();
    while (rest.length > limit) {
      const window = rest.slice(0, limit + 1);
      // The longest sentence end that fits, so the cut falls where the voice
      // would pause anyway; then a comma; then a space.
      let cut = -1;
      const ends = /[.!?\u0964]["')\]]?\s/g;
      let found;
      while ((found = ends.exec(window)) !== null) {
        const end = found.index + found[0].length;
        if (end >= PIECE_MIN && end <= limit) cut = end;
      }
      if (cut < 0) {
        const comma = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "));
        if (comma >= PIECE_MIN) cut = comma + 2;
      }
      if (cut < 0) cut = window.lastIndexOf(" ");
      if (cut < PIECE_MIN) cut = limit;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out.filter(Boolean);
  }

  function googleUrl(part) {
    const voice = settings.voice || "en";
    const speed = settings.speed || "1";
    return (
      "https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob" +
      "&tl=" + encodeURIComponent(voice) +
      "&ttsspeed=" + encodeURIComponent(speed) +
      "&q=" + encodeURIComponent(part)
    );
  }

  function refused(status) {
    const err = new Error("HTTP " + status);
    err.status = status;
    return err;
  }

  // The Language setting decides the path, and nothing else does. Hindi uses
  // Google's Hindi voice first, which is the voice he knows, with soundoftext
  // as the mirror of it. English uses Ava first, because Google's English
  // sounds robotic to him. A voice picked in settings goes first for both.
  function orderFor() {
    const edge = settings.useEdge !== false;
    const picked = settings.voiceEdge || "auto";
    if (picked !== "auto") {
      return edge ? ["freeapi", "google", "soundoftext"] : ["google", "soundoftext"];
    }
    if ((settings.voice || "en") === "hi") {
      return edge ? ["google", "soundoftext", "freeapi"] : ["google", "soundoftext"];
    }
    return edge ? ["freeapi", "google", "soundoftext"] : ["google", "soundoftext"];
  }

  function edgeVoice() {
    const picked = settings.voiceEdge || "auto";
    if (picked !== "auto") return picked;
    // "auto" is a setting, not a voice the relay can ask for: the provider
    // answers 400 to it. Automatic means Ava for English, which is what the
    // setting describes; Hindi is spoken by Google before the relay is tried.
    return (settings.voice || "en") === "hi" ? "voice-166" : "voice-110";
  }

  // How much slower than normal to speak, as the provider's rate (-100..100).
  function rate() {
    const speed = Number(settings.speed) || 1;
    return Math.round((speed - 1) * 100);
  }

  // The relay answers with the mp3 at its own address. It is asked once before
  // the player is mounted, so a failure is known here and the chain can move on
  // instead of the player silently playing nothing; the player's own request
  // then comes out of the relay's cache.
  function relayUrl(part) {
    return RELAY + "?t=" + RELAY_TOKEN + "&v=" + encodeURIComponent(edgeVoice()) +
      "&r=" + rate() + "&q=" + encodeURIComponent(part);
  }

  // One HEAD tells us the phone can reach the relay at all; it costs a third of
  // a second and is remembered for a day. After that the player is handed the
  // address straight away and starts as soon as the relay has the first bytes.
  // The relay makes the speech on its first GET and only then serves it, which
  // took 4.4 s for a short line and 6 s for a longer one when measured, against
  // a third of a second once it has the audio. A HEAD answers in 9 ms and makes
  // nothing, so the player used to be handed an address that stayed silent
  // while it was being made, and was torn down before the first byte arrived.
  // So the audio is asked for here, and the player's own request comes back out
  // of the relay's cache.
  async function askFreeapi(part, warmup) {
    const voice = edgeVoice();
    const key = "freeapi:" + voice;
    if (status(key) === "refused") throw new Error("voice resting");
    const url = relayUrl(part);
    const started = Date.now();
    let stumbled = false;
    for (let tries = 0; tries < 4; tries += 1) {
      let reply;
      try {
        reply = await phoenix.fetch(url + "&prep=1");
      } catch (err) {
        if (!stumbled && tries < 3) {
          stumbled = true;
          log("relay network error (" + reason(err) + "), asking it once more in 600 ms before changing voice");
          await phoenix.sleep(600);
          continue;
        }
        if (!warmup) remember(key, false, STUMBLE_MS);
        throw err;
      }
      if (reply.status === 429) {
        // The relay makes one thing at a time and says "slow down" to a second
        // request. That is not a refusal, and the voice must not change because
        // of it: wait for the other one to finish and ask again.
        log("relay busy (429), waiting 1 s and asking again, voice unchanged");
        await phoenix.sleep(1000);
        continue;
      }
      if (!reply.ok) {
        // A server error is a stumble, not a refusal: ask once more before the
        // voice changes, so a restart is heard as a short pause and not as
        // Google's voice. On the last try, rest and report the real status.
        if (reply.status >= 500 && !stumbled && tries < 3) {
          stumbled = true;
          log("relay stumbled, HTTP " + reply.status + ", asking it once more in 900 ms before changing voice");
          await phoenix.sleep(900);
          continue;
        }
        // Remembered against the voice, which is the key resolveUrl checks too.
        if (!warmup) remember(key, false, restFor(reply.status));
        throw refused(reply.status);
      }
      const bytes = reply.bytes ? reply.bytes() : null;
      const size = bytes && typeof bytes.length === "number" ? bytes.length : 0;
      // The relay answers {"bytes":N,"ms":M}. An older relay ignores prep and
      // sends the audio itself, which still means the piece is ready.
      if (size >= 2 && bytes[0] === 123) {
        let info = null;
        try {
          let text = "";
          for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
          info = JSON.parse(text);
        } catch (err) {
          info = null;
        }
        if (info && info.bytes) {
          if (info.bytes < 512) throw new Error("only " + info.bytes + " bytes");
          if (info.ms) rememberSpeechMs(part, info.ms);
          remember(key, true, GOOD_MS);
          log("audio ready in " + (Date.now() - started) + " ms, " + info.bytes +
            " bytes, " + (info.ms || 0) + " ms of speech");
          return url;
        }
      }
      if (size < 512) throw new Error("only " + size + " bytes");
      remember(key, true, GOOD_MS);
      log("audio ready in " + (Date.now() - started) + " ms, " + size + " bytes");
      return url;
    }
    throw new Error("relay stayed busy");
  }

  // Google's own audio, checked once. A pass is remembered so later presses
  // mount the player with no round trip at all.
  async function askGoogle(part, check) {
    const url = googleUrl(part);
    if (!check || typeof phoenix.fetch !== "function") return url;
    // A HEAD asks the same host whether it will serve this line at all, without
    // the clip: the player then downloads it once instead of twice. Google
    // answers a HEAD with 429 when it is throttling, which is the whole point
    // of the check, so a refusal still moves the chain on to soundoftext.
    let reply = null;
    try {
      reply = await phoenix.fetch(url, { method: "HEAD" });
    } catch (err) {
      reply = null;
    }
    if (reply && reply.ok) return url;
    if (reply && reply.status && reply.status !== 405 && reply.status !== 501) {
      throw refused(reply.status);
    }
    // No HEAD from this host: fall back to the old whole-clip check.
    const full = await phoenix.fetch(url);
    if (!full.ok) throw refused(full.status);
    const bytes = full.bytes ? full.bytes() : null;
    const size = bytes && typeof bytes.length === "number" ? bytes.length : 0;
    if (size < 512) throw new Error("only " + size + " bytes");
    return url;
  }

  // soundoftext makes the audio on its own server and hands back an mp3 on its
  // own CDN, so the phone's address is never the one being throttled.
  async function askSoundOfText(part, cancel) {
    const voice = SOT_VOICE[settings.voice || "en"];
    if (!voice) throw new Error("no voice for " + (settings.voice || "en"));
    const made = await phoenix.fetch("https://api.soundoftext.com/sounds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "Google", data: { text: part, voice: voice } }),
    });
    if (!made.ok) throw refused(made.status);
    const answer = made.json();
    const id = answer && answer.id;
    if (!id) throw new Error("no id back");
    for (let tries = 0; tries < 10; tries += 1) {
      await phoenix.sleep(300);
      if (cancel && cancel.cancelled) throw new Error("cancelled");
      const reply = await phoenix.fetch("https://api.soundoftext.com/sounds/" + id);
      if (!reply.ok) throw refused(reply.status);
      const sound = reply.json();
      if (sound && sound.status === "Done" && sound.location) return String(sound.location);
      if (sound && sound.status === "Error") throw new Error(sound.message || "could not make it");
    }
    throw new Error("not ready");
  }

  // The mp3 for one piece. Order: a path known to work, then the rest. A path
  // that refused recently is skipped without a request, and the fallback starts
  // in the same breath as the check rather than after it.
  async function resolveUrl(part, state, first) {
    const cached = cache.get(pieceKey(part));
    if (cached) {
      log("cached piece");
      if (cachePath.get(pieceKey(part))) state.path = cachePath.get(pieceKey(part));
      return cached;
    }

    const chain = orderFor();
    const order = state.path
      ? [state.path].concat(chain.filter((name) => name !== state.path))
      : chain;
    const usable = order.filter((name) => status(keyFor(name)) !== "refused");
    const skipped = order.filter((name) => status(keyFor(name)) === "refused");
    if (skipped.length) log("skipping " + skipped.join(", ") + " (refused recently)");

    let last = "";
    for (let i = 0; i < usable.length; i += 1) {
      const name = usable[i];
      const memKey = keyFor(name);
      const good = status(memKey) === "good";
      const attemptAt = Date.now();
      let settled = false;
      log("trying " + sourceName(name) + " (" + voiceOf(name) + ") at " + whereFor(name, part) +
        ' for "' + excerpt(part) + '"');
      // If it is still waiting after eight seconds, say so once: a hang is
      // otherwise silence, and silence is what he cannot read.
      phoenix.sleep(8000).then(() => {
        if (settled) return;
        tellOnce("slow|" + name, sourceName(name) + " still waiting after 8000 ms at " + whereFor(name, part));
      });
      try {
        let url;
        if (name === "freeapi") {
          url = await askFreeapi(part);
          remember(memKey, true, GOOD_MS);
        } else if (name === "google") {
          if (good || !first) {
            // Known to work, or a later piece on a path already proven: no check.
            url = await askGoogle(part, false);
          } else {
            // Unknown. If this host has refused before, the fallback starts at
            // the same time, so a refusal costs nothing extra; if it has never
            // refused, it is asked on its own and nothing is wasted.
            const suspect = memory.google && memory.google.refusedOnce === true;
            const cancel = { cancelled: false };
            const fallback =
              suspect && usable.indexOf("soundoftext") >= 0 ? askSoundOfText(part, cancel) : null;
            if (fallback) fallback.catch(() => {});
            try {
              url = await askGoogle(part, true);
              remember("google", true, GOOGLE_GOOD_MS);
              // The fallback that was warming up is no longer needed.
              cancel.cancelled = true;
              if (fallback) fallback.catch(() => {});
            } catch (err) {
              const code = err.status;
              remember("google", false, code === 429 || code === 403 ? REFUSED_MS : restFor(code));
              if (fallback) {
                url = await fallback;
                remember("soundoftext", true, GOOD_MS);
                state.path = "soundoftext";
                remember_url(part, url, "soundoftext");
                return url;
              }
              throw err;
            }
          }
        } else {
          const cancel = {
            get cancelled() {
              return Boolean(state && state.dead) || !alive;
            },
          };
          url = await askSoundOfText(part, cancel);
          remember("soundoftext", true, GOOD_MS);
        }
        settled = true;
        if (state.path !== name) log("voice path: " + name);
        log("ok: " + sourceName(name) + " in " + (Date.now() - attemptAt) + " ms");
        state.path = name;
        remember_url(part, url, name);
        return url;
      } catch (err) {
        settled = true;
        last = name + ": " + reason(err);
        const code = err.status;
        let rest = restFor(code);
        if (name === "google") {
          rest = code === 429 || code === 403 ? REFUSED_MS : restFor(code);
        } else if (name !== "freeapi" && code && code !== 429) {
          remember(memKey, false, rest);
        }
        const next = usable[i + 1];
        const restNote = reason(err) === "voice resting"
          ? ", already resting"
          : ", resting it " + Math.round(rest / 1000) + " s";
        tellOnce(name + "|" + describe(err), sourceName(name) + " " + describe(err) +
          " after " + (Date.now() - attemptAt) + " ms at " + whereFor(name, part) +
          restNote + (next ? ", moving to " + sourceName(next) : ", no source left"));
      }
    }
    tellOnce("giveup|" + last, "no source left, giving up: " + (last || "nothing answered"));
    throw new Error(last || "no voice host answered");
  }

  // Roughly how long a piece takes, for the case where the player never tells
  // us it finished. The first voice reads about 14 characters a second.
  function estimate(part) {
    const speed = Number(settings.speed) || 1;
    return Math.max(2000, Math.round((part.length / (14 * speed)) * 1000) + 1500);
  }

  function unmount(state) {
    if (state && state.player) {
      try {
        state.player();
      } catch {}
      state.player = null;
    }
  }

  function stop() {
    if (!speaking) return;
    const state = speaking;
    speaking = null;
    state.dead = true;
    unmount(state);
  }

  function finish(state) {
    if (speaking !== state) return;
    speaking = null;
    state.dead = true;
    unmount(state);
    if (state.tap) log("finished after " + (Date.now() - state.tap) + " ms");
    nudge();
  }

  function advance(state, from) {
    if (speaking !== state || state.dead) return;
    // The player's finished event and the estimate timer both arrive for the
    // same piece. Only the first of them may move on: the second used to
    // advance again and cut the piece that had just started.
    if (from !== undefined && state.index !== from) return;
    state.lastEnd = Date.now();
    state.index += 1;
    if (state.index >= state.parts.length) {
      end(state);
      return;
    }
    play(state);
  }

  // The last piece is done: let the player run out its own tail, then let go.
  function end(state) {
    if (speaking !== state || state.dead) return;
    state.dead = true;
    log("last piece done, letting it run out " + TAIL_MS + " ms");
    phoenix.sleep(TAIL_MS).then(() => {
      if (speaking !== state) return;
      speaking = null;
      unmount(state);
      if (state.tap) log("finished after " + (Date.now() - state.tap) + " ms");
      nudge();
    });
  }

  async function play(state) {
    if (speaking !== state || state.dead) return;
    unmount(state);
    if (state.index >= state.parts.length) {
      end(state);
      return;
    }

    const piece = state.index + 1;
    const fromCache = cache.has(pieceKey(state.parts[state.index]));
    let url;
    try {
      url = await state.urls[state.index];
      if (!url) {
        const errText = (state.errors && state.errors[state.index]) || lastAskError || "no audio for this piece";
        throw new Error(errText);
      }
    } catch (err) {
      warn("no voice for piece " + piece + ": " + reason(err));
      finish(state);
      // A press gets the browser as a last resort, as it always did. An
      // automatic read only logs it: opening a browser per message would be
      // worse than saying nothing.
      if (!state.auto) {
        toast("Voice: " + describe(err));
        openInBrowser(googleUrl(state.parts[state.index]));
      }
      return;
    }
    if (speaking !== state || state.dead) return;

    try {
      state.player = phoenix.ui.mount("root", {
        kind: "view",
        props: { absolute: true, width: 1, height: 1, opacity: 0.01 },
        children: [
          {
            kind: "player",
            props: {
              uri: url,
              width: "fill",
              height: "fill",
              playing: true,
              muted: false,
              looping: false,
              startAfterScroll: false,
              accessibilityId: AID,
            },
          },
        ],
      });
    } catch (err) {
      warn("player could not start at " + where(url) + ": " + describe(err));
      finish(state);
      if (!state.auto) openInBrowser(url);
      return;
    }

    const asked = state.asked[state.index] || state.tap;
    const since = Date.now() - asked;
    if (state.index === 0) {
      log("piece 1 to sound: " + since + " ms" + (fromCache ? " (from cache)" : "") +
        ", 1/" + state.parts.length + " from " + (state.path || "prefetch"));
    } else {
      const gap = state.lastEnd ? Date.now() - state.lastEnd : 0;
      log("piece " + piece + " to sound: " + since + " ms, " + gap +
        " ms after the last one ended, " + piece + "/" + state.parts.length +
        " from " + (state.path || "prefetch"));
    }

    // The piece after this one is asked for now, while this one plays.
    if (state.index + 1 < state.parts.length) askPiece(state, state.index + 1);
    // And the message after this one, one sentence of it, so it can start the
    // moment this message ends instead of paying a synthesis first.
    prefetchNext();

    // The relay's own measurement when we have one: the character estimate is
    // about 1.3 s long on a short piece, which was dead air before the next
    // piece started.
    const known = speechMs.get(pieceKey(state.parts[state.index])) || 0;
    const wait = (known || estimate(state.parts[state.index])) +
      (state.index === 0 ? COLD_MS : PIECE_TAIL_MS);
    const at = state.index;
    phoenix.sleep(wait).then(() => advance(state, at));
  }

  function openInBrowser(url) {
    try {
      phoenix.bridge.invoke(37, 150, { url });
      return true;
    } catch (err) {
      warn("openURL with a field failed: " + reason(err));
    }
    try {
      phoenix.bridge.invoke(37, 150, url);
      return true;
    } catch (err) {
      warn("openURL failed: " + reason(err));
      return false;
    }
  }

  async function read(message, auto) {
    const body = spoken(message);
    if (!body) {
      if (!auto) toast("Nothing in that message to read");
      return;
    }
    const text = (lead(message) + body).trim();
    const tap = Date.now();
    log("read: " + (auto ? "auto" : "press") + ", " + text.length + " characters, voice " +
      voiceOf(orderFor()[0]) + ", speed " + (settings.speed || "1"));

    stop();

    const state = {
      parts: piecesWith(text),
      index: 0,
      player: null,
      dead: false,
      urls: [],
      errors: [],
      path: null,
      tap: tap,
      asked: [],
      lastEnd: 0,
      auto: auto === true,
    };
    speaking = state;

    // Start piece 0 immediately, and fill the remaining concurrent slots with
    // pieces 1..3 so later pieces are ready with no gap when piece 0 ends.
    started = true;
    askPiece(state, 0);
    const warmLimit = Math.min(state.parts.length, ASK_AT_ONCE);
    for (let i = 1; i < warmLimit; i += 1) {
      askPiece(state, i);
    }
    await play(state);
  }

  try {
    phoenix.ui.onEvent("playFinished", (event) => {
      if (!speaking || !event) return;
      const mine = phoenix.ui.find(AID);
      if (mine && mine.indexOf(event.node) !== -1) advance(speaking, speaking.index);
    });
  } catch (err) {
    warn("no playFinished events: " + reason(err));
  }

  const removeRead = phoenix.ui.addMessageAction({
    label: "Read aloud",
    icon: "res://ic_mana_experimental_microphone_sparkle",
    priority: 10,
    onPress(ctx) {
      autoQueue = [];
      cancelAsks();
      read(ctx && ctx.message).catch((err) => warn("read failed: " + reason(err)));
    },
  });

  const removeStop = phoenix.ui.addMessageAction({
    label: "Stop reading",
    icon: "res://ic_mana_x_small",
    priority: 11,
    visible() {
      return speaking !== null;
    },
    onPress() {
      autoQueue = [];
      cancelAsks();
      stop();
      toast("Stopped");
    },
  });

  let removeGateway = null;
  try {
    if (phoenix.gateway && phoenix.gateway.ready) {
      phoenix.on(phoenix.gateway.ready, (payload) => {
        const id = payload && payload.user && payload.user.id;
        if (id) meId = id;
      });
    }
    if (phoenix.gateway && phoenix.gateway.userUpdate) {
      phoenix.on(phoenix.gateway.userUpdate, (user) => {
        const id = user && user.id;
        if (id) meId = id;
      });
    }
    if (phoenix.gateway && phoenix.gateway.messageCreate) {
      removeGateway = phoenix.on(phoenix.gateway.messageCreate, (message) => {
        try {
          autoAdd(message);
        } catch (err) {
          warn("auto-read check: " + reason(err));
        }
      });
    } else {
      warn("no messageCreate event in this build: auto-read stays off");
    }
  } catch (err) {
    warn("no gateway events: " + reason(err));
  }

  phoenix.onUnload(() => {
    alive = false;
    autoQueue = [];
    cancelAsks();
    stop();
    try {
      if (removeGateway) removeGateway();
    } catch {}
    try {
      removeRead();
    } catch {}
    try {
      removeStop();
    } catch {}
  });
})();
