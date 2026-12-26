// @description Reads a message aloud from its long-press menu
// @version 1.6.0
// @author Rahul482694
// @permissions hooks http
// @platform android

// Read aloud
//
// Adds "Read aloud" to the long-press menu on a message, next to Copy and
// Create Thread. Tapping it speaks the message through Discord's own player
// view, so the sound comes out of the phone the same way a voice message does.
//
// Two engines, because they trade off differently:
//   "discord" (default) plays the message inside Discord. The first voice is
//     freeapi.pro, which speaks with Microsoft's Edge voices and needs no key;
//     then Google's translate voice; then soundoftext, for when Google
//     throttles the phone's address (it did: HTTP 429).
//   "phone" opens a page that speaks with the phone's own text-to-speech, the
//     same engine the Google Translate app uses, so it sounds like the app.
//     It leaves Discord for a moment while it speaks.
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
  const CHUNK = 180;
  // The mp3s end with about half a second of near-silence after the last word,
  // so the player is left running that long instead of being torn down on the
  // final "finished", which is what made the ending sound cut off.
  const TAIL_MS = 900;
  const AID = "read-aloud-player";
  const SPEAK_PAGE = "https://rahul482694.github.io/sunbird-read-aloud/speak.html";

  // How long a refusal is honoured before that host is tried again.
  const REFUSED_MS = 30 * 60 * 1000;
  const GOOD_MS = 10 * 60 * 1000;
  const CACHE_LIMIT = 60;

  const VOICES = [
    { value: "en", label: "English" },
    { value: "en-GB", label: "English (UK)" },
    { value: "en-IN", label: "English (India)" },
    { value: "hi", label: "Hindi" },
    { value: "bn", label: "Bengali" },
    { value: "mr", label: "Marathi" },
    { value: "ta", label: "Tamil" },
    { value: "te", label: "Telugu" },
    { value: "gu", label: "Gujarati" },
    { value: "kn", label: "Kannada" },
    { value: "ml", label: "Malayalam" },
    { value: "pa", label: "Punjabi" },
    { value: "ur", label: "Urdu" },
    { value: "es", label: "Spanish" },
    { value: "fr", label: "French" },
    { value: "de", label: "German" },
    { value: "ja", label: "Japanese" },
    { value: "ru", label: "Russian" },
    { value: "pt", label: "Portuguese" },
    { value: "id", label: "Indonesian" },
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
    engine: {
      type: "select",
      title: "Voice engine",
      description:
        "In Discord reads it without leaving the app. Phone voice sounds like the Google Translate app but opens your browser to speak",
      options: [
        { value: "discord", label: "In Discord" },
        { value: "phone", label: "Phone voice (opens browser)" },
      ],
      default: "discord",
    },
    voice: {
      type: "select",
      title: "Language",
      description: "Which language it reads in",
      options: VOICES,
      default: "en",
    },
    voiceEdge: {
      type: "select",
      title: "Voice",
      description: "The Edge voice used for every language. Ava speaks English and Hindi. A voice that starts failing is skipped for a while",
      options: EDGE_VOICES,
      default: "voice-110",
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

  let speaking = null;
  let generation = 0;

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

  // piece text -> mp3 URL, so pressing the same message twice is instant.
  const cache = new Map();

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

  function forget(path) {
    if (memory[path]) {
      delete memory[path];
      save();
    }
  }

  function remember_url(part, url) {
    cache.set(part, url);
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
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
      .replace(/<:\w+:\d+>/g, "")
      .replace(/https?:\/\/\S+/g, " a link ")
      .replace(/[\\*_~|]/g, "")
      .replace(/^>+\s?/gm, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, ". ")
      .replace(/\.\s*\./g, ".")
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
  function pieces(text) {
    const out = [];
    let rest = text.trim();
    while (rest.length > CHUNK) {
      const window = rest.slice(0, CHUNK + 1);
      let cut = -1;
      for (const pattern of [/[.!?…]["')\]]?\s/g, /[,;:]\s/g, /\s/g]) {
        let match;
        let last = -1;
        pattern.lastIndex = 0;
        while ((match = pattern.exec(window)) !== null) last = match.index + match[0].length;
        if (last > CHUNK * 0.4) {
          cut = last;
          break;
        }
      }
      if (cut <= 0) cut = CHUNK;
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

  function edgeVoice() {
    return settings.voiceEdge || "voice-110";
  }

  function base64Bytes(bytes) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += chars[a >> 2];
      out += chars[((a & 3) << 4) | (b >> 4)];
      out += i + 1 < bytes.length ? chars[((b & 15) << 2) | (c >> 6)] : "=";
      out += i + 2 < bytes.length ? chars[c & 63] : "=";
    }
    return out;
  }

  async function freeapiOnce(part, voice) {
    const reply = await phoenix.fetch("https://freeapi.pro/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: part, voice: voice }),
    });
    if (!reply.ok) throw refused(reply.status);
    const bytes = reply.bytes ? reply.bytes() : null;
    const size = bytes && typeof bytes.length === "number" ? bytes.length : 0;
    if (size < 512) throw new Error("only " + size + " bytes");
    return "data:audio/mpeg;base64," + base64Bytes(bytes);
  }

  // One retry, then the voice is remembered as broken for a while so the next
  // press does not pay for it again.
  async function askFreeapi(part) {
    const voice = edgeVoice();
    if (!voice) throw new Error("no Edge voice for " + (settings.voice || "en"));
    const key = "freeapi:" + voice;
    if (status(key) === "refused") throw new Error("voice resting");
    try {
      const url = await freeapiOnce(part, voice);
      remember(key, true, GOOD_MS);
      log("freeapi voice " + voice);
      return url;
    } catch (first) {
      log("freeapi retry: " + reason(first));
      await phoenix.sleep(250);
      try {
        const url = await freeapiOnce(part, voice);
        remember(key, true, GOOD_MS);
        return url;
      } catch (err) {
        remember(key, false, err.status === 429 || err.status === 403 ? REFUSED_MS : 10 * 60 * 1000);
        throw err;
      }
    }
  }

  // Google's own audio, checked once. A pass is remembered so later presses
  // mount the player with no round trip at all.
  async function askGoogle(part, check) {
    const url = googleUrl(part);
    if (!check || typeof phoenix.fetch !== "function") return url;
    const reply = await phoenix.fetch(url);
    if (!reply.ok) throw refused(reply.status);
    const bytes = reply.bytes ? reply.bytes() : null;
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
    for (let tries = 0; tries < 8; tries += 1) {
      await phoenix.sleep(tries === 0 ? 600 : 400);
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
    const cached = cache.get(part);
    if (cached) {
      log("cached piece");
      return cached;
    }

    const order = state.path
      ? [state.path].concat(["freeapi", "google", "soundoftext"].filter((name) => name !== state.path))
      : ["freeapi", "google", "soundoftext"];
    const usable = order.filter((name) => status(name) !== "refused");
    const skipped = order.filter((name) => status(name) === "refused");
    if (skipped.length) log("skipping " + skipped.join(", ") + " (refused recently)");

    let last = "";
    for (let i = 0; i < usable.length; i += 1) {
      const name = usable[i];
      const good = status(name) === "good";
      try {
        let url;
        if (name === "freeapi") {
          url = await askFreeapi(part);
          remember("freeapi", true, GOOD_MS);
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
              remember("google", true, GOOD_MS);
              // The fallback that was warming up is no longer needed.
              cancel.cancelled = true;
              if (fallback) fallback.catch(() => {});
            } catch (err) {
              const status = err.status;
              remember("google", false, status === 429 || status === 403 ? REFUSED_MS : 5 * 60 * 1000);
              if (fallback) {
                url = await fallback;
                remember("soundoftext", true, GOOD_MS);
                state.path = "soundoftext";
                remember_url(part, url);
                return url;
              }
              throw err;
            }
          }
        } else {
          url = await askSoundOfText(part);
          remember("soundoftext", true, GOOD_MS);
        }
        if (state.path !== name) log("voice path: " + name);
        state.path = name;
        remember_url(part, url);
        return url;
      } catch (err) {
        last = name + ": " + reason(err);
        const status = err.status;
        if (status) remember(name, false, status === 429 || status === 403 ? REFUSED_MS : 5 * 60 * 1000);
        warn("voice path " + last);
      }
    }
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
  }

  function advance(state) {
    if (speaking !== state || state.dead) return;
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
    });
  }

  // Every piece is asked for as soon as the first one is playing, not one at a
  // time, so the gaps between sentences close up.
  function fill(state) {
    for (let index = 0; index < state.parts.length; index += 1) {
      if (state.urls[index]) continue;
      state.urls[index] = resolveUrl(state.parts[index], state, false).catch((err) => {
        warn("piece " + (index + 1) + ": " + reason(err));
        return null;
      });
    }
  }

  async function play(state) {
    if (speaking !== state || state.dead) return;
    unmount(state);
    if (state.index >= state.parts.length) {
      end(state);
      return;
    }

    const piece = state.index + 1;
    let url;
    try {
      url = await state.urls[state.index];
      if (!url) throw new Error("no audio for this piece");
    } catch (err) {
      warn("no voice for piece " + piece + ": " + reason(err));
      finish(state);
      toast("Voice host said " + reason(err));
      openInBrowser(googleUrl(state.parts[state.index]));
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
      warn("could not mount the player: " + reason(err));
      finish(state);
      openInBrowser(url);
      return;
    }

    if (state.index === 0) {
      log("tap to sound: " + (Date.now() - state.tap) + " ms, piece 1/" + state.parts.length +
        " from " + state.path);
    } else {
      log("piece " + piece + "/" + state.parts.length + " from " + state.path);
    }

    fill(state);
    const wait = estimate(state.parts[state.index]);
    phoenix.sleep(wait).then(() => advance(state));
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

  // Base64 of the UTF-8 bytes, for the page that speaks with the phone's voice.
  function base64(text) {
    const bytes = [];
    for (let i = 0; i < text.length; i += 1) {
      let code = text.charCodeAt(i);
      if (code > 0x7f) {
        if (code < 0x800) {
          bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code < 0xd800 || code >= 0xe000) {
          bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        } else {
          i += 1;
          code = 0x10000 + (((code & 0x3ff) << 10) | (text.charCodeAt(i) & 0x3ff));
          bytes.push(
            0xf0 | (code >> 18),
            0x80 | ((code >> 12) & 0x3f),
            0x80 | ((code >> 6) & 0x3f),
            0x80 | (code & 0x3f)
          );
        }
      } else {
        bytes.push(code);
      }
    }
    const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = bytes[i + 1];
      const c = bytes[i + 2];
      out += table[a >> 2];
      out += table[((a & 3) << 4) | (b === undefined ? 0 : b >> 4)];
      out += b === undefined ? "=" : table[((b & 15) << 2) | (c === undefined ? 0 : c >> 6)];
      out += c === undefined ? "=" : table[c & 63];
    }
    return out;
  }

  function speakWithPhone(text) {
    const url = SPEAK_PAGE + "#t=" + encodeURIComponent(base64(text)) + "&l=" +
      encodeURIComponent(settings.voice || "en");
    if (!openInBrowser(url)) {
      toast("Could not open the browser");
      return;
    }
    toast("Tap Play in the browser");
  }

  async function read(message) {
    const body = spoken(message);
    if (!body) {
      toast("Nothing in that message to read");
      return;
    }
    const text = (lead(message) + body).trim();
    const tap = Date.now();

    stop();

    if ((settings.engine || "discord") === "phone") {
      speakWithPhone(text);
      log("tap to browser: " + (Date.now() - tap) + " ms");
      return;
    }

    const state = {
      parts: pieces(text),
      index: 0,
      player: null,
      dead: false,
      urls: [],
      path: null,
      tap: tap,
    };
    speaking = state;

    // The first piece starts now; the rest follow as soon as it is playing.
    state.urls[0] = resolveUrl(state.parts[0], state, true);
    await play(state);
  }

  try {
    phoenix.ui.onEvent("playFinished", (event) => {
      if (!speaking || !event) return;
      const mine = phoenix.ui.find(AID);
      if (mine && mine.indexOf(event.node) !== -1) advance(speaking);
    });
  } catch (err) {
    warn("no playFinished events: " + reason(err));
  }

  const removeRead = phoenix.ui.addMessageAction({
    label: "Read aloud",
    icon: "res://ic_mana_chat_speak",
    priority: 10,
    onPress(ctx) {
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
      stop();
      toast("Stopped");
    },
  });

  phoenix.onUnload(() => {
    stop();
    try {
      removeRead();
    } catch {}
    try {
      removeStop();
    } catch {}
  });
})();
