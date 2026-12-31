# UI implementation details

Implementation and measurement notes behind the interface described in the README: the frameless window, the icon pipeline, the settings resolution point, the i18n layer, the light/dark theme and the viewer status state machine.

> Docs index: [docs/README.md](README.md) · 中文: [docs/README.zh-CN.md](README.zh-CN.md)

## User interface

The window is a **three-state machine** (`home` → `publish` | `watch`) plus a **settings overlay**. Only one `BroadcastVideo` instance is ever mounted, so the two roles are structurally mutually exclusive: a publisher cannot be a viewer at the same time, and the app cannot sit in two rooms at once.

| View | What it shows |
| --- | --- |
| **home** | Two role cards: *Create a room* / *Join a room*, plus a one-line note that only one role can be active at a time |
| **publish** | The room code, a copy-invite-link button, the connected-peer count, the local camera preview, *Start/Stop streaming* and *End and return* |
| **watch** | The room-code input, then the remote stream with *Mute* / *Leave room*, plus the live status line |
| **settings overlay** | Bootstrap nodes, local DHT port, the "behind a firewall" switch, the interface-language switch, the theme switch, the currently effective values with their source, and *Save* / *Restart to apply* |

The settings overlay is a **floating layer inside the page body** (`position: absolute`, `z-index: 30`) rather than a fourth view — a fourth view would unmount the room component and tear down the P2P link and the running broadcast. Verified: with the overlay open, playback keeps advancing (`t=112.56 → 119.29` over 6 s).

