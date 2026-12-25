import { expect, test } from "bun:test";
import { parseTarget } from "../lib/archive";

test("an ssh archive host cannot start with '-' (it would be read as an option)", () => {
  expect(() => parseTarget("-oProxyCommand:/srv/archive")).toThrow(/bad target/);
  expect(() => parseTarget("-Fx:/srv/archive")).toThrow(/bad target/);
  expect(parseTarget("backup-host:/srv/archive").label).toBe("backup-host:/srv/archive");
});
