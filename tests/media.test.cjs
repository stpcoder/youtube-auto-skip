const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');

function harness() {
  const context = vm.createContext({ URL, Uint8Array, TextEncoder, console });
  vm.runInContext(fs.readFileSync(path.join(root, 'general/media-core.js'), 'utf8'), context);
  return vm.runInContext('globalThis.YASMediaCore', context);
}

test('parses a master playlist with quoted codecs and absolute URLs', () => {
  const core = harness();
  const master = core.parsePlaylist(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1280000,AVERAGE-BANDWIDTH=900000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720
720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.42e01e,mp4a.40.2"
low/index.m3u8?token=abc
`, 'https://cdn.example/hls/master.m3u8?x=1');
  assert.equal(master.master, true);
  assert.equal(master.segments.length, 0);
  assert.equal(master.variants.length, 2);
  assert.equal(master.variants[0].bandwidth, 1280000);
  assert.equal(master.variants[0].resolution, '1280x720');
  assert.equal(master.variants[0].codecs, 'avc1.4d401f,mp4a.40.2');
  assert.equal(master.variants[1].url, 'https://cdn.example/hls/low/index.m3u8?token=abc');
});

test('parses media segments, byte ranges, keys, maps and per-segment queries', () => {
  const core = harness();
  const media = core.parsePlaylist(`#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:41
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0000000000000000000000000000002a
#EXTINF:2.004,
seg-41.m4s?expires=100
#EXTINF:1.996,
#EXT-X-BYTERANGE:1000@720
seg-42.m4s?expires=100&n=2
#EXT-X-DISCONTINUITY
#EXT-X-KEY:METHOD=NONE
#EXTINF:2.744,
seg-43.ts
#EXT-X-ENDLIST
`, 'https://cdn.example/hls/index.m3u8?expires=100');
  assert.equal(media.master, false);
  assert.equal(media.targetDuration, 2);
  assert.equal(media.mediaSequence, 41);
  assert.equal(media.endList, true);
  assert.equal(media.segments.length, 3);
  assert.equal(media.encrypted, true);
  assert.equal(Math.round(media.duration * 1000), 6744);
  assert.equal(media.segments[0].sequence, 41);
  assert.equal(media.segments[1].sequence, 42);
  assert.equal(media.segments[1].byteRange.length, 1000);
  assert.equal(media.segments[1].byteRange.offset, 720);
  assert.equal(media.segments[0].key.method, 'AES-128');
  assert.equal(media.segments[0].key.url, 'https://cdn.example/hls/key.bin');
  assert.equal(media.segments[0].key.iv, '0x0000000000000000000000000000002a');
  assert.equal(media.segments[0].map.url, 'https://cdn.example/hls/init.mp4');
  assert.equal(media.segments[0].map.byteRange.length, 720);
  assert.equal(media.segments[0].map.byteRange.offset, 0);
  assert.equal(media.segments[1].discontinuity, false);
  assert.equal(media.segments[2].discontinuity, true);
  assert.equal(media.segments[2].key, null);
  assert.equal(media.segments[2].url, 'https://cdn.example/hls/seg-43.ts');
});

test('resolves implicit byte-range offsets within the same resource', () => {
  const core = harness();
  const media = core.parsePlaylist(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXTINF:1,
#EXT-X-BYTERANGE:100@0
seg.ts
#EXTINF:1,
#EXT-X-BYTERANGE:50
seg.ts
#EXTINF:1,
#EXT-X-BYTERANGE:25
other.ts
#EXT-X-ENDLIST
`, 'https://cdn.example/x/index.m3u8');
  assert.equal(media.segments[0].byteRange.offset, 0);
  assert.equal(media.segments[1].byteRange.offset, 100);
  assert.equal(media.segments[2].byteRange.offset, 0);
});

test('rejects text that is not a playlist', () => {
  const core = harness();
  assert.throws(() => core.parsePlaylist('<html></html>', 'https://example/'), /EXTM3U/);
  assert.throws(() => core.parsePlaylist(null, 'https://example/'), /not text/);
});

