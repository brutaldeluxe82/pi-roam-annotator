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
