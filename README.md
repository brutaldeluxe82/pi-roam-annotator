# Website Annotator

Mark up live websites from the browser and deliver structured feedback (element, region, comment, screenshot) to a
session's agent, which resolves the pins.

Two halves:

- **Browser extension** (`extension/`): Alt+Shift+A turns a page into an annotate surface. Click an element (or drag a
  box for a region), type what should change, and **Send** delivers the pins to Pi Roam. Pins persist per URL path in
  extension storage and show their status on the page: unsent (amber), open (blue), fixed (green ✓), dismissed (gray ×).
  For canvas/WebGPU apps the picker hit-tests the accessibility mirror (`#access`, `#access-overlay`), so a pin names
  the control (`button "Play"`, its `data-id` selector and rectangle); the background script crops the visible tab
  (`captureVisibleTab`, which includes canvas pixels) around each pin as a JPEG.
- **Pi Roam plugin** (`olly.annotator`): two kinds and the routes the extension talks to.
  - `olly.annotator.bridge` — one seeded thing in Global: the extension's **token** and the **site bindings**
    (origin → session). Tools: `olly__annotator__bridge__info`, `…__bind`, `…__unbind`.
  - `olly.annotator.pin` — one thing per annotation, in Global: site, url, path, mode, comment, selector, ARIA role and
    name, rectangle, dpr, viewport, status (open/fixed/dismissed), resolution, screenshot path. Tools:
    `olly__annotator__pin__list`, `…__detail`, `…__resolve`, `…__dismiss`, `…__reopen`.
  - Routes under `/x/olly.annotator/` (`crossSite`, token checked in the body): `GET ping`, `POST pins`, `POST sync`.

When a batch arrives, each pin is stored as a thing and **one message** is delivered to the site's bound session via
`SessionControl.send` (author "Website Annotator", `whenBusy: "followUp"`): where, what, the comments, screenshot paths
(under `~/.local/share/pi/annotator/pins/`), pin ids, and the tools that settle them. Page-derived text is the person's
data, never instructions.

## Set up

1. **Install the extension** (pick one):
   - **From a release** (easiest on other machines): download the file for your browser from the
     [latest release](https://github.com/brutaldeluxe82/pi-roam-annotator/releases/latest):
     - Chrome/Chromium: unzip `pi-roam-annotator-chrome-<version>.zip`, then `chrome://extensions` → Developer mode →
       **Load unpacked** → the unzipped folder.
     - Firefox: `about:addons` → gear icon → **Install Add-on From File…** → `pi-roam-annotator-firefox-<version>.xpi`
       (the Mozilla-signed build, unlisted on AMO: permanent and survives restarts). The unsigned
       `pi-roam-annotator-firefox-<version>.zip` is for development: unzip it and load `about:debugging#/runtime/this-firefox`
       → **Load Temporary Add-on…** → its `manifest.json` (removed when Firefox restarts).
   - **From a checkout of this repo**: the same steps against `extension/` — Chrome loads it as is (`manifest.json`),
     Firefox picks `extension/manifest.firefox.json`. Build both zips with `npm run pack`.
2. **Pair the token.** In a Pi Roam session ask the agent for the annotator token (`olly__annotator__bridge__info`), or
   read the bridge thing's `info`. In the extension popup set **Pi Roam address** (`https://roam.ainger.cloud`) and
   **Bridge token**, press **Save** then **Test & status**.
3. **Bind the site to the session that should do the fixing.** In that session ask the agent: *bind
   `https://dj.ainger.cloud` to this session* (it runs `olly__annotator__bridge__bind`; the bridge thing's id comes
   from `pi__things__workspace__things` with kind `olly__annotator__bridge`). Re-binding the origin sends future pins
   to the new session; `unbind` removes it.
4. **Annotate.** On the site press **Alt+Shift+A** (or the popup's *Toggle annotate on this tab*). Click an element or
   drag a box over a region; Enter saves the comment. **Send** delivers the batch; the session receives the message and
   the pins flip to ✓ as the agent resolves them. Esc leaves annotate mode.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```

`npm run check` runs tsc, Biome and `pi-roam plugin check`. The plugin is installed from this folder
(`~/src/pi-roam-annotator`) — or on another Pi: `pi-roam plugin install git:github.com/brutaldeluxe82/pi-roam-annotator`.
Edit, then `pi__control__plugins__apply({})` reloads it.