test('merges only missing query parameters from the captured segment URL', () => {
  const core = harness();
  assert.equal(
    core.mergeExtraQuery('https://cdn.example/a/seg-7.ts?expires=200&n=1', 'https://cdn.example/a/seg-1.ts?expires=100&check=token'),
    'https://cdn.example/a/seg-7.ts?expires=200&n=1&check=token',
  );
  assert.equal(
    core.mergeExtraQuery('https://other.example/seg.ts', 'https://cdn.example/seg.ts?check=token'),
    'https://other.example/seg.ts',
  );
  assert.equal(core.mergeExtraQuery('not a url', 'https://cdn.example/seg.ts?check=token'), 'not a url');
});

test('reads expiry and formats filenames, sizes and durations', () => {
  const core = harness();
  assert.equal(core.parseExpiry('https://cdn.example/x.m3u8?expires=1796874700'), 1796874700);
  assert.equal(core.parseExpiry('https://cdn.example/x.m3u8'), 0);
  assert.equal(core.filename('A/B: "C"?.mp4', 'mp4'), 'A B C .mp4.mp4');
  assert.equal(core.filename('', 'ts'), 'video.ts');
  assert.equal(core.formatBytes(0), '0 B');
  assert.equal(core.formatBytes(1536), '1.5 KB');
  assert.equal(core.formatBytes(4.5 * 1024 ** 3), '4.5 GB');
  assert.equal(core.formatDuration(59), '0:59');
  assert.equal(core.formatDuration(3661), '1:01:01');
});

test('detects MPEG-TS and slices byte ranges with and without content-range', () => {
  const core = harness();
  const packet = new Uint8Array(188 * 3);
  for (let offset = 0; offset < packet.length; offset += 188) packet[offset] = 0x47;
  assert.equal(core.isMpegTs(packet), true);
  assert.equal(core.isMpegTs(new Uint8Array([0x47, 0, 0])), false);
  assert.equal(core.isMpegTs(new Uint8Array(188 * 3)), false);
  const bytes = Uint8Array.from({ length: 10 }, (_, index) => index);
  assert.deepEqual([...core.sliceByteRange(bytes, { length: 3, offset: 2 }, '')], [2, 3, 4]);
  // A 206 body starts at the first byte named by Content-Range.
  assert.deepEqual([...core.sliceByteRange(bytes, { length: 2, offset: 6 }, 'bytes 4-9/10')], [2, 3]);
  assert.deepEqual([...core.sliceByteRange(bytes, { length: 2, offset: null }, 'bytes 4-9/10')], [0, 1]);
  // A 206 body of exactly the requested length without an exposed header.
  const exact = Uint8Array.from([7, 8, 9]);
  assert.deepEqual([...core.sliceByteRange(exact, { length: 3, offset: 500 }, '')], [7, 8, 9]);
  // A range beyond the returned body yields a short result the caller rejects.
  assert.equal(core.sliceByteRange(bytes, { length: 4, offset: 8 }, '').length, 2);
  assert.equal(core.sliceByteRange(bytes, null, ''), bytes);
  assert.equal(core.rangeHeader({ length: 100, offset: 20 }), 'bytes=20-119');
  assert.equal(core.rangeHeader({ length: 5, offset: null }), 'bytes=0-4');
});

