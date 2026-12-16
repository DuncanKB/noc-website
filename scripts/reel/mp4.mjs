// Puts H.264 frames from the browser's own VideoEncoder in an MP4 file: one
// video track, no sound, the index first so it plays at once. No B-frames
// (the browser makes none), so frames are stored in the order they are shown.
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const u16 = (v) => [(v >>> 8) & 255, v & 255];
const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const zeros = (n) => new Array(n).fill(0);
const box = (type, ...parts) => {
  const body = parts.flat();
  return [...u32(body.length + 8), ...ascii(type), ...body];
};
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);
const full = (flags = 0) => u32(flags); // version 0 + flags

// H.273 numbers for what the encoder says it used; BT.709 when it doesn't say.
const PRIMARIES = { bt709: 1, bt470bg: 5, smpte170m: 6 };
const TRANSFER = { bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 };
const COEFFS = { bt709: 1, bt470bg: 5, smpte170m: 6 };

// frames: [{ data: Uint8Array, key: boolean }]; avcC: decoderConfig.description
export function mp4({ width, height, fps, frames, avcC, color = {} }) {
  const n = frames.length;
  const scale = fps * 512;
  const duration = n * 512;
  const keys = frames.flatMap((f, i) => (f.key ? [i + 1] : []));
  const colr = box(
    'colr', ascii('nclx'),
    u16(PRIMARIES[color.primaries] ?? 1), u16(TRANSFER[color.transfer] ?? 1), u16(COEFFS[color.matrix] ?? 1),
    [color.fullRange ? 0x80 : 0],
  );
  const avc1 = box(
    'avc1', zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x480000), u32(0x480000), u32(0), u16(1),
    zeros(32), u16(24), [255, 255], box('avcC', [...avcC]), colr,
  );
  const moov = (offset) =>
    box(
      'moov',
      box('mvhd', full(), u32(0), u32(0), u32(scale), u32(duration), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(2)),
      box(
        'trak',
        box('tkhd', full(3), u32(0), u32(0), u32(1), u32(0), u32(duration), zeros(16), MATRIX, u32(width * 65536), u32(height * 65536)),
        box(
          'mdia',
          box('mdhd', full(), u32(0), u32(0), u32(scale), u32(duration), u16(0x55c4), u16(0)),
          box('hdlr', full(), u32(0), ascii('vide'), zeros(12), ascii('Video'), [0]),
          box(
            'minf',
            box('vmhd', full(1), zeros(8)),
            box('dinf', box('dref', full(), u32(1), box('url ', full(1)))),
            box(
              'stbl',
              box('stsd', full(), u32(1), avc1),
              box('stts', full(), u32(1), u32(n), u32(512)),
              box('stss', full(), u32(keys.length), keys.flatMap(u32)),
              box('stsc', full(), u32(1), u32(1), u32(n), u32(1)),
              box('stsz', full(), u32(0), u32(n), frames.flatMap((f) => u32(f.data.length))),
              box('stco', full(), u32(1), u32(offset)),
            ),
          ),
        ),
      ),
    );
  const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isomiso2avc1mp41'));
  const size = frames.reduce((s, f) => s + f.data.length, 0);
  // The index holds one number that depends on its own length: where the frames start.
  const start = ftyp.length + moov(0).length + 8;
  const file = new Uint8Array(start + size);
  file.set([...ftyp, ...moov(start), ...u32(size + 8), ...ascii('mdat')]);
  let at = start;
  for (const f of frames) {
    file.set(f.data, at);
    at += f.data.length;
  }
  return file;
}
