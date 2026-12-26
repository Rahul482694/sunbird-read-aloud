// @description Reads a message aloud from its long-press menu
// @version 1.1.0
// @author Rahul482694
// @permissions hooks http
// @platform android

// Read aloud
//
// Adds "Read aloud" to the long-press menu on a message, next to Copy and
// Create Thread. Tapping it speaks the message through Discord's own player
// view, so the sound comes out of the phone the same way a voice message does.
//
// The speech itself comes from Google Translate's text-to-speech endpoint: no
// key, no account, and it speaks Hindi as well as English. A request takes
// about 200 characters, so a longer message is split at sentence ends and the
// pieces are played one after another.
//
// 1.1.0: the first version would not play at all if its own check request
// failed, which is how it behaved on the phone. The check is now only a way to
// pick which Google host to use, and playing never waits on it.

(() => {
  // The same voice on three hosts. They differ by region, and a plugin's own
  // requests can be blocked where Discord's player is not, so the check picks
  // one and playing carries on regardless.
  const HOSTS = ["translate.google.com", "translate.googleapis.com", "translate.google.co.in"];
  const PATH = "/translate_tts";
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
      description: "How fast it reads",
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
  let host = HOSTS[0];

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

  function speechUrl(part, which) {
    const voice = settings.voice || "en";
    const speed = settings.speed || "1";
    return (
      "https://" + (which || host) + PATH +
      "?ie=UTF-8&client=tw-ob" +
      "&tl=" + encodeURIComponent(voice) +
      "&ttsspeed=" + encodeURIComponent(speed) +
      "&q=" + encodeURIComponent(part)
    );
  }

  // Roughly how long a piece takes, for the case where the player never tells
  // us it finished. Google's voice reads about 14 characters a second.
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

  function play(state) {
    if (speaking !== state || state.dead) return;
    unmount(state);
    if (state.index >= state.parts.length) {
      finish(state);
      return;
    }

    const part = state.parts[state.index];
    const url = speechUrl(part, state.host);
    log("piece " + (state.index + 1) + "/" + state.parts.length + ", " + part.length +
      " characters, from " + state.host);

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
      warn("could not mount the player: " + err);
      finish(state);
      openInBrowser(url);
      return;
    }

    const wait = estimate(part);
    phoenix.sleep(wait).then(() => advance(state));
  }

  // Last resort when Discord's player will not take the audio: hand the mp3 to
  // the browser, which plays it on the phone's own media player.
  function openInBrowser(url) {
    try {
      phoenix.bridge.invoke(37, 150, { url });
      toast("Playing in your browser");
      return;
    } catch (err) {
      warn("openURL with a field failed: " + err);
    }
    try {
      phoenix.bridge.invoke(37, 150, url);
      toast("Playing in your browser");
    } catch (err) {
      warn("openURL failed: " + err);
      toast("Could not play this out loud");
    }
  }

  // Which host to ask. This is a choice, never a gate: if the plugin cannot
  // make its own request at all, the first host is used and playing goes ahead,
  // because Discord's player is a different path to the same audio.
  async function pickHost(state) {
    if (typeof phoenix.fetch !== "function") {
      warn("no fetch in this build, so the first host is used unasked");
      state.host = HOSTS[0];
      return;
    }
    let last = "";
    for (const candidate of HOSTS) {
      try {
        const reply = await phoenix.fetch(speechUrl(state.parts[0], candidate));
        const bytes = reply.bytes ? reply.bytes() : null;
        const size = bytes && typeof bytes.length === "number" ? bytes.length : 0;
        log("check " + candidate + ": HTTP " + reply.status + ", " + size + " bytes");
        if (reply.ok && size >= 512) {
          state.host = candidate;
          return;
        }
        last = "HTTP " + reply.status + ", " + size + " bytes";
      } catch (err) {
        last = String(err && err.message ? err.message : err);
        warn("check " + candidate + ": " + last);
      }
    }
    warn("no host answered the check: " + last);
    state.host = HOSTS[0];
    state.checkFailed = last;
  }

  async function read(message) {
    const body = spoken(message);
    if (!body) {
      toast("Nothing in that message to read");
      return;
    }
    const text = (lead(message) + body).trim();

    stop();
    const state = { parts: pieces(text), index: 0, player: null, dead: false, host: host };
    speaking = state;
    const mine = ++generation;

    await pickHost(state);
    if (mine !== generation) return;

    host = state.host;
    if (state.checkFailed) {
      toast("Voice host said " + state.checkFailed);
    }
    play(state);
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
    warn("no playFinished events: " + err);
  }

  const removeRead = phoenix.ui.addMessageAction({
    label: "Read aloud",
    icon: "res://ic_mana_chat_speak",
    priority: 10,
    onPress(ctx) {
      read(ctx && ctx.message).catch((err) => warn("read failed: " + err));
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
