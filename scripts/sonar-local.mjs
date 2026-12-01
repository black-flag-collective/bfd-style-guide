#!/usr/bin/env node
// Fast, offline Sonar rules only. The full scanner remains in CI.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { changedFiles, main } from "../.quality-os/vendor/sonar-local.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(readFileSync(new URL("../.quality-os/sonar-local.json", import.meta.url), "utf8"));
try {
  const files = changedFiles(root, config.baseRef).filter(file => /\.[cm]?[jt]sx?$/i.test(file));
  if (files.length) {
    // Missing tooling is a setup failure, never a successful pre-push check.
    const code = await main(["lint", ...files], root);
    process.exitCode = code === 0 ? 0 : 1;
  } else {
    console.log("Local Sonar: no changed JavaScript or TypeScript files.");
  }
} catch (error) {
  console.error(`Local Sonar failed: ${error.message}`);
  process.exitCode = 1;
}
