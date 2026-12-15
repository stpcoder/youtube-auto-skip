# Changelog

## Unreleased

- Adds an HLS media downloader. Pages that play HLS show a **Save video** button; an extension page streams the segments to disk with the File System Access API, remuxes MPEG-TS to fragmented MP4 through `mux.js`, and can keep the original MPEG-TS. Includes AES-128 decryption, signed-playlist refresh, pause/resume/retry and partial-file recovery for multi-gigabyte videos. See [media download](MEDIA_DOWNLOAD.md).
- Media download reliability: segments are validated before writing (HTML error pages, truncated bodies and wrong containers are retried, not saved), disguised MPEG-TS segments with a fake image header are unwrapped, 206 byte-range responses are sliced correctly, a refreshed playlist keeps the chosen quality and is checked to be the same video, concurrent expiries share one refresh, a stopped download now really keeps its partial file, retry continues from the last whole segment, fMP4 init segments are rewritten when they change, `#EXT-X-GAP` is honored, and separate-audio renditions are flagged.
- Media download rate limiting: HTTP 429 (and 503 with `Retry-After`) now slows the whole job down (shared concurrency limit halved, `Retry-After` honored, gradual recovery) instead of every worker retrying on its own and failing after a few seconds; the page shows the wait. Downloads also start at full concurrency, refresh signed addresses ahead of expiry in the background instead of pausing every worker, stop re-asking the page when it has no newer address, and let workers run up to 24 segments ahead of a slow one.
- Media download now requests segments and playlists through the video tab first, the same way its player does (page origin, no cross-site cookies), and falls back to direct requests only when the tab cannot answer. Hosts that refuse requests from the download page (seen as HTTP 422) or reject credentialed CORS requests now work, and the page route no longer always failed on CDNs that allow only the player's origin.
- Popup protection: blocks popunders that click a detached `<a target=_blank>`, dispatch synthetic clicks, or take `window.open` from a same-origin iframe. Removes KVS player (`kt_player`/`flashvars`) `adv_*` VAST and click-layer settings so the first click plays the video. Adds a kissjav.li compatibility rule.

## Chrome 3.0.4 — public preview

- Publishes the current implementation with independent MAIN, ISOLATED and worker bundles, cosmetic-policy exceptions and site compatibility rules.
- Preserves the latest popup diagnostics, parent-domain pause behavior and page-reload control while translating Chrome metadata/settings into four languages.
- Consolidates publication materials and Git history into the original repository folder.
- Keeps root-folder installation working without a build and adds Node-only Chrome/Safari ZIP packaging, checksums and manifest dependency checks.
- Adds repeatable installed-browser checks, localized popup previews and current installation/technical guides.
- Includes Safari 1.0.0 as a separately named development-source package. Real iPhone PiP and locked-screen playback remain unverified.

See [validation](VALIDATION.md) for evidence and limits. This is a preview, with no promise of complete ad removal. The prior `v3.0.0-preview.1` release remains available as history; its validation record is [archived](archive/VALIDATION-3.0.0.md).
