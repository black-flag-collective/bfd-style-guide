#!/usr/bin/env node
import { createOpRunner, MissingAgentCredentialsError, OnePasswordCommandError } from "./factory-secrets/factory-secrets.mjs";
// Shared local Sonar checks. Repos vendor this file with a source SHA and checksum.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT = { pass: 0, failed: 1, skipped: 2 };
export const SCAN_TIMEOUT_MS = 180000;
const SCANNER_OUTPUT_LIMIT = 8192;
const NODE_MAXSPACE_MIN = 1024;
const NODE_MAXSPACE_MAX = 8192;

// Only signal the group created by our detached launcher, never our own group.
export function stopScannerGroup(pid, kill = process.kill, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try { kill(platform === 'win32' ? pid : -pid, 'SIGKILL'); return true; } catch { return false; }
}

export function scannerPolicy(config = {}) {
  const timeoutMs = config.scannerTimeoutMs === undefined ? SCAN_TIMEOUT_MS : config.scannerTimeoutMs;
  const timeoutStatus = config.scannerTimeoutStatus === undefined ? 'skipped' : config.scannerTimeoutStatus;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1800000) {
    throw new Error('scannerTimeoutMs must be an integer from 1000 through 1800000.');
  }
  if (!['failed', 'skipped'].includes(timeoutStatus)) throw new Error('scannerTimeoutStatus must be failed or skipped.');
  const policy = { timeoutMs, timeoutStatus };
  if (config.javascriptNodeMaxspace === undefined) return policy;
  const nodeMaxspace = config.javascriptNodeMaxspace;
  if (!Number.isSafeInteger(nodeMaxspace) || nodeMaxspace < NODE_MAXSPACE_MIN || nodeMaxspace > NODE_MAXSPACE_MAX) {
    throw new Error('javascriptNodeMaxspace must be an integer from 1024 through 8192.');
  }
  return { ...policy, javascriptNodeMaxspace: nodeMaxspace };
}

// Drain bounded pipes so a full buffer cannot stall the launcher. The returned status
// never includes output. A failure writes one sanitized receipt and nothing else.
function namesSecret(key) {
  const value = key.toLowerCase();
  return ['token', 'secret', 'password', 'authorization', 'credential', 'api_key', 'api-key', 'apikey']
    .some(name => value.includes(name));
}

function redactBearer(line, bearerAt) {
  let end = bearerAt + 'bearer '.length;
  while (end < line.length && !/\s/.test(line[end])) end += 1;
  return `${line.slice(0, bearerAt)}bearer [redacted]${line.slice(end)}`;
}

function assignmentSep(line) {
  const eq = line.indexOf('=');
  const colon = line.indexOf(':');
  if (eq >= 0 && (colon < 0 || eq <= colon)) return eq;
  return colon;
}

function redactAssignment(line, sep) {
  const key = line.slice(0, sep).trim();
  if (!key || key.includes(' ') || !namesSecret(key)) return line;
  let end = sep + 1;
  while (end < line.length && /\s/.test(line[end])) end += 1;
  while (end < line.length && !/\s/.test(line[end])) end += 1;
  return `${line.slice(0, sep + 1)}[redacted]${line.slice(end)}`;
}

function redactSensitiveLine(line) {
  const lower = line.toLowerCase();
  const authAt = lower.indexOf('authorization:');
  if (authAt >= 0) return `${line.slice(0, authAt)}authorization: [redacted]`;
  const bearerAt = lower.indexOf('bearer ');
  if (bearerAt >= 0) return redactBearer(line, bearerAt);
  const sep = assignmentSep(line);
  if (sep > 0) return redactAssignment(line, sep);
  return line;
}

function schemeAt(text, http) {
  if (text.startsWith('https://', http)) return 'https://';
  if (text.startsWith('http://', http)) return 'http://';
  return '';
}

