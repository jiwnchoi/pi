# pi-path-links

Makes file paths clickable across Pi even when narrow windows wrap them across lines:

1. **OSC 8 hyperlinks across wrapped lines**: Wraps detected file paths (`~/...`, `/...`, and relative file paths) in OSC 8 `file://` hyperlinks with unique IDs so `@earendil-works/pi-tui`'s `wrapTextWithAnsi` preserves clickable links on every wrapped line.
2. **Smart middle truncation on narrow lines**: When a single-line path (such as `edit ~/.../input-condense.ts (13 lines)`) exceeds the pane width, middle-truncates it (`~/…/extensions/input-condense.ts`) so it stays on one line while the OSC 8 target still points to the full absolute path.
