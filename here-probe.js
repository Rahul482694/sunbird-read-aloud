// @description Logs the channel you have open, for one test
// @version 1.0.0
// @author Rahul482694
// @permissions gateway
// @platform android

// Here probe
//
// One question: does this build know which channel is on screen? It logs
// phoenix.here() at the start, then once a second whenever the answer changes,
// and again for every new message. So opening a channel, switching channel and
// going back to the channel list each leave their own line.

(() => {
  const TAG = "[hereprobe]";

  function log(text) {
    try {
      phoenix.log.info(TAG + " " + text);
    } catch {}
  }

  function fail(err) {
    return String((err && err.message) || err);
  }

  let stopped = false;
  let last = null;

  function read() {
    if (typeof phoenix.here !== "function") return { missing: true };
    try {
      return phoenix.here() || {};
    } catch (err) {
      return { threw: fail(err) };
    }
  }

  function line(here) {
    if (here.missing) return "this build has no phoenix.here()";
    if (here.threw) return "phoenix.here() threw: " + here.threw;
    return "open channel " + (here.channelId === null ? "none (channel list)" : here.channelId) +
      ", server " + (here.guildId === null ? "none" : here.guildId) +
      ", you " + (here.userId === null ? "unknown" : here.userId);
  }

  log("start. platform " + phoenix.platform + ", here is " + (typeof phoenix.here));
  const first = read();
  last = line(first);
  log(last);

  if (first.missing) {
    log("nothing more to test on this build: update Sunbird to v0.8.5 or newer, then run this again");
    return;
  }

  (async () => {
    while (!stopped) {
      await phoenix.sleep(1000);
      if (stopped) break;
      const now = line(read());
      if (now !== last) {
        last = now;
        log("changed: " + now);
      }
    }
  })();

  try {
    if (phoenix.gateway && phoenix.gateway.messageCreate) {
      phoenix.on(phoenix.gateway.messageCreate, (message) => {
        const here = read();
        const open = here && here.channelId ? here.channelId : "none";
        const same = here && here.channelId && message && here.channelId === message.channel_id;
        log("message in " + (message && message.channel_id) + ", open channel " + open +
          (same ? " (same, so it would be read)" : " (different, so it stays silent)"));
      });
    } else {
      log("no messageCreate event in this build");
    }
  } catch (err) {
    log("no message events: " + fail(err));
  }

  phoenix.onUnload(() => {
    stopped = true;
    log("stopped");
  });
})();