test('finds MPEG-TS behind a disguising prefix and rejects error pages', () => {
  const core = harness();
  const ts = new Uint8Array(188 * 6);
  for (let offset = 0; offset < ts.length; offset += 188) { ts[offset] = 0x47; ts[offset + 1] = 0x40 | (offset % 7); }
  const prefix = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x47, 0, 0, 0, 0, 0x47]);
  const disguised = new Uint8Array(prefix.length + ts.length + 50);
  disguised.set(prefix, 0);
  disguised.set(ts, prefix.length);
  assert.equal(core.tsStart(disguised), prefix.length);
  const normalized = core.normalizeTs(disguised);
  assert.equal(normalized.length, ts.length);
  assert.equal(normalized[0], 0x47);
  assert.equal(core.normalizeTs(ts), ts);
  const html = new TextEncoder().encode('<!doctype html><title>403</title>'.padEnd(800, ' '));
  assert.equal(core.normalizeTs(html), null);
  assert.equal(core.looksLikeText(html), true);
  assert.equal(core.looksLikeText(ts), false);
  const box = new Uint8Array([0, 0, 0, 24, 0x6d, 0x6f, 0x6f, 0x66, 0, 0, 0, 0]);
  assert.equal(core.isMp4Box(box), true);
  assert.equal(core.isMp4Box(ts), false);
});

test('skips EXT-X-GAP segments without shifting sequence numbers', () => {
  const core = harness();
  const media = core.parsePlaylist(`#EXTM3U
#EXT-X-MEDIA-SEQUENCE:10
#EXTINF:2,
a.ts
#EXT-X-GAP
#EXTINF:2,
b.ts
#EXTINF:2,
c.ts
#EXT-X-ENDLIST
`, 'https://cdn.example/x/index.m3u8');
  assert.deepEqual([...media.segments.map(item => item.url.split('/').pop())], ['a.ts', 'c.ts']);
  assert.deepEqual([...media.segments.map(item => item.sequence)], [10, 12]);
  assert.equal(media.mediaSequence, 10);
});

test('parses audio renditions of a master playlist', () => {
  const core = harness();
  const master = core.parsePlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,AUDIO="aud"
video/index.m3u8
`, 'https://cdn.example/m/master.m3u8');
  assert.equal(master.renditions.length, 1);
  assert.equal(master.renditions[0].type, 'AUDIO');
  assert.equal(master.renditions[0].groupId, 'aud');
  assert.equal(master.renditions[0].url, 'https://cdn.example/m/audio/en.m3u8');
  assert.equal(master.variants[0].audio, 'aud');
});

test('keeps the selected quality and aligns a refreshed playlist', () => {
  const core = harness();
  const variants = [
    { url: 'https://cdn.example/1080/index.m3u8?t=new', resolution: '1920x1080', bandwidth: 5000000 },
    { url: 'https://cdn.example/720/index.m3u8?t=new', resolution: '1280x720', bandwidth: 2500000 },
  ];
  assert.equal(core.matchVariant(variants, { url: 'https://cdn.example/720/index.m3u8?t=old', resolution: '1280x720', bandwidth: 2500000 }).resolution, '1280x720');
  assert.equal(core.matchVariant(variants, { url: 'https://other/x.m3u8', resolution: '', bandwidth: 2400000 }).resolution, '1280x720');
  assert.equal(core.matchVariant(variants, null).resolution, '1920x1080');
  const old = [0, 1, 2, 3].map(index => ({ url: `https://cdn.example/s${index}.ts?t=old`, duration: 4 + index / 10, sequence: index }));
  const fresh = old.map(item => ({ ...item, url: item.url.replace('old', 'new') }));
  const tail = core.alignSegments(old, 2, fresh);
  assert.deepEqual([...tail.map(item => item.url)], ['https://cdn.example/s2.ts?t=new', 'https://cdn.example/s3.ts?t=new']);
  // Another video (different total duration) is refused.
  const other = old.map(item => ({ ...item, duration: item.duration + 3 }));
  assert.equal(core.alignSegments(old, 2, other), null);
  // A re-signed playlist that restarted its sequence keeps the same shape.
  const restarted = fresh.map((item, index) => ({ ...item, sequence: 100 + index }));
  assert.equal(core.alignSegments(old, 1, restarted)[0].sequence, 101);
});

test('makes Windows device names safe', () => {
  const core = harness();
  assert.equal(core.filename('CON', 'mp4'), 'CON_.mp4');
});
