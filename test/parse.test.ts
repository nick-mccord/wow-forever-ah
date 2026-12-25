import { expect, test } from "bun:test";
import { goldText, parseGold } from "../web/core/parse.js";

test("parseGold", () => {
  expect(parseGold("5g 20s")).toBe(52000);
  expect(parseGold("5g20s3c")).toBe(52003);
  expect(parseGold("5.2")).toBe(52000);
  expect(parseGold("20s")).toBe(2000);
  expect(parseGold("15c")).toBe(15);
  expect(parseGold(" 1G ")).toBe(10000);
  expect(parseGold("")).toBeNull();
  expect(parseGold("abc")).toBeNull();
  expect(parseGold("g")).toBeNull();
});
test("goldText round-trips", () => {
  expect(goldText(52000)).toBe("5g 20s");
  expect(goldText(52003)).toBe("5g 20s 3c");
  expect(goldText(0)).toBe("0c");
  expect(parseGold(goldText(123456))).toBe(123456);
});
