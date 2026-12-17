const { parseAddress, parseAddressList, hasWildcard, matchesSecondary } = require("../../lib/address");

describe("parseAddress", () => {
  test.each([
    [0, 0],
    [250, 250],
    [254, 254],
    ["7", 7],
    [" 007 ", 7],
    ["11490378", "11490378FFFFFFFF"],
    ["1149037877 04160e".replace(" ", ""), "114903787704160E"],
    ["1149FFFFFFFFFFFF", "1149FFFFFFFFFFFF"],
  ])("%j is %j", (given, expected) => expect(parseAddress(given)).toBe(expected));

  test.each([
    [251],
    [252],
    [253],
    [255],
    [-1],
    [1.5],
    [NaN],
    ["251"],
    ["1234"],
    [""],
    ["1149037877041"],
    ["11490378770416ZZ"],
    [null],
    [undefined],
    [{}],
    [true],
    // A meter number as a number has lost its leading zeros.
    [11490378],
  ])("%j is refused", (given) => {
    expect(() => parseAddress(given)).toThrow(expect.objectContaining({ code: "INVALID_ADDRESS" }));
  });
});

describe("parseAddressList", () => {
  test.each([
    ["1, 2;3\n4\t11490378", [1, 2, 3, 4, "11490378FFFFFFFF"]],
    [
      [1, "2"],
      [1, 2],
    ],
    [5, [5]],
  ])("%j", (given, expected) => expect(parseAddressList(given)).toEqual(expected));

  test.each([[""], [" , "], [[]], [null], [undefined], [{ 0: 1 }], ["1,300"], [[1, null]]])(
    "%j is refused",
    (given) => {
      expect(() => parseAddressList(given)).toThrow(expect.objectContaining({ code: "INVALID_ADDRESS" }));
    },
  );
});

test.each([
  ["114903787704160E", false],
  ["1149037F7704160E", true],
  ["11490378FFFF160E", true],
  ["114903787704FF0E", true],
  ["11490378770416FF", true],
  // One F inside a binary field is a digit, not a wildcard.
  ["11490378F70F1F0F", false],
])("hasWildcard(%s) is %s", (address, expected) => expect(hasWildcard(address)).toBe(expected));

test.each([
  ["114903787704160E", "114903787704160E", true],
  ["11490378FFFFFFFF", "114903787704160E", true],
  ["1149FFFFFFFFFFFF", "114903787704160E", true],
  ["114903797704160E", "114903787704160E", false],
  ["114903787704170E", "114903787704160E", false],
  ["1149037877041FFF", "114903787704160E", false],
  ["114903787704160E", "11490378", true],
  ["114903787704160E", "11490379", false],
])("matchesSecondary(%s, %s) is %s", (wanted, actual, expected) =>
  expect(matchesSecondary(wanted, actual)).toBe(expected),
);
