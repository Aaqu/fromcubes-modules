const { FrameReader, isResponse, longFrame, resetFrame, requestFrame, selectFrame } = require("../../lib/frame");

const hex = (buffer) => buffer.toString("hex").toUpperCase();
const answer = longFrame(0x08, 5, 0x72, [1, 2, 3]);

describe("frames a master sends", () => {
  test("reset, request with and without the frame count bit", () => {
    expect(hex(resetFrame(1))).toBe("1040014116");
    expect(hex(requestFrame(1, true))).toBe("107B017C16");
    expect(hex(requestFrame(1, false))).toBe("105B015C16");
  });

  test("select: the meter number goes out last byte first, the rest as it stands", () => {
    expect(hex(selectFrame("114903787704160E"))).toBe("680B0B6873FD52780349117704160E3616");
  });
});

describe("FrameReader", () => {
  const types = (items) => items.map((f) => f.type);

  test("a frame that comes one byte at a time is one frame", () => {
    const reader = new FrameReader();
    const items = [...answer].flatMap((byte) => reader.push(Buffer.from([byte])));
    expect(types(items)).toEqual(["long"]);
    expect(items[0]).toMatchObject({ control: 8, address: 5, ci: 0x72, data: Buffer.from([1, 2, 3]) });
    expect(reader.buffer).toHaveLength(0);
  });

  test("several frames in one piece are several frames", () => {
    const items = new FrameReader().push(Buffer.concat([Buffer.from([0xe5]), answer, resetFrame(1), answer]));
    expect(types(items)).toEqual(["ack", "long", "short", "long"]);
  });

  test("finds the frame after noise", () => {
    expect(types(new FrameReader().push(Buffer.concat([Buffer.from([0x00, 0x68, 0xff]), answer])))).toEqual([
      "junk",
      "long",
    ]);
  });

  test.each([
    ["checksum", answer.length - 2],
    ["stop byte", answer.length - 1],
    ["second length", 2],
    ["second start byte", 3],
    ["payload", 8],
  ])("a wrong %s is no frame", (_what, at) => {
    const broken = Buffer.from(answer);
    broken[at] ^= 0x01;
    expect(types(new FrameReader().push(broken))).not.toContain("long");
  });

  test("the data does not change when the buffer it came in is reused", () => {
    const chunk = Buffer.from(answer);
    const [frame] = new FrameReader().push(chunk);
    chunk.fill(0);
    expect([...frame.data]).toEqual([1, 2, 3]);
  });

  test("random bytes never break it, and a frame after them is still found", () => {
    let seed = 42;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16;
    for (let round = 0; round < 300; round++) {
      const reader = new FrameReader();
      reader.push(Buffer.from(Array.from({ length: random() % 300 }, () => random() & 0xff)));
      // A false start may wait for up to 261 bytes; enough silence-fill flushes it.
      const items = reader.push(Buffer.concat([Buffer.alloc(261), answer]));
      expect(items.at(-1)).toMatchObject({ type: "long", address: 5 });
    }
  });
});

test("isResponse: access demand and flow control bits do not matter, direction does", () => {
  for (const control of [0x08, 0x18, 0x28, 0x38]) expect(isResponse({ type: "long", control })).toBe(true);
  expect(isResponse({ type: "long", control: 0x73 })).toBe(false);
  expect(isResponse({ type: "short", control: 0x08 })).toBe(false);
});
