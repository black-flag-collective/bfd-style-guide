#!/bin/sh
# Offline Sonar rules on changed JS/TS files; full analysis remains in CI.
set -eu
npm run sonar:local
