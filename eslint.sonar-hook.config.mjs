import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { ruleSets } from "./.quality-os/vendor/sonar-local.mjs";
const load = createRequire(new URL("package.json", import.meta.url));
const imported = load("eslint-plugin-sonarjs");
const sonarjs = imported.default ?? imported;
const parser = load("@typescript-eslint/parser");
const globals = load("globals");
const snapshot = JSON.parse(readFileSync(new URL(".quality-os/sonar-rules.json", import.meta.url), "utf8"));
function rulesFor(language) {
  const active = snapshot.activeRuleKeys.filter(key => key.startsWith(`${language}:`));
  return Object.fromEntries(ruleSets(sonarjs, active).fast.map(name => [`sonarjs/${name}`, "error"]));
}
const languageOptions = { parser, globals: { ...globals.browser, ...globals.node }, sourceType: "module", ecmaVersion: "latest" };
export default [
  { ignores: ["**/node_modules/**", "convex/_generated/**", "dist/**", ".quality-os/vendor/**", ".quality-os/tooling/**"] },
  { files: ["**/*.{ts,tsx,mts}"], languageOptions, plugins: { sonarjs }, rules: rulesFor("typescript") },
  { files: ["**/*.cts"], languageOptions: { ...languageOptions, sourceType: "commonjs" }, plugins: { sonarjs }, rules: rulesFor("typescript") },
  { files: ["**/*.{js,jsx,mjs}"], languageOptions, plugins: { sonarjs }, rules: rulesFor("javascript") },
  { files: ["**/*.cjs"], languageOptions: { ...languageOptions, sourceType: "commonjs" }, plugins: { sonarjs }, rules: rulesFor("javascript") },
];
