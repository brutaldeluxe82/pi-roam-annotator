## [0.3.0]

### Changed

- The popup's session picker is **fzf-like**: type to fuzzy-filter sessions (subsequence match, ranked by consecutive
  and word-start matches, matched letters highlighted in the session name and project), move with Up/Down, bind with
  Enter, clear the query with Esc. A refresh button reloads sessions, and the tab's bound session starts as the active
  row. The row list is a listbox with working dot and bound check.
- The popup and the in-page overlay are restyled **flat with Pi Roam's own design tokens**: graphite canvas and surface,
  cerulian-blue accent, hairline `border-edge` borders, small radii, no shadows, and Pi's UI font stack (Niphra Sans /
  Helvetica Neue / Arial).

## [0.2.0]

### Changed

- Routing is **per browser tab** now, not per site origin: the extension gives each tab a random token for the browser
  session and the popup has a **This tab sends feedback to** session picker (sessions grouped by project, newest first).
  Several tabs of the same site can feed different sessions at once. A binding lasts until the tab closes (the
  background removes it in Pi on `tabs.onRemoved`; a Chrome prerender tab swap keeps its token).
- Host/site bindings are dropped: the bridge keeps the token, and `olly.annotator.tab` things (in Global) hold the tab
  bindings. `olly__annotator__bridge__bind` / `unbind` are gone; `olly__annotator__bridge__info` answers the token and the
  bound tabs.
- New token-authed routes: `POST /x/olly.annotator/sessions`, `POST /x/olly.annotator/bind-tab`,
  `POST /x/olly.annotator/unbind-tab`; `POST pins` and `POST sync` take the tab token.

## [0.1.2]

### Added

- Extension icon: the Pi Roam pixel logo on a dark rounded tile (16, 32, 48 and 128 px), used in the toolbar, the
  add-ons list and the popup header. `scripts/make_icons.py` renders the PNGs.

## [0.1.1]

### Fixed / Changed

- Annotate mode leaves nothing behind: the overlay host is removed from the page when it exits (Esc or Exit), instead of
  staying in the DOM.
- Polished the extension UI in both browsers (Firefox in particular): the overlay resets inherited page styles in its
  shadow root and styles every control itself, pins follow scrolling from a viewport-anchored host, and the hint bar,
  editor, pin cards, markers and popup got a consistent dark theme.
- Clicking outside an open comment box cancels it; page pointer and keyboard shortcuts stay quiet while annotating.

## [0.1.0]

### Added

- First version: the `olly.annotator.bridge` (token + site-to-session bindings) and `olly.annotator.pin` kinds, their
  agent tools (`bridge` info/bind/unbind; `pin` list/detail/resolve/dismiss/reopen), and the cross-site routes
  `/x/olly.annotator/{ping,pins,sync}` the browser extension posts to.
- A batch of pins is stored as things in Global and delivered as one message to the site's bound session
  (`SessionControl.send`); cropped screenshots are kept under `~/.local/share/pi/annotator/pins/`.
- Browser extension (`extension/`): Alt+Shift+A annotate mode, element picker that understands the `#access`
  accessibility mirror, drag-a-region, comment editor, per-path pins in storage, screenshot crop via
  `captureVisibleTab`, send, and live pin status sync (open / fixed / dismissed).