function redactUrlSecrets(text) {
  let result = '';
  let index = 0;
  while (index < text.length) {
    const http = text.indexOf('http', index);
    if (http < 0) return result + text.slice(index);
    const scheme = schemeAt(text, http);
    if (!scheme) { result += text.slice(index, http + 4); index = http + 4; continue; }
    let end = http + scheme.length;
    while (end < text.length && text[end] !== '/' && text[end] !== '@' && !/\s/.test(text[end])) end += 1;
    if (text[end] === '@') result += `${text.slice(index, http) + scheme}[redacted]@`;
    else result += text.slice(index, end);
    index = text[end] === '@' ? end + 1 : end;
  }
  return result;
}

export function sanitizeScannerOutput(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of new Set(secrets.filter(secret => typeof secret === 'string' && secret.length >= 8))) {
    out = out.split(secret).join('[redacted]');
  }
  return redactUrlSecrets(out.split('\n').map(line => redactSensitiveLine(line.replace(/\r$/, ''))).join('\n'));
}

function diagnosticRank(line) {
  const lower = line.toLowerCase();
  if (line.includes('[redacted]')) return 0;
  if (lower.includes('out of memory')) return 4;
  if (lower.includes('execution failure') || lower.includes('analysis of js/ts files failed')) return 3;
  if (line.startsWith('ERROR') || line.includes(' ERROR ')) return 2;
  return 0;
}

export function scannerDiagnosticReason(receipt) {
  const text = String(receipt ?? '');
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let best = '';
  let bestRank = 0;
  for (const line of lines) {
    const rank = diagnosticRank(line);
    if (rank > bestRank) { best = line; bestRank = rank; }
  }
  if (best) return best.slice(0, 300);
  const stderr = text.split('--- stderr ---')[1] ?? '';
  const stderrLines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const useful = stderrLines.find(line => !line.includes('[redacted]'));
  return (useful || stderrLines[0] || 'Scanner wrote no diagnostic text.').slice(0, 300);
}

function collectBounded(stream, limit) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  if (stream && typeof stream.on === 'function') {
    stream.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (size >= limit) { truncated = true; return; }
      const room = limit - size;
      if (buf.length > room) {
        chunks.push(buf.subarray(0, room));
        size = limit;
        truncated = true;
      } else {
        chunks.push(buf);
        size += buf.length;
      }
    });
  }
  return { text: () => Buffer.concat(chunks).toString('utf8'), truncated: () => truncated };
}

function scannerReceipt(status, signal, stdout, stderr, stdoutTruncated, stderrTruncated) {
  return [
    `status: ${status ?? 'none'}`,
    `signal: ${signal ?? 'none'}`,
    `stdoutTruncated: ${stdoutTruncated}`,
    `stderrTruncated: ${stderrTruncated}`,
    '--- stdout ---',
    stdout,
    '--- stderr ---',
    stderr,
    '',
  ].join('\n');
}

export function runScanner(command, args, { timeoutMs = SCAN_TIMEOUT_MS, signal, diagnosticPath, secrets, ...options } = {}) {
  return new Promise(resolveRun => {
    if (signal?.aborted) { resolveRun({ cancelled: true }); return; }
    const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = collectBounded(child.stdout, SCANNER_OUTPUT_LIMIT);
    const stderr = collectBounded(child.stderr, SCANNER_OUTPUT_LIMIT);
    let timer, stopTimer, stopped, settled;
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(stopTimer);
      signal?.removeEventListener('abort', cancel);
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
      const merged = { ...outcome, ...stopped };
      const failed = merged.cancelled || merged.timedOut || Boolean(merged.errorCode) || merged.status !== 0;
      let wrote = false;
      if (diagnosticPath && failed) {
        try {
          mkdirSync(dirname(diagnosticPath), { recursive: true });
          writeFileSync(diagnosticPath, scannerReceipt(
            merged.status, merged.signal,
            sanitizeScannerOutput(stdout.text(), secrets),
            sanitizeScannerOutput(stderr.text(), secrets),
            stdout.truncated(), stderr.truncated(),
          ), { mode: 0o600 });
          wrote = true;
        } catch { /* The scan result still stands when the receipt cannot be written. */ }
      }
      resolveRun({ ...merged, ...(wrote ? { diagnosticPath } : {}) });
    };
    const stop = reason => {
      if (stopped) return;
      stopped = reason;
      stopScannerGroup(child.pid);
      // Bound even a failed kill. Pipes are drained separately, so cleanup does not wait on them.
      stopTimer = setTimeout(() => finish({ errorCode: 'TERMINATION_TIMEOUT' }), 1000);
    };
    const cancel = () => stop({ cancelled: true });
    child.once('error', error => finish({ errorCode: error.code ?? 'SPAWN_ERROR' }));
    child.once('close', (status, exitSignal) => {
      stopScannerGroup(child.pid);
      finish({ status, signal: exitSignal });
    });
    signal?.addEventListener('abort', cancel, { once: true });
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    timer = setTimeout(() => stop({ timedOut: true }), timeoutMs);
    if (signal?.aborted) cancel();
  });
}
const CODE = /\.(?:[cm]?[jt]sx?|css|scss|rs)$/i;
const FAST = /\.(?:[cm]?[jt]sx?)$/i;
const NONE = '**/__quality_os_no_match__';
const DEFAULT_PATHS = { sep, isAbsolute };
const alphabetical = (left, right) => left.localeCompare(right, 'en');

