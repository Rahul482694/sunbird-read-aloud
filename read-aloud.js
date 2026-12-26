// @description Reads a message aloud from its long-press menu
// @version 1.2.0
// @author Rahul482694
// @permissions hooks http
// @platform android

// Read aloud
//
// Adds "Read aloud" to the long-press menu on a message, next to Copy and
// Create Thread. Tapping it speaks the message through Discord's own player
// view, so the sound comes out of the phone the same way a voice message does.
//
// Two voice paths, because Google's translate endpoint throttles hard per
// address and a phone on mobile data sits behind a shared one:
//   1. Google's translate voice, straight to the player. No middleman, but a
//      429 on a throttled address.
//   2. soundoftext, which synthesizes on its own server and hands back an mp3
//      on its own CDN. Not affected by the phone's address at all.
// The first piece is checked against path 1; if that host refuses, the whole
// message is read through path 2 instead. Whichever worked is remembered.

(() => {
  const CHUNK = 180;
  const AID = "read-aloud-player";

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

  // soundoftext names its voices by language and region, and only some of
  // these exist there. A missing one simply means path 2 cannot help in that
  // language, which the log says.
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

  const settings = phoenix.settings.define({
    voice: {
      type: "select",
      title: "Voice",
      description: "The language the voice reads in",
      options: VOICES,
      default: "en",
    },
    speed: {
      type: "select",
      title: "Speed",
      description: "How fast it reads. The second voice path ignores this",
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
  let provider = null;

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

  // Path 1. Asks for the audio and hands back the same URL for the player, so
  // a refused request is known before anything is mounted. Only the first
  // piece is asked twice; the rest go straight to the player.
  async function fromGoogle(part, check) {
    const url = googleUrl(part);
    if (!check || typeof phoenix.fetch !== "function") return url;
    const reply = await phoenix.fetch(url);
    if (!reply.ok) throw new Error("HTTP " + reply.status);
    const bytes = reply.bytes ? reply.bytes() : null;
    const size = bytes && typeof bytes.length === "number" ? bytes.length : 0;
    if (size < 512) throw new Error("only " + size + " bytes");
    return url;
  }

  // Path 2. soundoftext makes the audio on its own server and gives back an mp3
  // on its own CDN, so the phone's own address is never the one being throttled.
  async function fromSoundOfText(part) {
    const voice = SOT_VOICE[settings.voice || "en"];
    if (!voice) throw new Error("no voice for " + (settings.voice || "en"));
    const made = await phoenix.fetch("https://api.soundoftext.com/sounds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "Google", data: { text: part, voice: voice } }),
    });
    if (!made.ok) throw new Error("HTTP " + made.status);
    const answer = made.json();
    const id = answer && answer.id;
    if (!id) throw new Error("no id back");
    for (let tries = 0; tries < 8; tries += 1) {
      await phoenix.sleep(tries === 0 ? 600 : 400);
      const reply = await phoenix.fetch("https://api.soundoftext.com/sounds/" + id);
      if (!reply.ok) throw new Error("HTTP " + reply.status);
      const sound = reply.json();
      if (sound && sound.status === "Done" && sound.location) return String(sound.location);
      if (sound && sound.status === "Error") throw new Error(sound.message || "could not make it");
    }
    throw new Error("not ready");
  }

  // The mp3 for a piece, from the first voice path that answers. A path that
  // worked stays chosen for the rest of this message and for later ones.
  async function resolveUrl(part, state, check) {
    const order = state.provider
      ? [state.provider].concat(["google", "soundoftext"].filter((name) => name !== state.provider))
      : ["google", "soundoftext"];
    let last = "";
    for (const name of order) {
      try {
        const url = name === "google" ? await fromGoogle(part, check) : await fromSoundOfText(part);
        if (provider !== name) log("voice path: " + name);
        state.provider = name;
        provider = name;
        return url;
      } catch (err) {
        last = name + ": " + reason(err);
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

  // QuickJS has no setTimeout; phoenix.sleep is the timer. Every wait and
  // every event checks that its state is still the one speaking, so a stale
  // one does nothing.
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
  }

  function advance(state) {
    if (speaking !== state || state.dead) return;
    state.index += 1;
    play(state);
  }

  // The mp3 for a piece, asked for once and kept while it is being fetched.
  function urlFor(state, index) {
    if (index >= state.parts.length) return Promise.resolve(null);
    if (!state.urls[index]) {
      state.urls[index] = resolveUrl(state.parts[index], state, index === 0);
    }
    return state.urls[index];
  }

  async function play(state) {
    if (speaking !== state || state.dead) return;
    unmount(state);
    if (state.index >= state.parts.length) {
      finish(state);
      return;
    }

    const piece = state.index + 1;
    let url;
    try {
      url = await urlFor(state, state.index);
    } catch (err) {
      warn("no voice for piece " + piece + ": " + reason(err));
      const last = reason(err);
      finish(state);
      toast("Voice host said " + last);
      openInBrowser(googleUrl(state.parts[state.index]));
      return;
    }
    if (speaking !== state || state.dead) return;

    log("piece " + piece + "/" + state.parts.length + ", " + state.parts[state.index].length +
      " characters, " + state.provider);

    try {
      state.player = phoenix.ui.mount("root", {
        kind: "view",
        props: {
          absolute: true,
          width: 1,
          height: 1,
          opacity: 0.01,
        },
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

    // Warm the next piece while this one plays, so a slow voice path does not
    // leave a gap between sentences.
    urlFor(state, state.index + 1).catch(() => {});

    const wait = estimate(state.parts[state.index]);
    phoenix.sleep(wait).then(() => advance(state));
  }

  // Last resort when no voice host will answer for the player: hand the mp3 to
  // the browser, which plays it on the phone's own media player.
  function openInBrowser(url) {
    try {
      phoenix.bridge.invoke(37, 150, { url });
      toast("Playing in your browser");
      return;
    } catch (err) {
      warn("openURL with a field failed: " + reason(err));
    }
    try {
      phoenix.bridge.invoke(37, 150, url);
      toast("Playing in your browser");
    } catch (err) {
      warn("openURL failed: " + reason(err));
      toast("Could not play this out loud");
    }
  }

  async function read(message) {
    const body = spoken(message);
    if (!body) {
      toast("Nothing in that message to read");
      return;
    }
    const text = (lead(message) + body).trim();

    stop();
    const state = {
      parts: pieces(text),
      index: 0,
      player: null,
      dead: false,
      urls: [],
      provider: provider,
    };
    speaking = state;
    const mine = ++generation;

    await play(state);
    if (mine !== generation) return;
  }

  // The player reports when a piece ends; that moves straight to the next one
  // instead of waiting out the estimate.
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
