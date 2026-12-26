# sunbird-read-aloud

Read aloud: a Sunbird plugin that speaks a message from its long-press menu.

## Which file to install

**Install `read-aloud-2.4.0.js`.** It is the newest build: the 2.2.0 press path, unchanged, with auto-read beside it.

https://rahul482694.github.io/sunbird-read-aloud/read-aloud-2.4.0.js

`read-aloud.js` stays on **2.2.0** as the fallback. If 2.4.0 misbehaves, install this one instead and you are back to the version that works.

https://rahul482694.github.io/sunbird-read-aloud/read-aloud.js

**Do not install `read-aloud-2.3.0.js`.** Manual playback regressed in that build, so a press can go silent. It is kept only for reference.

`node-probe.js` and `here-probe.js` are one-off log probes for diagnosing what the plugin can see. They do nothing but write log lines and can be removed after use.
