import { expect, test } from "bun:test";
import { itemUrl, npcUrl, zoneUrl, searchUrl, npcIdFromSource, blizzardSource } from "../web/ui/wowhead.js";
import { extLink, icon, itemLink } from "../web/core/links.js";
import { wowheadLines } from "../web/ui/tooltip.js";

test("url builders", () => {
  expect(itemUrl(12803)).toBe("https://www.wowhead.com/forever/item=12803");
  expect(npcUrl(6519)).toBe("https://www.wowhead.com/forever/npc=6519");
  expect(zoneUrl(490)).toBe("https://www.wowhead.com/forever/zone=490");
  expect(searchUrl(" Tar Lord ")).toBe("https://www.wowhead.com/forever/search?q=Tar%20Lord");
});
test("bad ids yield null / empty", () => {
  expect(itemUrl(0)).toBeNull();
  expect(npcUrl(undefined)).toBeNull();
  expect(zoneUrl("x")).toBeNull();
});
test("npcIdFromSource", () => {
  expect(npcIdFromSource("Tar Lord (6519)")).toBe(6519);
  expect(npcIdFromSource("Tar Lord")).toBeNull();
  expect(npcIdFromSource("Foo (12) bar")).toBeNull();
  expect(npcIdFromSource(null)).toBeNull();
});
test("blizzardSource", () => {
  expect(blizzardSource("Blizzard news 24320506")).toBe("https://news.blizzard.com/en-us/article/24320506");
  expect(blizzardSource("see https://news.blizzard.com/en-us/article/123456.")).toBe("https://news.blizzard.com/en-us/article/123456");
  expect(blizzardSource("blizzard news #24320506, hotfix")).toBe("https://news.blizzard.com/en-us/article/24320506");
  expect(blizzardSource("http://evil.example/blizzard.com/x")).toBeNull();
  expect(blizzardSource("https://evilblizzard.com.x.io/a")).toBeNull();
  expect(blizzardSource("guide says 8pm")).toBeNull();
  expect(blizzardSource(null)).toBeNull();
});
test("extLink renders only http(s) URLs", () => {
  expect(extLink("https://example.com/a?x=1&y=2", "go")).toContain('href="https://example.com/a?x=1&amp;y=2"');
  expect(extLink("HTTP://example.com/", "go")).toContain("href=");
  for (const bad of ["javascript:alert(1)", " javascript:alert(1)", "data:text/html,x", "vbscript:x", "//example.com", "", null])
    expect(extLink(bad, "go")).toBe("");
});
test("icon and itemLink coerce ids and quality to numbers", () => {
  const evil = '"><img src=x onerror=alert(1)>';
  expect(icon(evil as any)).not.toContain("onerror");
  expect(itemLink(evil as any, "n", evil as any)).not.toContain("onerror");
  expect(itemLink("12" as any, "n", "3" as any)).toContain('href="#/item/12"');
  expect(itemLink("0" as any, "n")).toContain("Coin");
});
test("an out-of-range numeric entity in a Wowhead tooltip does not throw", () => {
  expect(wowheadLines("<div>a &#99999999; b &#x110000; c &#65;</div>")).toEqual([{ t: "a &#99999999; b &#x110000; c A" }]);
});