**Look and feel**: the "A minimal white" design was chosen by the user. Background `#fbfbfa`, surfaces `#ffffff`, text `#16161a`, a single blue accent `#2f5bff`, hairline borders `#e7e7e3`, no shadows, 10/14 px radii. Icons are inline SVG (`src/renderer/components/AppIcon.vue`) so the packaged app needs neither an icon font nor a CDN. A dark palette over the same design system was added later — see [Theme](#theme).

**Frameless window and window controls**: the native title bar and the OS frame are gone (`frame: false`, `roundedCorners: false`), so the top bar *is* the title bar. It is a drag region (`-webkit-app-region: drag`); every interactive element inside it (`button`, `input`, the status pill, the window buttons) opts back out with `no-drag`. To the right of *Settings* sit three self-drawn window buttons — minimize / maximize-restore / close — and the close button turns red on hover, as on Windows. Their state comes from `WINDOW_STATE` events pushed by the main process (`maximize` / `unmaximize` / `enter-full-screen` / `leave-full-screen`), not from polling, and double-clicking the top bar toggles maximize.

A frameless window has no system resize frame, so the renderer draws its own 8 resize edges (`.rz` for n/s/e/w/ne/nw/se/sw). Pressing an edge forwards the cursor position to the main process, which shifts `win.setBounds()` by the cursor delta and clamps to the minimum size (960×600). Measured on the packaged build: dragging the east edge +120 px grew the viewport from 1200 to 1320, and dragging it back by 600 px clamped at exactly 960.

Measured on the packaged build: the OS window has no system menu (`WS_SYSMENU` absent), and the client area carries no visible border — the top bar starts at the very first pixel of the window; only the standard Windows drop shadow remains around it.

Control experiment: two white 400×300 windows in one process, one `frame: true` and one `frame: false`, sampled pixel by pixel over 4 px in and out of `DwmExtendedFrameBounds` (the real visible edge). On the `frame: true` window the first visible row inside the edge is the native title-bar band `(0,0,0)`; on the `frame: false` window that same position is already the content color `(255,255,255)`. Outside the edge both windows show the same drop-shadow transition (a one-pixel `(42,42,42)` / `(49,49,49)` step, then the desktop background beyond) — no extra border line.

**Application icon**: the top-left corner shows the app icon instead of a wordmark. There is a single design source, `src/renderer/assets/hecate-icon.svg` (512×512: a rounded-square badge with a blue gradient `#5b81ff → #1d3ccc` and a white broadcast mark — a dot plus two arcs). `scripts/make-icon.js` renders that SVG with Electron's own Chromium and writes `build/icon.png` (512×512), a multi-size `build/icon.ico` (16/32/48/64/128/256, hand-written ICO container) and `public/favicon.ico`. The packaged exe takes the icon from `build.win.icon`; in development the window icon points at `build/icon.png`.

**Maximizing the video**: the stage-bar button switches the room between normal and maximized. Maximizing **hides the room header** and lets the stage take the remaining space — it deliberately does **not** use `position: fixed`, so the top bar and the *End & return* / *Leave room* buttons stay reachable. Measured on the packaged build (viewport 1184×827): `.room-head` goes from `h=37` to `display:none`, `.stage` grows from `640` to `703` px, `.topbar` stays at `h=57`, and the viewer's playback position keeps advancing (`t=67.43`).

**Room codes**: 6 characters from Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ` — no `I`/`L`/`O`/`U`), generated with `crypto.getRandomValues`. 32⁶ ≈ 1.07 billion combinations. `normalizeRoomInput()` strips whitespace and a `hecate://` prefix, upper-cases 6-character codes, and leaves other lengths alone (so older room names such as `r1` still work). The `#secret` suffix is never case-folded. Publisher and viewer call the same function, so a hand-typed `audpbg` matches `HECATE_ROOM_ID=audpbg`.

### Settings

Settings live in `<userData>/hecate.settings.json` (the userData dir is used because the directory next to the exe is not writable under Program Files).

| Setting | Environment variable | Default |
| --- | --- | --- |
| Bootstrap nodes | `HECATE_DHT_BOOTSTRAP` | empty = hyperdht's built-in public nodes |
| Local DHT port | `HECATE_DHT_PORT` | empty = auto |
| "Behind a firewall" | `HECATE_DHT_FIREWALLED` | off |
| Interface language | — (renderer `localStorage`, see below) | English |
| Interface theme | — (renderer `localStorage`, see below) | Light |

**Resolution order** (highest wins), resolved in exactly one place (`resolveSettings()` in `src/main/settings.js`), so the values the settings page displays and the values the process actually runs on can never disagree:

| Rank | Source | Meaning |
| --- | --- | --- |
| 1 | `external` | Environment variables injected at launch — a scripted caller that asked for something explicitly should not be overridden by the GUI |
| 2 | `settings` | Values saved in the settings page. **An explicitly empty value counts as saved** ("leave it blank = use the default public nodes"), so the check is on *key presence*, not on the value |
| 3 | `config` | `hecate.config.json` next to the app (the old, file-only configuration path) |
| 4 | `default` | The built-in default |

Each item shows its own source in the UI (*from launch parameter* / *from the settings page* / *from hecate.config.json* / *default value*), and items overridden by launch parameters are listed explicitly.

**Settings apply after a restart**, not live. The DHT is a lazily created, process-wide singleton; swapping the bootstrap nodes means replacing the whole DHT instance, and doing that during a broadcast would interrupt the room. The settings page therefore persists the values and offers a *Restart to apply* button.

### Interface language

The interface ships in **English by default** and can be switched between **English** and **中文** from the settings overlay (*Interface language*). The choice is applied **immediately**, with no restart needed — which makes it the one exception to the rule above.

| Aspect | Behaviour |
| --- | --- |
| Default | `en` (English). No stored preference, or an unreadable stored value, falls back to English |
| Storage | The renderer `localStorage` key `hecate.lang` — deliberately **not** part of the `external > settings > config > default` chain, because the language is a renderer concern and writing it into `process.env` would be meaningless |
| Coverage | Every user-facing string in the renderer: views, buttons, placeholders, status lines, empty states, tooltips and validation errors |
| `<html lang>` | Kept in sync (`en` / `zh-CN`) so assistive technology and CSS `:lang()` rules follow the active language |
| Switching while in a room | A plain re-render. The room component is **not** unmounted, so the P2P link and a running broadcast are unaffected |

The dictionary lives in `src/renderer/lib/i18n.js` — a hand-written `en` / `zh` dictionary plus a reactive `lang` state, so `{{ t('key') }}` inside a template re-renders as soon as the language changes. No third-party i18n dependency was added, to keep the Electron package small and the build configuration-free.

Validation errors raised by the main process used to be Chinese sentences. They are now structured `{ code, value }` records (`err.bootstrapHostMissing`, `err.bootstrapPortInvalid`, `err.dhtPortInvalid`), translated by the renderer in the active language; the same failure therefore reads `Bootstrap node "abc:99999" has an invalid port` in English and `引导节点「abc:99999」的端口无效` in Chinese. Errors coming from the system (a failed write, for instance) are still shown verbatim.

### Theme

The interface ships with a **light** theme (the original "A minimal white" look) and can be switched to a **dark** theme or to **follow the system** from the settings overlay (*Theme*). Like the language, the switch applies **immediately** — no restart, and the room component is never unmounted, so a running broadcast or playback is unaffected.

| Aspect | Behaviour |
| --- | --- |
| Options | `light` / `dark` / `system` |
| Default | `light` — the interface keeps the current white appearance for anyone who has not chosen otherwise |
| Storage | The renderer `localStorage` key `hecate.theme`, holding the **preference**; the resolved theme (`light`/`dark`) is derived from it and written to `<html data-theme>` |
| `system` | Resolved through `matchMedia('(prefers-color-scheme: dark)')`; the `change` event is subscribed, so flipping the OS theme re-themes the app right away |
| Switching while in a room | A re-render only. The room component is **not** unmounted, so the P2P link and a running broadcast are unaffected |

**One stylesheet, two palettes.** `src/renderer/assets/styles.css` keeps the whole design system in CSS custom properties. The dark theme is a single `:root[data-theme='dark']` block that overrides those variables — no second stylesheet, no duplicated rules:

```
:root[data-theme='dark'] {
  --bg: #0e0f13;  --surface: #171920;  --surface-2: #20232c;
  --ink: #e9ebf0; --ink-2: #b6bac6;     --muted: #8b90a0;
  --accent: #4d78ff;  --danger: #f07171;  --success: #4ec79a;  --warning: #e2a95c;
  ...
}
```

Every colour that used to be hard-coded to a light value was lifted into a variable first (danger-button borders and hover, the live/warn status-pill borders, the info notice, the toast, the switch knob, the segmented-control active background), otherwise those few elements would have stayed light inside the dark theme.

**First paint.** `index.html` carries a small inline script in `<head>` that writes `data-theme` before the first paint, so the page content itself is already dark when it first appears. That script does **not** implement the light/dark/system rules itself — it calls the shared core `src/renderer/lib/theme-core.js`, which a small Vite plugin (`hecateThemeCore` in `vite.config.mjs`) injects **verbatim** into the same `<head>`. The core is written as a classic script (no `import`/`export`) precisely so it can be inlined without any string surgery; string surgery would amount to a second implementation. At runtime `src/renderer/lib/theme.js` calls the same `window.__hecateThemeCore`, so the resolution rules exist in exactly **one** place. `scripts/theme-core-check.js` enforces this: it evaluates the core and the first-paint script in a sandbox (three preferences × dark/light system), asserts that `theme.js` has no branch of its own, and asserts that `dist/index.html` really carries the inlined core.

Note this is a code-order argument, not a measured first-frame capture: no frame-by-frame recording of the launch was taken.

**Window background.** The frameless window exposes the window background wherever the page does not paint, so it has to follow the theme too. The main process seeds it from `<userData>/hecate.theme` — a one-word file the renderer writes on every theme change. The file holds the **preference** (`light` / `dark` / `system`), not the resolved value: storing the resolved value would freeze *follow the system* into whichever colour the system happened to have at that moment. When the file is missing the seed is **light** — the same default the renderer uses — so the first frame of the window matches the interface instead of showing a dark window around a light page. A stored `system` is resolved in the main process through `nativeTheme.shouldUseDarkColors`. The renderer then pushes the preference *and* the resolved theme over the `app:setBackground` IPC (`window.main.setWindowBackground(pref, resolved)`), which calls `win.setBackgroundColor()` and rewrites the file with the preference. The main process cannot read the renderer's `localStorage`, so the file plus the push is what makes the choice authoritative.

**Contrast.** Two scripts are in the repo, and both take the palette **out of `src/renderer/assets/styles.css`** — `scripts/lib/theme-tokens.js` parses the `:root` and `:root[data-theme='dark']` blocks:

- `scripts/contrast-check.js` computes the WCAG contrast ratio for every pair it lists, and exits non-zero when a pair falls below its threshold (4.5:1 for text, 3:1 for UI blocks). A pair that does not exist in the stylesheet is a hard error, not a silent pass.
- `scripts/contrast-pairs.js` compares the two palettes pairwise: for each kind of text, the dark ratio must be **at least** the light one. The light theme is the design the user picked, so the dark theme must never be the harder one to read.

Reading the CSS is what makes these scripts trustworthy. They used to carry their own hex values, and those had drifted: `#1f7a5c` and `#8a5a12` were not in the stylesheet at all (the real values are `#1f8a5f` and `#b4741a`), and the drift flattered the light palette (5.25:1 / 5.91:1 instead of 4.32:1 / 3.85:1). Because the values were hard-coded, editing the stylesheet moved nothing: after changing `--success` and `--warning`, both scripts still printed `ALL OK`. With the tokens read from the CSS, the same edit makes `contrast-check.js` exit non-zero, and renaming a variable makes it fail naming the missing variable.

**Known limitations (light theme).** A few greys and status colours of the light palette sit below the 4.5:1 AA threshold. They are part of the original design the user picked and pre-date the dark theme, so they are recorded here rather than quietly excluded. `scripts/contrast-check.js` lists them with a **baseline**: the ratio may not fall below it, so the palette can be improved but not silently degraded.

| Pair | Ratio | AA | Baseline |
| --- | --- | --- | --- |
| light `--faint` on `--bg` | 2.69:1 | 4.5 | 2.6 |
| light `--faint` on `--surface` | 2.79:1 | 4.5 | 2.7 |
| light `--success` on `--surface` | 4.32:1 | 4.5 | 4.2 |
| light `--success` on `--success-soft` | 3.88:1 | 4.5 | 3.8 |
| light `--warning` on `--surface` | 3.85:1 | 4.5 | 3.7 |
| light `--warning` on `--warning-soft` | 3.53:1 | 4.5 | 3.4 |
| light `--seg-on-bg` on `--surface-2` | 1.10:1 | 1.5 | 1.0 |

`node scripts\contrast-check.js --strict` turns those known limitations into failures as well.

Five values were corrected because the scripts said so:

| Value | Before | After | Ratio |
| --- | --- | --- | --- |
| `--faint` (dark) | `#6a6f7e` | `#7b8292` | 3.50:1 → 4.56:1 on `--surface` |
| `--placeholder` (light) | `#9a9aa4` | `#757575` | 2.79:1 → 4.61:1 on `--surface` |
| `--accent` (dark) | `#4d78ff` | `#3f5fe6` | white on accent 3.86:1 → 5.26:1 |
| `--placeholder` (dark) | `#8b90a0` | `#9aa0b0` | 5.51:1 → 6.71:1 |
| `--ink` (dark) | `#e9ebf0` | `#f3f5f9` | 16.06:1 → 17.55:1 on `--bg` |

The light placeholder is worth a note: the light theme never had a placeholder rule of its own (it used the browser default), and the first round of the theme work gave it `var(--faint)` = `#9a9aa4`, which was *worse* than the browser default — hence the dedicated `--placeholder` variable and the value above. Two further dark values were raised for the same reason: `--accent-desc-ink` (the primary role-card description) is `rgba(255,255,255,0.92)` in dark instead of the light theme's `0.82` (4.72:1 on the accent), and `--seg-on-bg` was moved from `#313644` to `#454e63` so the selected segment separates from its track (1.30:1 → 1.89:1, with the selected label at 6.98:1). The status bar got its own `--statusbar-ink` variable because its 11.5 px type is the smallest in the app.

A vision pass over the dark screenshots was run several times; it kept pointing at the smallest grey text (the status bar, the placeholders, the note under the cards), and every one of those was raised afterwards. The vision model's ratio estimates disagreed with the computed styles (it called a 6.71:1 placeholder "below 4.5:1"), so the last word went to a **pixel-level** measurement instead: `scripts/text-contrast-pixels.js` measures each element's box, samples the pixels that are actually on screen, and compares the most common colour in that box (the background) with the colour of the text strokes.

How the text colour is picked: the pixels whose distance from the background is at least **90 %** of the largest distance found in that box, then the per-channel median of those. The threshold is not cosmetic — at 60 % the box is full of half-covered anti-aliased pixels and the median comes out lighter than the real colour (`--muted`, declared `rgb(109, 109, 120)`, measures `rgb(146, 146, 154)` → 3.09:1 at 60 %, and `rgb(109, 109, 120)` → 5.11:1 at 90 %). At 90 % the measured colour equals the declared colour exactly, in both the light and the dark palette, and in both the grayscale- and subpixel-antialiased rendering.

The script also refuses to report a ratio it cannot stand behind: it compares the most common colour in the box with the background from the computed styles, and it rejects a box where one flat colour covers more than 20 % of the pixels (that is a broken capture, not text). In the environment these numbers were taken in, CDP's `Page.captureScreenshot` painted large black "bad tiles", so the numbers were taken with `--screen`, which grabs the window's pixels straight off the desktop; the CDP path reported "screenshot incomplete" instead of a number.

| Element | Light | Dark |
| --- | --- | --- |
| `.home-title` (24 px) | 17.43:1 | 17.55:1 |
| `.home-note` (12 px) | 2.69:1 | 4.97:1 |
| `.statusbar` (11.5 px) | 5.11:1 | 7.46:1 |
| `.theme-now` (11.5 px) | 5.11:1 | 5.51:1 |
| `.setting-desc` (12.5 px) | 5.11:1 | 5.51:1 |
| `.join-input` placeholder (14 px) | 4.61:1 | 6.71:1 |
| `.seg-btn` not selected (12.5 px) | 4.64:1 | 4.93:1 |
| `.seg-btn` selected (12.5 px) | 18.04:1 | 7.49:1 |
| `.role-card.is-primary .role-desc` (12.5 px) | 3.87:1 | 4.58:1 |
| `.role-card:not(.is-primary) .role-desc` (12.5 px) | 5.11:1 | 5.51:1 |

**Not every measured value reaches 4.5:1.** Two are below it, and both are the light palette's known limitations listed above: `.home-note` at 2.69:1 (the `--faint` on `--bg` pair, 2.69:1 in the stylesheet as well) and the primary role card's description at 3.87:1 (`--accent-desc-ink` at 0.82 alpha over `--accent`, 4.00:1 in the stylesheet; the rendered pixels are the composited `rgb(213, 222, 255)`). Every other measured pair is at or above the AA threshold. The light theme's `.theme-now` used to be the failing one (2.79:1) — it is a line this change introduced — and was moved from `--faint` to `--muted`; it now measures 5.11:1.

The script also has a `--placeholder` mode that reads the `::placeholder` colour instead of the painted pixels, so a filled input is not measured as if it were a placeholder: an empty `.join-input` measures 4.61:1 in the light theme and 6.71:1 in the dark one; after typing into it, the pixel mode measures the typed text (`rgb(22, 22, 26)`, 18.04:1) and says so in its output, while `--placeholder` still reports 4.61:1.

Measured with the CDP sequence `scripts/theme-check.json` on a fresh profile. The sequence resets `hecate.lang` / `hecate.theme` in `localStorage` and reloads first, so running it twice in a row gives the same result (it used to depend on the previous run's state):

| Action | Result |
| --- | --- |
| Fresh start | `theme=light`, `stored=light`, body `rgb(251, 251, 250)`, body ink `rgb(22, 22, 26)` |
| *Dark* | `theme=dark`, `stored=dark`, `colorScheme=dark`, body `rgb(14, 15, 19)`, body ink `rgb(243, 245, 249)`, top bar `rgb(23, 25, 32)`, card `rgb(23, 25, 32)`, active segment `rgb(69, 78, 99)` |
| *Follow system* | `stored=system` — the **preference** is stored, not the resolved value — resolved `dark` while the system prefers dark |
| System switched to dark | `theme=dark`, `prefersDark=true`, body `rgb(14, 15, 19)` |
| System switched to light | `theme=light`, `prefersDark=false`, body `rgb(251, 251, 250)` — the `matchMedia` listener follows in real time |
| *Light* | `stored=light`, body `rgb(251, 251, 250)`, card `rgb(255, 255, 255)` |
| Reload | `stored=light` still applied — the choice survives a restart |

Pixel sampling of the rendered screenshots (`scripts/pixel-probe.js`, decoding the PNG in-process) agrees with the computed styles: page background `rgb(251, 251, 250)` → `rgb(14, 15, 19)`, top bar `rgb(255, 255, 255)` → `rgb(23, 25, 32)`, primary role card `rgb(63, 95, 230)` in dark.

### Danmaku (viewer chat)

The video stage carries a danmaku layer (`src/renderer/components/DanmakuLayer.vue`), mounted inside the stage element of `BroadcastVideo.vue`.

| Aspect | Behaviour |
| --- | --- |
| Default state | Collapsed into a single *Say something…* button **in the stage toolbar, immediately to the right of the danmaku on/off switch** (it used to float in the bottom-left corner of the picture); clicking it expands the input row |
| Collapsing the input row | Three ways: the **×** button at the right end of the input row, **Esc**, or clicking the toolbar button a second time (it is a toggle, reads *Close* and highlights while expanded). Collapsing **keeps the draft** so an accidental close does not lose the text |
| With the danmaku display off | The *Say something…* button and the input row are both hidden — there is nothing on screen to chat about, so the entry point goes away too |
| Nickname | Stored in `localStorage` under `hecate.nick`, trimmed to 24 characters; the input field has `maxlength="24"` |
| Text field | `maxlength="100"`; Enter sends |
| Draft handling | The draft is cleared **only after** the main process confirms the send (`ok = true`); a rate-limited or failed send leaves the text in place so it can be edited and resent |
| Sending state | The button reads *Sending…* and both the text field and the button are disabled while the main process has not answered yet |
| Pointer events | The danmaku layer itself is `pointer-events: none`, so it never blocks the picture or the stage toolbar; only the input row and the open button are `pointer-events: auto` |
| Text rendering | Vue text interpolation only — `v-html` is used nowhere, so a message coming from another node can never inject markup |
| Layout | 6 lanes × 24 px, starting 6 px below the top of the stage; the least recently used lane is chosen |
| Capacity | At most 30 danmaku on screen (the oldest is pushed out); the message list kept in memory is capped at 200 entries in `BroadcastVideo.vue` |
| Lifetime | 8.2 s per message, then it is removed |
| Animation | 8 s linear horizontal travel, driven by `100cqw` (container-query units) rather than `100vw`, because the stage is narrower than the window |
| Reduced motion | **Not honoured** — the danmaku keeps travelling even when the system reports `prefers-reduced-motion: reduce`. The danmaku is a content stream, not decoration: pinned to the top-left it would pile up and cover the picture. (Fixed 2026-12-31, after it was seen stuck on the left on a machine with animation effects switched off.) |
| Full screen | The danmaku layer stays **visible** in full screen; the input row and the open button are on the full-screen hidden list — the switch button stays visible on purpose, so the danmaku can still be turned off while watching full screen |
| Display switch | The stage toolbar carries a danmaku switch (next to *Mute* / *Full screen*). Off = nothing is shown on screen; the messages are still received and can still be sent — this is a display switch, not a mute. The state is kept in `localStorage` under `hecate.danmaku` (default: on) |
| Transport support | P2P only. `chatCanSend` is `transport === 'p2p' && !!roomId`; in WS mode the layer states *Chat is not available in WebSocket mode (P2P only)* and the send button stays disabled |
| Failures | A rate-limited or failed send shows a short message (`You are sending too fast…` / `Message could not be sent`) instead of failing silently |
| Mixed-version room | When no peer in the room announces danmaku support, the main process rejects the send with `unsupported` and the interface says *No node in this room supports chat (others may be on an older version)* — this is the capability-bit mechanism, see `docs/protocol.md` |

The layer also receives the danmaku of the publisher's own window — the filter is by room id only, not by role.

The parent pushes new messages into the **same** array in place, so the layer watches the list with `deep: true`. Without it the watcher never fires and not a single danmaku would appear on screen.

While the switch is off the layer clears the danmaku already on screen (no leftovers drifting on) and stops adding new ones. The messages are still received and still counted as seen, so switching back on does not release the backlog all at once.

**Note on verification**: the checks performed for this feature are the rendered DOM text, the `getBoundingClientRect` geometry and the computed styles, collected by a throwaway local probe that mounts the real `BroadcastVideo.vue` (the probe is not part of the repository). **No pixel-level visual inspection was done** — the screenshot path of that probe returned unreadable frames, so the colours and the overall look of the layer were never checked.

### Status semantics

The viewer status line distinguishes three states that are easy to conflate:

| State | Meaning |
| --- | --- |
| *Connected, waiting for stream data…* | The `MediaSource` channel is open — **this does not mean media arrived** |
| *Media received, waiting to play…* | At least one non-empty media fragment has been appended |
| *Playing the live stream* | The browser actually decoded and is playing (`<video>` fired `playing`) |

Previously the status flipped to "receiving" as soon as the `MediaSource` opened, which reported a successful stream even when nothing had been received. The state machine now goes `joining → buffering → receiving → playing`, and the green indicator dot only lights up in the last two.
