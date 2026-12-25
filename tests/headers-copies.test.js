/**
 * @aaqu/fromcubes-auth-dashboard2 carries its own copy of headers.js:
 * @aaqu/fromcubes-auth-headers needs fromcubes-react, which a Dashboard 2
 * install does not have. Both must read a request the same way.
 */

const fs = require("fs");
const path = require("path");

const FILES = ["fromcubes-auth-headers", "fromcubes-auth-dashboard2"].map((name) =>
  path.join(__dirname, "..", "packages", name, "headers.js"),
);
const [original, copy] = FILES.map((file) => require(file));

const id = { "x-portal-user-id": "user%3Ajan" };
const groups = (value) => ({ ...id, "x-portal-user-groups": value });

test.each([
  ["no headers", {}, null],
  ["no id", { "x-portal-user-login": "jan", "x-portal-user-groups": "a" }, null],
  ["malformed id", { "x-portal-user-id": "%zz" }, null],
  ["id alone", id, { userId: "user:jan", groups: [] }],
  [
    "every field",
    {
      ...groups("operator,zesp%C3%B3%C5%82"),
      "x-portal-user-login": "jan",
      "x-portal-user-display-name": "Jan%20Kowalski",
      "x-portal-user-email": "jan%40example.com",
      "x-portal-user-role": "admin",
    },
    {
      userId: "user:jan",
      login: "jan",
      displayName: "Jan Kowalski",
      email: "jan@example.com",
      role: "admin",
      groups: ["operator", "zespół"],
    },
  ],
  ["malformed field", { ...id, "x-portal-user-login": "%zz" }, { userId: "user:jan", groups: [] }],
  ["comma in a group, a malformed group", groups("a%2Cb, %zz,,c"), { userId: "user:jan", groups: ["a,b", "c"] }],
  ["oversized groups", groups("a,".repeat(original.MAX_GROUPS_HEADER_BYTES)), { userId: "user:jan", groups: [] }],
])("both copies: %s", (_name, headers, expected) => {
  expect(original.extractPortalUser(headers)).toEqual(expected);
  expect(copy.extractPortalUser(headers)).toEqual(expected);
});

test("the two files are identical", () => {
  const [a, b] = FILES.map((file) => fs.readFileSync(file, "utf8"));
  expect(b).toBe(a);
});