export function properties(text) {
  return Object.fromEntries(text.replaceAll(/\\\r?\n\s*/g, '').split(/\r?\n/)
    .filter(line => line.trim() && !/^\s*[#!]/.test(line))
    .map(line => { const at = line.indexOf('='); return at < 0 ? [] : [line.slice(0, at).trim(), line.slice(at + 1).trim()]; })
    .filter(pair => pair.length === 2));
}

export function safeRelativePath(rel, paths = DEFAULT_PATHS) {
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
}

export function inside(root, file) {
  const path = resolve(root, file);
  if (!existsSync(path)) return false;
  const rel = relative(realpathSync(root), realpathSync(path));
  return safeRelativePath(rel);
}

const OP_VAULT = 'BFD Automation';
const SONAR_TOKEN_ITEM = 'SonarQube user tokens';
const OP_TOKEN_NAME = 'OP_SERVICE_ACCOUNT_TOKEN';

// Read the 1Password service-account token from the private bootstrap file.
// The file must be a regular file owned by this user, mode 600, and small.
// Where ownership cannot be checked (Windows), only OP_SERVICE_ACCOUNT_TOKEN works.
const LOCAL_FILES = Object.freeze({ lstatSync, readFileSync });
export function bootstrapToken(path = join(homedir(), '.config', 'bfd', '1password.env'), fs = LOCAL_FILES, uid = process.getuid?.()) {
  if (uid == null) return undefined;
  let info;
  try { info = fs.lstatSync(path); } catch { return undefined; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return undefined;
  if ((info.mode & 0o077) !== 0 || info.uid !== uid) return undefined;
  for (const raw of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim().replaceAll(/^export\s+/g, '');
    if (!line.startsWith(`${OP_TOKEN_NAME}=`)) continue;
    const value = line.slice(OP_TOKEN_NAME.length + 1).trim().replaceAll(/^['"]|['"]$/g, '');
    if (value) return value;
  }
  return undefined;
}

// Why 1Password could not be asked, for the caller to show. Only the runner's own
// messages pass through (they name paths and checks, never a token or `op` output);
// any other error is reduced to its code.
function opFailure(error) {
  if (error instanceof MissingAgentCredentialsError || error instanceof OnePasswordCommandError) return error.message;
  return `The 1Password CLI could not run (${error?.code ?? error?.name ?? 'unknown error'}).`;
}

// One revealed item read from the shared vault; the field is chosen by exact label.
// The service-account token travels only in the child environment, never in argv.
// When `op` cannot be run at all, for example because the runner refused the
// installed one, `report` receives the reason and no value is returned.
export function onePasswordField(item, label, env = process.env, run = spawnSync, bootstrap = bootstrapToken, report = () => {}) {
  const serviceToken = env[OP_TOKEN_NAME]?.trim() || bootstrap();
  if (!serviceToken) return undefined;
  let result;
  try {
    result = createOpRunner({ run, env: { ...env, [OP_TOKEN_NAME]: serviceToken }, timeoutMs: 15000 }).raw(['item', 'get', item, '--vault', OP_VAULT, '--format', 'json', '--reveal']);
  } catch (error) {
    report(opFailure(error));
    return undefined;
  }
  if (result.status !== 0 || !result.stdout) return undefined;
  let data;
  try { data = JSON.parse(result.stdout); } catch { return undefined; }
  const field = Array.isArray(data.fields) ? data.fields.find(entry => entry?.label === label) : undefined;
  return typeof field?.value === 'string' ? field.value.trim() || undefined : undefined;
}

// SONAR_TOKEN or SONAR_USER_TOKEN wins. Otherwise read the "SonarQube user tokens"
// item, whose field label is the server host (with any port). Called once per run.
// `report` is passed to onePasswordField.
export function tokenFor(host, env = process.env, run = spawnSync, bootstrap = bootstrapToken, report = () => {}) {
  const envToken = env.SONAR_TOKEN?.trim() || env.SONAR_USER_TOKEN?.trim();
  if (envToken) return envToken;
  return onePasswordField(SONAR_TOKEN_ITEM, new URL(host).host, env, run, bootstrap, report);
}

export function ruleSets(plugin, activeKeys) {
  const ids = new Set(activeKeys.map(key => key.split(':').at(-1)));
  const all = [], fast = [];
  for (const [name, rule] of Object.entries(plugin.rules)) {
    const id = /rspec\/(S\d+)\//.exec(rule.meta?.docs?.url ?? '')?.[1];
    if (!id || !ids.has(id)) continue;
    all.push(name);
    if (!rule.meta?.docs?.requiresTypeChecking) fast.push(name);
  }
  return { all: all.toSorted(alphabetical), fast: fast.toSorted(alphabetical) };
}

function git(root, args) {
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- fixed git argv, no shell, trusted local checkout
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`Git could not run ${args[0]}; fetch the configured base branch.`);
  return args.includes('-z') ? result.stdout : result.stdout.trim();
}

function scanFile(root, file) {
  const rel = relative(root, resolve(root, file));
  if (!safeRelativePath(rel)) return false;
  let path = root;
  let info;
  try {
    for (const part of rel.split(sep)) {
      path = resolve(path, part);
      info = lstatSync(path);
      if (info.isSymbolicLink()) return false;
    }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
  return info.isFile() && inside(root, file);
}

// Keep each Git layer so staged and unstaged edits cannot cancel a path.
// The scanner reads current worktree bytes, never a committed or index snapshot.
export function changedFiles(root, base) {
  if (git(root, ['ls-files', '--unmerged', '-z', '--'])) {
    throw new Error('Resolve Git merge conflicts before running the Sonar precheck; no analysis was run.');
  }
  const commands = [
    ['diff', '--name-only', '-z', '--diff-filter=ACMRT', `${base}...HEAD`, '--'],
    ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT', '--'],
    ['diff', '--name-only', '-z', '--diff-filter=ACMRT', '--'],
    ['ls-files', '--others', '--exclude-standard', '-z', '--'],
  ];
  const files = new Set(commands.flatMap(args => git(root, args).split('\0').filter(Boolean)));
  return [...files].filter(file => CODE.test(file) && scanFile(root, file)).toSorted(alphabetical);
}

function settings(root) {
  const path = resolve(root, '.quality-os/sonar-local.json');
  const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  scannerPolicy(config);
  const propsPath = resolve(root, 'sonar-project.properties');
  const props = existsSync(propsPath) ? properties(readFileSync(propsPath, 'utf8')) : {};
  const host = config.host?.trim() || props['sonar.host.url'] || process.env.SONAR_HOST_URL?.trim();
  if (host) {
    const url = new URL(host);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Sonar host must be an HTTP(S) URL without credentials, query, or fragment.');
    }
  }
  return { ...config, host: host?.replace(/\/$/, ''), project: props['sonar.projectKey'], props };
}

function result(status, message, extra = {}) {
  return { status, message, ...extra };
}

function apiClient(host, token) {
  return async (path, method = 'GET') => {
    const response = await fetch(`${host}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) {
      const error = new Error(`Sonar API returned HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return {};
    return response.json();
  };
}

export async function collectProfiles(api, project) {
  const response = await api(`/api/qualityprofiles/search?project=${encodeURIComponent(project)}`);
  const profiles = (response.profiles ?? []).filter(profile => ['js', 'ts'].includes(profile.language));
  if (!profiles.length) throw new Error('No JavaScript or TypeScript project profile was returned.');
  const active = [];
  for (const profile of profiles) {
    let count = 0;
    for (let page = 1; page <= 100; page++) {
      const data = await api(`/api/rules/search?activation=true&qprofile=${encodeURIComponent(profile.key)}&ps=500&p=${page}&f=lang`);
      if (!Array.isArray(data.rules) || !Number.isInteger(data.total)) throw new Error('Invalid rule-list response.');
      const batch = data.rules.map(rule => rule.key);
      active.push(...batch); count += batch.length;
      if (count >= data.total) break;
      if (!batch.length || page === 100) throw new Error('Incomplete rule-list response.');
    }
  }
  return { profiles: profiles.map(({ key, language, name }) => ({ key, language, name })), active: [...new Set(active)].toSorted(alphabetical) };
}

async function syncRules(root, config, check) {
  if (!config.host || !config.project) return result('skipped', 'Configure the Sonar host and project before refreshing rules.');
  const require = createRequire(resolve(toolingRoot(root, config), 'package.json'));
  const imported = require('eslint-plugin-sonarjs');
  const plugin = imported.default ?? imported;
  const source = await collectProfiles(apiClient(config.host, tokenFor(config.host)), config.project);
  const payload = {
    schemaVersion: 1, project: config.project, host: config.host, profiles: source.profiles,
    activeRuleKeys: source.active, ...ruleSets(plugin, source.active),
  };
  if (!payload.fast.length) throw new Error('No local rules matched; refusing to turn off local checks.');
  const body = JSON.stringify(payload, null, 2) + '\n';
  const path = resolve(root, '.quality-os/sonar-rules.json');
  if (check) return result(existsSync(path) && readFileSync(path, 'utf8') === body ? 'pass' : 'failed', 'Compared the committed rules with the active project profiles.');
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body);
  return result('pass', `Saved ${payload.all.length} local rules; ${payload.fast.length} need no type information.`, { profiles: payload.profiles });
}

export function editedFiles(payload, root) {
  const found = new Set();
  function visit(value) {
    if (typeof value === 'string') {
      if (FAST.test(value) && inside(root, value)) found.add(relative(root, resolve(root, value)));
      for (const match of value.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)) visit(match[1]);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  }
  visit(payload); return [...found].toSorted(alphabetical);
}

export function toolingRoot(root, config = {}) {
  const selected = resolve(root, config.toolingRoot ?? '.');
  if (selected !== resolve(root) && !inside(root, selected)) throw new Error('toolingRoot must exist inside the repository.');
  return selected;
}

function editCheck(root, files, { label = 'edited', timeoutMs = 30000 } = {}) {
  const config = resolve(root, 'eslint.sonar-hook.config.mjs');
  const binary = resolve(toolingRoot(root, settings(root)), 'node_modules/eslint/bin/eslint.js');
  const rules = resolve(root, '.quality-os/sonar-rules.json');
  if (!existsSync(config) || !existsSync(binary) || !existsSync(rules)) return result('skipped', 'Local Sonar rules or ESLint are missing. Run the documented setup.');
  if (!files.length) return result('pass', `No supported ${label} files.`);
  const run = spawnSync(process.execPath, [binary, '--config', config, '--no-warn-ignored', '--format', 'json', '--', ...files],
    { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  if (run.error || ![0, 1].includes(run.status)) return result('failed', 'The local Sonar check could not complete.');
  let reports;
  try { reports = JSON.parse(run.stdout); } catch { return result('failed', 'ESLint did not return a readable report.'); }
  const issues = reports.flatMap(report => report.messages.map(message => ({ file: relative(root, report.filePath), line: message.line, rule: message.ruleId, message: message.message })));
  return result(issues.length ? 'failed' : 'pass', `${issues.length} local Sonar findings in ${files.length} ${label} files.`, { issues });
}

export function scannerArgs({ branch, reference, sources, tests, host, work, javascriptNodeMaxspace }) {
  if (!/^qlocal-[a-f0-9-]+$/.test(branch)) throw new Error('Invalid disposable scan branch.');
  const args = [`-Dsonar.branch.name=${branch}`, `-Dsonar.newCode.referenceBranch=${reference}`,
    `-Dsonar.inclusions=${sources.join(',') || NONE}`, `-Dsonar.test.inclusions=${tests.join(',') || NONE}`,
    `-Dsonar.host.url=${host}`, `-Dsonar.working.directory=${work}`, '-Dsonar.qualitygate.wait=false'];
  if (javascriptNodeMaxspace !== undefined) args.push(`-Dsonar.javascript.node.maxspace=${javascriptNodeMaxspace}`);
  return args;
}

export async function readIssues(api, project, branch) {
  const issues = [];
  for (let page = 1; page <= 50; page++) {
    const data = await api(`/api/issues/search?componentKeys=${encodeURIComponent(project)}&branch=${encodeURIComponent(branch)}&resolved=false&inNewCodePeriod=true&ps=200&p=${page}`);
    const total = data.paging?.total ?? data.total;
    if (!Array.isArray(data.issues) || !Number.isInteger(total)) throw new Error('Invalid issue-list response.');
    issues.push(...data.issues);
    if (issues.length >= total) return issues;
    if (!data.issues.length) break;
  }
  throw new Error('Incomplete issue-list response; no clean result is available.');
}

export async function referenceReady(api, project, reference) {
  const data = await api(`/api/project_branches/list?project=${encodeURIComponent(project)}`);
  if (!Array.isArray(data.branches)) throw new Error('Invalid reference-branch response.');
  return data.branches.some(branch => branch.name === reference && typeof branch.analysisDate === 'string' && Number.isFinite(Date.parse(branch.analysisDate)));
}

export async function validateAuth(api) {
  try {
    const auth = await api('/api/authentication/validate');
    return auth.valid ? undefined : result('failed', 'Sonar rejected the user token.');
  } catch (error) {
    return error.status === 401 || error.status === 403
      ? result('failed', 'Sonar rejected access for this user token.')
      : result('skipped', 'Sonar cannot be reached or authentication cannot be checked; no clean result.');
  }
}

export async function waitForAnalysis(api, taskId, now = Date.now, pause = milliseconds => new Promise(done => setTimeout(done, milliseconds))) {
  const deadline = now() + 120000;
  while (now() < deadline) {
    const data = await api(`/api/ce/task?id=${encodeURIComponent(taskId)}`);
    if (['FAILED', 'CANCELED'].includes(data.task?.status)) throw new Error('Sonar processing failed.');
    if (data.task?.status === 'SUCCESS' && data.task.analysisId) return data.task.analysisId;
    await pause(2000);
  }
  throw new Error('Sonar processing did not finish before the deadline.');
}

function blockingChecks(gate) {
  return (gate.projectStatus.conditions ?? [])
    .filter(condition => condition.status === 'ERROR' && !/coverage|duplicat/.test(condition.metricKey))
    .map(({ metricKey, actualValue, errorThreshold, comparator }) => ({ metricKey, actualValue, errorThreshold, comparator }));
}

async function hotspotDetails(api, project, branch, checks) {
  if (!checks.some(check => check.metricKey.includes('hotspot'))) return undefined;
  const data = await api(`/api/hotspots/search?project=${encodeURIComponent(project)}&branch=${encodeURIComponent(branch)}&inNewCodePeriod=true&ps=100&p=1`);
  if (!Array.isArray(data.hotspots) || !Number.isInteger(data.paging?.total)) throw new Error('Invalid hotspot-list response.');
  return { total: data.paging.total, complete: data.hotspots.length >= data.paging.total,
    items: data.hotspots.map(({ key, component, line, message, status, resolution }) => ({ key, component, line, message, status, resolution })) };
}

async function cleanUpScan(api, project, branch, outcome) {
  try {
    await api(`/api/project_branches/delete?project=${encodeURIComponent(project)}&branch=${encodeURIComponent(branch)}`, 'POST');
    return outcome;
  } catch {
    return { ...outcome, cleanupWarning: `Could not remove this run's disposable Sonar branch ${branch}.` };
  }
}

async function scannerAvailable(policy) {
  const version = await runScanner('sonar-scanner', ['--version'], { timeoutMs: 10000 });
  if (version.cancelled) return result('failed', 'Scanner was cancelled; no clean result.');
  if (version.timedOut) return result(policy.timeoutStatus, 'Scanner version check timed out; no clean result.');
  if (version.status !== 0) return result('skipped', 'sonar-scanner is unavailable; CI still runs the full scan.');
  return undefined;
}

function diagnosticFields(path) {
  let diagnosticReason = 'No diagnostic receipt was written.';
  if (path) {
    try { diagnosticReason = scannerDiagnosticReason(readFileSync(path, 'utf8')); } catch { /* keep the missing-receipt reason */ }
  }
  return { diagnosticReceipt: path, diagnosticReason };
}

function requireScannerCompletion(scan, policy) {
  if (scan.timedOut) {
    const fields = diagnosticFields(scan.diagnosticPath);
    throw Object.assign(new Error(`Scanner did not finish within ${policy.timeoutMs / 1000} seconds; no clean result. Diagnostic receipt: ${fields.diagnosticReceipt}. ${fields.diagnosticReason}`), { scanTimeoutStatus: policy.timeoutStatus, ...fields });
  }
  if (scan.cancelled) throw new Error('Scanner was cancelled; no clean result.');
  if (scan.errorCode || scan.status !== 0) {
    const fields = diagnosticFields(scan.diagnosticPath);
    throw Object.assign(new Error(`Scanner failed (exit ${scan.status ?? 'none'}). Diagnostic receipt: ${fields.diagnosticReceipt}. ${fields.diagnosticReason}`), fields);
  }
}

// Run the server-synced ESLint rules over every changed JavaScript or TypeScript file first.
// Findings block at once, before any scanner or server call. A pass never replaces the full
// scan: the scanner still runs, and a skipped scan stays skipped with the fast result attached.
async function precheck(root, config) {
  const policy = scannerPolicy(config);
  const base = config.baseRef;
  if (!base || !config.referenceBranch) return result('skipped', 'Set an explicit Git baseRef and Sonar referenceBranch.');
  const files = changedFiles(root, base);
  if (!files.length) return result('pass', 'No supported changed files; no Sonar analysis was run.', { scannedFiles: 0 });
  const fastFiles = files.filter(file => FAST.test(file));
  const fast = editCheck(root, fastFiles, { label: 'changed', timeoutMs: 120000 });
  // Only a completed run returns an issues list. A crash, timeout or unreadable
  // report checked nothing, so it must not claim the changed files.
  const fastCheck = { status: fast.status, message: fast.message, checkedFiles: Array.isArray(fast.issues) ? fastFiles.length : 0 };
  if (fast.issues?.length) {
    return result('failed', `${fast.message} Fix them before the full Sonar scan; no scan was started.`, { fastCheck, issues: fast.issues });
  }
  const outcome = await fullScan(root, config, policy, files);
  if (outcome.status === 'skipped' && fast.status === 'pass') {
    outcome.message = `Fast Sonar rules passed on ${fastFiles.length} changed files. Full scan skipped: ${outcome.message}`;
  }
  return { ...outcome, fastCheck };
}

async function fullScan(root, config, policy, files) {
  if (!config.host || !config.project) return result('skipped', 'Sonar host or project is missing; CI still runs the full scan.');
  let opProblem = '';
  const token = tokenFor(config.host, process.env, spawnSync, bootstrapToken, problem => { opProblem = ` 1Password could not be read: ${problem}`; });
  if (!token) return result('skipped', `No Sonar user token. Set SONAR_TOKEN or SONAR_USER_TOKEN, or add this server to the "SonarQube user tokens" item in the BFD Automation 1Password vault; CI still runs the full scan.${opProblem}`);
  const scannerError = await scannerAvailable(policy);
  if (scannerError) return scannerError;
  const api = apiClient(config.host, token);
  const authError = await validateAuth(api);
  if (authError) return authError;
  if (!await referenceReady(api, config.project, config.referenceBranch)) return result('skipped', `Sonar reference branch ${config.referenceBranch} has no completed analysis. Run the first full CI scan before comparing changed files; no clean result.`);
  const branch = `qlocal-${git(root, ['rev-parse', '--short=12', 'HEAD'])}-${randomUUID()}`;
  const test = new RegExp(config.testPattern ?? String.raw`(?:^|/)(?:tests?|__tests__)/|\.(?:test|spec)\.`);
  const tests = files.filter(file => test.test(file));
  const sources = files.filter(file => !test.test(file));
  const work = resolve(root, '.quality-os/scans', branch);
  const args = scannerArgs({
    branch, reference: config.referenceBranch, sources, tests, host: config.host, work,
    javascriptNodeMaxspace: policy.javascriptNodeMaxspace,
  });
  const diagnosticPath = resolve(work, 'scanner-diagnostic.txt');
  let outcome;
  let analysisId;
  let failedChecks;
  let hotspots;
  try {
    const scan = await runScanner('sonar-scanner', args, { cwd: root, timeoutMs: policy.timeoutMs,
      diagnosticPath, secrets: [token], env: { ...process.env, SONAR_TOKEN: token } });
    requireScannerCompletion(scan, policy);
    const receipt = properties(readFileSync(resolve(work, 'report-task.txt'), 'utf8'));
    if (!receipt.ceTaskId) throw new Error('Scanner did not produce a processing-task receipt.');
    analysisId = await waitForAnalysis(api, receipt.ceTaskId);
    // Read the gate for this exact analysis, never an older branch result.
    const gate = await api(`/api/qualitygates/project_status?analysisId=${encodeURIComponent(analysisId)}`);
    if (!['OK', 'ERROR'].includes(gate.projectStatus?.status)) throw new Error('No gate result for this analysis.');
    const issues = await readIssues(api, config.project, branch);
    // A red issue/hotspot gate with an empty index is not a clean scan. Coverage alone is
    // expected on a changed-file scan, which deliberately does not upload a coverage report.
    failedChecks = blockingChecks(gate);
    hotspots = await hotspotDetails(api, config.project, branch, failedChecks);
    if (!issues.length && failedChecks.length) throw new Error('The exact scan gate found a problem but its issue index is not ready, or a hotspot requires review.');
    outcome = result(issues.length ? 'failed' : 'pass', `${issues.length} new Sonar issues against ${config.referenceBranch}.`,
      { analysisId, scannedFiles: files.length, failedChecks, hotspots, issues: issues.map(({ component, line, rule, message }) => ({ component, line, rule, message })) });
  } catch (error) {
    outcome = result(error.scanTimeoutStatus ?? 'failed', error.message, {
      analysisId, scannedFiles: files.length, failedChecks, hotspots,
      ...(error.diagnosticReceipt ? { diagnosticReceipt: error.diagnosticReceipt, diagnosticReason: error.diagnosticReason } : {}),
    });
  }
  finally {
    outcome = await cleanUpScan(api, config.project, branch, outcome);
  }
  return outcome;
}

export async function main(args = process.argv.slice(2), root = process.cwd()) {
  const [command, ...rest] = args;
  let outcome;
  try {
    if (command === 'agent-edit') {
      const input = readFileSync(0, 'utf8');
      let payload; try { payload = JSON.parse(input); } catch { payload = input; }
      outcome = editCheck(root, editedFiles(payload, root));
    } else if (command === 'lint') outcome = editCheck(root, rest.filter(file => FAST.test(file) && inside(root, file)));
    else if (command === 'rules') outcome = await syncRules(root, settings(root), rest.includes('--check'));
    else if (command === 'precheck') outcome = await precheck(root, settings(root));
    else if (command === 'checksum') outcome = result('pass', createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex'));
    else outcome = result('failed', 'Usage: sonar-local.mjs rules [--check] | precheck | agent-edit | lint <files> | checksum');
  } catch (error) { outcome = result('failed', error.message); }
  console.log(JSON.stringify(outcome, null, 2));
  // Edit-time feedback is advisory. It must not trap an agent in a write-hook loop.
  return command === 'agent-edit' ? 0 : EXIT[outcome.status];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
