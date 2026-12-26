// @description Logs what the plugin API sees while you move around, for one test
// @version 0.1.0
// @author Rahul482694
// @permissions hooks
// @platform android

// Node probe
//
// Nothing but log lines: no screen, no sound, no requests. It watches the nodes
// the app creates and the view events it fires, so we can see whether the open
// channel is visible to a plugin.

(() => {
  const P = "[nodeprobe] ";
  let nodes = 0;
  let events = 0;
  const LIMIT = 400;

  function log(text) {
    try {
      phoenix.log.info(P + text);
    } catch {}
  }

  function quote(value) {
    if (value === null || value === undefined) return "null";
    return JSON.stringify(String(value));
  }

  function describe(node) {
    const parts = ["created", "id=" + String(node.id)];
    parts.push("kind=" + (node.kind === null || node.kind === undefined ? "null" : String(node.kind)));
    parts.push("a11y=" + quote(node.accessibilityId));
    parts.push("parent=" + String(node.parent));
    parts.push("children=" + String(node.children ? node.children.length : 0));
    if (node.list !== null && node.list !== undefined) parts.push("list=" + String(node.list));
    if (node.sheet !== null && node.sheet !== undefined) parts.push("sheet=" + String(node.sheet));
    if (node.on && node.on.length) parts.push("on=" + node.on.join(","));
    return parts.join(" ");
  }

  log("loaded");

  try {
    phoenix.ui.onNode({ prefix: "" }, (node) => {
      nodes += 1;
      if (nodes > LIMIT) return;
      log(describe(node));
    });
    log("watching nodes");
  } catch (err) {
    log("onNode failed: " + String(err && err.message ? err.message : err));
  }

  const names = ["press", "rowLongPress", "rowClick", "rowDoubleTap", "dismiss"];
  for (const name of names) {
    try {
      phoenix.ui.onEvent(name, (ev) => {
        events += 1;
        if (events > LIMIT) return;
        log(
          "event " + name +
          " a11y=" + quote(ev.accessibilityId) +
          " channel=" + quote(ev.channelId) +
          " message=" + quote(ev.messageId) +
          " node=" + String(ev.node)
        );
      });
    } catch (err) {
      log("onEvent " + name + " failed: " + String(err && err.message ? err.message : err));
    }
  }

  log("listening");
})();
