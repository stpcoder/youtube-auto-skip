# Media download (HLS)

The general content script watches the resource requests that a page's video
player already makes. When it sees an HLS playlist (`.m3u8`) and MPEG-TS or
fragmented-MP4 segments, it offers a **Save video** button in the corner of the
page. The button opens an extension page that downloads the segments and writes
one video file directly to disk.

This page is independent of the YouTube ad-skipping features and runs on other
HTTP(S) sites.

## Usage

1. Start playback on the video page. The button appears after the player
   requests its HLS playlist and at least one segment.
2. Click **Save video**. If the tab contains more than one playlist, choose it
   on the download page.
3. Pick a quality (when the playlist is a master playlist) and a format.
4. Choose a location with the system file picker. The file is streamed as it
   downloads; the video is never buffered in memory as a whole.

The source tab must stay open while downloading. The download tab must stay
open until the file is closed. A **Stop** action keeps the partial file, and
**Retry** continues from the next unwritten segment when possible.

## Formats

| Format | When it is offered | Notes |
| --- | --- | --- |
| MP4 (remux) | MPEG-TS segments and `mux.js` is available | Converts H.264/AAC MPEG-TS to fragmented MP4 in the page. No re-encoding. |
| MP4 (original) | Fragmented MP4 playlists (`#EXT-X-MAP`, `.m4s`, `.mp4`) | Writes the init segment once, then the media fragments unchanged. |
| MPEG-TS (original) | MPEG-TS segments | Concatenates the original segments. Useful when remuxing fails. |

AES-128 segment encryption is supported. SAMPLE-AES and DRM-protected streams
are rejected with an explicit message. Separate audio renditions
(`#EXT-X-MEDIA:TYPE=AUDIO` with its own URI) are not merged; muxed MPEG-TS
streams such as the ones this feature was built for work as-is.

## Large files

Segments are fetched with bounded concurrency and written in order through the
File System Access API (`showSaveFilePicker` / `createWritable`). At most a few
segments are held in memory. Multi-gigabyte playlists therefore do not depend
on the tab's memory budget.

If a playlist is served with a signed URL that expires, the downloader asks the
source tab for a fresh playlist shortly before the expiry time and continues
from the next segment. If the page cannot issue a fresh address, the partial
file is kept and can still be played; retry after the player has refreshed its
address.

## Permissions and privacy

- No additional Chrome permission is required: the feature uses the existing
  `storage`, `declarativeNetRequest`, broad host permissions and content
  scripts.
- Playlist metadata is kept per tab in `chrome.storage.session` and is removed
  when the tab closes. It is never uploaded.
- Downloads are performed by the extension page. When a server checks the page
  origin, a session-only `declarativeNetRequest` rule adds the source page's
  `Referer`/`Origin` for requests made by the download tab. If CORS still
  blocks the request, the same fetch is retried from the source frame so the
  page's existing origin and cookies apply.
- Everything runs locally. No remote code is loaded.

## Troubleshooting

- **No button**: start playback, wait for the first segment, then reload the
  page. Some players use blob URLs or Media Source extensions without exposing
  a resource-timing entry; those cannot be captured.
- **HTTP 403/410 while downloading**: the signed address expired and the page
  did not issue a new one. Keep the partial file, let the player load again,
  then reopen the download page and retry.
- **"The segment is not MPEG-TS"**: the server returned an error page or a
  different container. Try the MP4 (original) option if the playlist is fMP4,
  or check that the browser can play the stream.
- **File is video-only**: the stream uses a separate audio playlist, which is
  not merged yet. The download page warns when the selected quality uses one.
- **"The server returned something other than video data"**: a segment URL
  answered with a web page or another container (often an expired or blocked
  address). The downloader retries and refreshes the playlist once before
  stopping; the partial file is kept.

Segments that hide MPEG-TS behind a fake image header are unwrapped
automatically. A refreshed playlist is only accepted when it matches the
selected quality and the same total duration, so a page that has moved on to
another video cannot splice that video into the file.

The browser must support `showSaveFilePicker` (Chrome 111+ on a computer). The
extension does not fall back to an in-memory `Blob` for large files.

## Verification

`tests/media.test.cjs` covers playlist parsing, query-token merging, byte
ranges, AES-128 metadata, expiry and filename helpers without a browser.

A local Playwright run against a fixture server (real MPEG-TS segments, a
playlist that requires the page-added `check` token) verified that the floating
button appears, the download page opens, the remuxed MP4 plays back as
H.264/AAC with `ffprobe`, the MPEG-TS option writes the original bytes, and a
simulated mid-download HTTP 400 leaves two segments written and continues from
the next segment after **Retry**. The fixture server and segments are generated
locally and are not committed.

See [third-party notices](../THIRD_PARTY_NOTICES.md) for the `mux.js` license.
