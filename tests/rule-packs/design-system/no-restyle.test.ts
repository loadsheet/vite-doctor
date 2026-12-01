import { expect, test } from "vite-plus/test";
import { noRestyle } from "../../../src/rule-packs/design-system/index.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";

// pondorasti/duodmv@432024861d0fa9f32507138b3a5e8ca74b526a2b
const duodmv = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
  "src/styles.css": '@import "tailwindcss";\n@theme { --color-primary-500: #58cc02; }\n',
  "src/components/ui/github-invertocat.tsx": [
    'import type { SVGProps } from "react";',
    "function GitHubInvertocat(props: SVGProps<SVGSVGElement>) {",
    '  return <svg viewBox="0 0 98 96" fill="none" aria-hidden="true" {...props}><path d="M0 0" fill="currentColor" /></svg>;',
    "}",
    "export { GitHubInvertocat };",
  ].join("\n"),
  "src/components/ui/Button.tsx": [
    'import { clsx } from "clsx";',
    'import { forwardRef } from "react";',
    'const sizeStyles = { sm: "px-4 py-2 text-sm rounded-xl", md: "px-6 py-3 text-base rounded-xl" };',
    'export const Button = forwardRef(function Button({ children, size = "md", className, ...props }: any, ref: any) {',
    '  return <button ref={ref} className={clsx("font-bold flex items-center justify-center gap-2", sizeStyles[size], className)} {...props}>{children}</button>;',
    "});",
  ].join("\n"),
  // src/components/gamification/GitHubStars.tsx:22
  "src/components/gamification/GitHubStars.tsx": [
    'import { GitHubInvertocat } from "@/components/ui/github-invertocat";',
    "export function GitHubStars() {",
    '  return <a><GitHubInvertocat className="w-5 h-5 ml-4!" /></a>;',
    "}",
  ].join("\n"),
  // src/components/learn/LearnContainer.tsx:99
  "src/components/learn/LearnContainer.tsx": [
    'import { Button } from "@/components/ui/Button";',
    "export function LearnContainer() {",
    '  return <div className="flex items-center gap-3"><Button variant="outline" className="w-14 h-14 !p-0 mt-4" aria-label="Previous">‹</Button></div>;',
    "}",
  ].join("\n"),
};

async function restyles(options?: unknown, files: Record<string, string> = duodmv) {
  const result = await runProjectFixture({
    framework: "vite",
    dependencies: { tailwindcss: "^4.0.0", react: "^19.0.0" },
    rules: [noRestyle],
    ...(options !== undefined && {
      config: { rules: { "design-system/no-restyle": ["warn", options] } },
    }),
    files,
  });
  return Object.fromEntries(
    result.diagnostics.map((d) => [
      `${d.file.slice(d.file.lastIndexOf("/") + 1)} ${/^"([^"]+)"/.exec(d.why)?.[1]}`,
      { why: d.why, fix: d.diagnostic.fix },
    ]),
  );
}

test("pondorasti/duodmv GitHubStars.tsx:22 names the default policy, not a component contract", async () => {
  const found = await restyles();
  expect(found["GitHubStars.tsx w-5"]?.why).toMatch(
    /^"w-5" is not allowed on <GitHubInvertocat>: no contract lists classes for it, and by default no-restyle allows none\./,
  );
  expect(found["GitHubStars.tsx w-5"]?.why).not.toContain("its contract allows");
  expect(found["GitHubStars.tsx w-5"]?.fix).toMatch(
    /^Add a size in src\/components\/ui\/github-invertocat\.tsx if the design calls for this size: a parent element cannot set the size of <GitHubInvertocat> itself\./,
  );
  expect(found["GitHubStars.tsx w-5"]?.fix).toContain("allow it in the Rule's `allow` option");
  // Margin is space around the icon, so a parent can still carry it.
  expect(found["GitHubStars.tsx ml-4!"]?.fix).toMatch(/^Put layout classes on a parent element/);
});

test("pondorasti/duodmv LearnContainer.tsx:99 keeps the size and padding of an icon button on the button", async () => {
  const found = await restyles();
  for (const className of ["w-14", "h-14"]) {
    expect(found[`LearnContainer.tsx ${className}`]?.fix).toContain(
      "a parent element cannot set the size of <Button> itself",
    );
    expect(found[`LearnContainer.tsx ${className}`]?.fix).not.toMatch(/^Put layout classes/);
  }
  expect(found["LearnContainer.tsx !p-0"]?.why).toContain("<Button> owns its spacing.");
  expect(found["LearnContainer.tsx !p-0"]?.fix).toContain(
    "spacing outside <Button> cannot change the padding inside it",
  );
  expect(found["LearnContainer.tsx !p-0"]?.fix).not.toContain("gap on the parent");
  expect(found["LearnContainer.tsx mt-4"]?.fix).toMatch(/^Put layout classes on a parent element/);
});

test("a configured contract that allows no classes keeps upstream's contract wording", async () => {
  const found = await restyles({
    contracts: [
      { pattern: "^Card$", allow: ["w-5"] },
      { pattern: "^Button$", allow: [] },
    ],
  });
  expect(found["LearnContainer.tsx w-14"]?.why).toMatch(
    /^"w-14" is not allowed on <Button>: its contract allows no classes\./,
  );
});

test("an unrelated contract does not replace the default layout policy", async () => {
  const found = await restyles({ contracts: [{ pattern: "^Card$", allow: ["w-5"] }] });
  expect(found["LearnContainer.tsx w-14"]?.why).toContain(
    "no contract lists classes for it, and by default no-restyle allows none",
  );
  expect(found["LearnContainer.tsx w-14"]?.fix).toContain("allow it in the Rule's `allow` option");
});

test("a rule-wide empty allow list is not a component contract", async () => {
  const found = await restyles({ allow: [] });
  expect(found["LearnContainer.tsx w-14"]?.why).toContain(
    "the Rule's `allow` option allows no classes",
  );
});

test.each([
  ["w-[length:var(--button-width)]", "a parent element cannot set the size"],
  ["sm:w-(length:--button-width)!", "a parent element cannot set the size"],
  ["[&:focus]:[width:var(--button-width)]", "a parent element cannot set the size"],
  ["inline-12", "a parent element cannot set the size"],
  ["min-inline-12", "a parent element cannot set the size"],
  ["sm:!p-[length:var(--button-padding)]", "cannot change the padding inside it"],
  ["pbs-4", "cannot change the padding inside it"],
  ["[padding-inline:1rem]", "cannot change the padding inside it"],
  ["sm:mt-[length:var(--button-margin)]", "Put layout classes on a parent element"],
])("gives appropriate box guidance for %s", async (className, guidance) => {
  const found = await restyles(undefined, {
    ...duodmv,
    "src/components/learn/LearnContainer.tsx": [
      'import { Button } from "@/components/ui/Button";',
      `export const LearnContainer = () => <Button className="${className}" />;`,
    ].join("\n"),
  });
  expect(found[`LearnContainer.tsx ${className}`]?.fix).toContain(guidance);
});
