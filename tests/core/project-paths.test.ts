import { expect, test } from "vite-plus/test";
import { isInside } from "../../src/core/project-paths.ts";

test.each([
  ["C:/work/app/src/main.ts", "c:/work/app", true],
  ["/work/tasks/job.ts", "/", true],
  ["/work/app", "/work/app", true],
  ["/work/app", "/work/app/", true],
  ["/work/apps/main.ts", "/work/app", false],
  ["/work/main.ts", "/work/app", false],
  ["D:/work/app/main.ts", "c:/work/app", false],
])("isInside(%s, %s) is %s", (path, dir, inside) => {
  expect(isInside(path, dir)).toBe(inside);
});
