// Made-up pictures for the walks: a PNG drawn a pixel at a time, and a chart of the tide.
import { crc32, deflateSync } from "node:zlib";

type Rgb = readonly [number, number, number];

/** A PNG drawn a pixel at a time; undefined is transparent. */
export function png(
  width: number,
  height: number,
  at: (x: number, y: number) => Rgb | undefined,
): string {
  const rows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const color = at(x, y);
      if (color !== undefined)
        rows.set([...color, 255], y * (1 + width * 4) + 1 + x * 4);
    }
  const part = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    part("IHDR", head),
    part("IDAT", deflateSync(rows)),
    part("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/** The tide over a day, as an area under a curve; `marks` adds the high waters. */
export const tide = (width: number, height: number, marks: boolean): string =>
  png(width, height, (x, y) => {
    const level = height * (0.5 - 0.3 * Math.sin((x / width) * Math.PI * 4));
    if (marks && Math.abs(x - width / 8) % (width / 2) < 3 && y > height * 0.1)
      return [207, 34, 46];
    if (Math.abs(y - level) < 3) return [9, 105, 218];
    if (y > level) return [200, 225, 255];
    return y % Math.round(height / 6) === 0 ? [225, 228, 232] : [255, 255, 255];
  });
