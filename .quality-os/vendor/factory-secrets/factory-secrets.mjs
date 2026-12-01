// One shared BFD team vault: BFD Automation.
//
// Factory apps keep their 1Password copies of runtime and deployment secrets as
// tagged items in that vault. Every `op` call goes through the guarded runner
// below, which only uses the agent service account and refuses any command that
// would need a person: creating vaults or service accounts, signing in, picking a
// personal account, or naming another vault.
//
// Plain ESM with only Node built-ins, so every template and the Factory CLI can
// vendor the same file.
import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative, sep, win32 } from "node:path";

export const FACTORY_SECRETS_POLICY = Object.freeze({
  version: "1.0.22",
  accountUuid: "SSQYYI7BAVETNJBT4V3F3AKEIY",
  accountUrl: "https://blackflagdesign.1password.com/",
  vault: "BFD Automation",
  itemPrefix: "factory-app",
  itemName: "runtime-and-deployment-secrets",
  tag: "factory-app",
});

export const SHARED_VAULT = FACTORY_SECRETS_POLICY.vault;

// The two rule sentences every Factory doc states verbatim.
export const SHARED_VAULT_RULE = "One shared BFD team vault: BFD Automation";
export const AGENT_ONLY_RULE =
  "Factory runs end to end with agent credentials only; no step may need a person's credential, biometrics or a desktop prompt.";

export const APP_SECRET_ENVIRONMENTS = Object.freeze(["production", "staging", "uat", "shared"]);

const TOKEN_NAME = "OP_SERVICE_ACCOUNT_TOKEN";
const MAX_BOOTSTRAP_BYTES = 4096;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export class OnePasswordGuardError extends Error {
  constructor(message) {
    super(message);
    this.name = "OnePasswordGuardError";
  }
}

export class MissingAgentCredentialsError extends Error {
  constructor(message) {
    super(message);
    this.name = "MissingAgentCredentialsError";
  }
}

export class OnePasswordCommandError extends Error {
  constructor(message, { status, stderr } = {}) {
    super(message);
    this.name = "OnePasswordCommandError";
    this.status = status;
    this.stderr = stderr;
  }
}

// --- Guard -------------------------------------------------------------------

// Commands the agent service account may run. Everything else is refused before
// `op` starts, so a refused command can never open a prompt.
const ALLOWED = Object.freeze({
  "--version": null,
  whoami: null,
  read: null,
  item: new Set(["get", "list", "create", "edit", "delete"]),
  document: new Set(["get", "list", "create", "edit", "delete"]),
  vault: new Set(["get"]),
  "service-account": new Set(["ratelimit"]),
});

const NEEDS_VAULT = new Set(["item", "document"]);

function refuse(args, why) {
  throw new OnePasswordGuardError(`Refused \`op ${args.slice(0, 2).join(" ")}\`: ${why} ${SHARED_VAULT_RULE}. ${AGENT_ONLY_RULE}`);
}

function vaultFromReference(reference) {
  const match = /^op:\/\/([^/]+)\//.exec(reference);
  return match ? decodeURIComponent(match[1]) : null;
}

function assertCommandAllowed(args) {
  const [command, sub] = args;
  if (args.some((arg) => arg === "--can-create-vaults" || arg.startsWith("--can-create-vaults="))) {
    refuse(args, "vault-creation permission is never requested.");
  }
  if (command === "signin" || command === "signout" || (command === "account" && sub === "add")) {
    refuse(args, "Factory never signs in as a person; it uses the agent service account token.");
  }
  if (command === "vault" && !ALLOWED.vault.has(sub)) refuse(args, "Factory never creates or changes vaults.");
  if (command === "service-account" && !ALLOWED["service-account"].has(sub)) {
    refuse(args, "Factory never creates service accounts.");
  }
  if (!Object.hasOwn(ALLOWED, command)) refuse(args, "this command is not on the agent allowlist.");
  if (ALLOWED[command] && !ALLOWED[command].has(sub)) refuse(args, "this subcommand is not on the agent allowlist.");
}

function vaultOption(args, index) {
  const arg = args[index];
  if (arg === "--vault") return args[index + 1] ?? "";
  if (arg.startsWith("--vault=")) return arg.slice("--vault=".length);
  return undefined;
}

// Returns how many vaults the arguments name; each must be the shared vault.
function assertSharedVaultOnly(args) {
  let vaults = 0;
  args.forEach((arg, index) => {
    if (arg === "--account" || arg.startsWith("--account=")) {
      refuse(args, "a personal account selector would bypass the agent service account.");
    }
    const vault = vaultOption(args, index);
    if (vault !== undefined) {
      vaults += 1;
      if (vault !== SHARED_VAULT) refuse(args, `vault "${vault}" is not the shared vault.`);
    }
    if (arg.startsWith("op://") && vaultFromReference(arg) !== SHARED_VAULT) {
      refuse(args, `reference names vault "${vaultFromReference(arg) ?? "?"}", not the shared vault.`);
    }
  });
  return vaults;
}

/**
 * Throws OnePasswordGuardError unless `args` is a command the agent service
 * account may run against the shared vault.
 */
export function assertAllowedOpArgs(args) {
  if (!Array.isArray(args) || args.length === 0 || args.some((arg) => typeof arg !== "string")) {
    throw new OnePasswordGuardError("op arguments must be a non-empty list of strings.");
  }
  assertCommandAllowed(args);
  const vaults = assertSharedVaultOnly(args);
  if (args[0] === "vault" && args[2] !== SHARED_VAULT) refuse(args, "vault get must name the shared vault.");
  if (NEEDS_VAULT.has(args[0]) && vaults === 0) refuse(args, `pass --vault "${SHARED_VAULT}" explicitly.`);
  if (args[0] === "read" && !args.some((arg) => arg.startsWith("op://"))) refuse(args, "read needs an op:// reference.");
}

// --- Agent credentials -------------------------------------------------------

export function bootstrapTokenPath(home = userInfo().homedir) {
  return join(home, ".config", "bfd", "1password.env");
}

// The bootstrap file must be a regular file owned by this user, mode 600 and at
// most 4 KiB. Returns null when the file does not exist.
export function readBootstrapToken(file, uid = process.getuid?.()) {
  let info;
  try {
    info = lstatSync(file);
  } catch {
    return null;
  }
  if (uid == null) throw new MissingAgentCredentialsError(`Set ${TOKEN_NAME}; this system cannot check that ${file} is private.`);
  if (!info.isFile() || info.isSymbolicLink()) throw new MissingAgentCredentialsError(`${file} must be a regular file.`);
  if ((info.mode & 0o077) !== 0) throw new MissingAgentCredentialsError(`${file} must have mode 600.`);
  if (info.uid !== uid) throw new MissingAgentCredentialsError(`${file} must be owned by the current user.`);
  if (info.size > MAX_BOOTSTRAP_BYTES) throw new MissingAgentCredentialsError(`${file} exceeds ${MAX_BOOTSTRAP_BYTES} bytes.`);
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim().replaceAll(/^export\s+/g, "");
    if (!line.startsWith(`${TOKEN_NAME}=`)) continue;
    const value = line.slice(TOKEN_NAME.length + 1).trim().replaceAll(/^['"]|['"]$/g, "");
    if (value) return value;
  }
  return null;
}

/**
 * The environment every `op` call runs with: the agent service-account token,
 * and the desktop-app integration switched off so `op` can never prompt.
 */
export function agentOpEnvironment({ env = process.env, home = userInfo().homedir, uid = process.getuid?.() } = {}) {
  const token = env[TOKEN_NAME]?.trim() || readBootstrapToken(bootstrapTokenPath(home), uid);
  if (!token) {
    throw new MissingAgentCredentialsError(
      `Agent 1Password credentials are missing: set ${TOKEN_NAME} or create ${bootstrapTokenPath(home)} (mode 600), ` +
        `for example by running under \`bfd credentials run --target <tool> -- <command>\`. ${AGENT_ONLY_RULE}`,
    );
  }
  const out = { ...env, [TOKEN_NAME]: token, OP_BIOMETRIC_UNLOCK_ENABLED: "false" };
  delete out.OP_ACCOUNT;
  return out;
}

function shortError(result) {
  const text = String(result?.stderr || result?.stdout || "").replaceAll(/op:\/\/\S+/g, "op://[redacted]").trim();
  return text.split("\n").at(-1)?.slice(0, 300) || `exit ${result?.status ?? "?"}`;
}

// Why a file or folder could be replaced by someone else, or null when it cannot:
// writable by its group or other users, or owned by neither root nor `uid`. The
// owner check is skipped when `uid` is undefined (Windows).
function ownershipProblem(info, uid) {
  if (info.mode & 0o022) return `is writable by its group or other users (mode ${(info.mode & 0o777).toString(8)})`;
  return ownerProblem(info, uid);
}

// The owner half of ownershipProblem, on its own for sticky folders.
function ownerProblem(info, uid) {
  if (uid !== undefined && info.uid !== 0 && info.uid !== uid) return `is owned by uid ${info.uid}, not root or the current user`;
  return null;
}

// macOS extended ACL grants are not reflected in st_mode. Read the system ACL
// listing without the launch environment or credentials, and fail closed on errors.
const MACOS_READ_ONLY_ACL = new Set([
  "read", "list", "execute", "search", "readattr", "readextattr", "readsecurity", "synchronize",
  "file_inherit", "directory_inherit", "limit_inherit", "only_inherit",
]);

export function macosAclProblem(file, run = spawnSync) {
  const result = run("/bin/ls", ["-lde", file], {
    env: { LANG: "C", LC_ALL: "C" }, cwd: "/", encoding: "utf8",
    timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    return "has a macOS ACL that could not be checked";
  }
  return macosAclListingProblem(result.stdout);
}

function macosAclListingProblem(listing) {
  const [header, ...entries] = listing.trimEnd().split("\n");
  if (!/^[d-][rwxstST-]{9}[+@ ]/.test(header) || (header[10] === "+" && !entries.length)) {
    return "has a macOS ACL that could not be checked";
  }
  for (const entry of entries) {
    const match = /^\s+\d+: .+ (allow|deny) ([a-z_,]+)$/.exec(entry);
    if (!match) return "has a macOS ACL that could not be checked";
    if (match[1] === "allow" && match[2].split(",").some(permission => !MACOS_READ_ONLY_ACL.has(permission))) {
      return "has a macOS ACL granting write, replacement or permission-changing access";
    }
  }
  return null;
}

// Check ancestors through the filesystem root. Sticky ancestors above the
// installation root protect entries from replacement by other accounts.
function directoryProblem(file, root, uid, platform) {
  let directory = dirname(file);
  while (true) {
    const problem = folderProblem(directory, root, uid, platform);
    if (problem) return `${directory} ${problem}`;
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

// One folder's problem, or null. Above the installation root a sticky folder may be
// writable by others, because only an entry's owner can rename it there.
function folderProblem(directory, root, uid, platform) {
  const info = statSync(directory);
  const aboveRoot = directory !== root && !directory.startsWith(root + sep);
  const sticky = aboveRoot && (info.mode & 0o1000);
  const problem = sticky ? ownerProblem(info, uid) : ownershipProblem(info, uid);
  if (problem) return problem;
  return platform === "darwin" ? macosAclProblem(directory) : null;
}

function runnableByCurrentUser(file, info) {
  // macOS passes access() on an ACL execute grant even when no execute bit is set,
  // but exec then fails, so an execute bit is required as well.
  if (!(info.mode & 0o111)) return false;
  try {
    // The OS accounts for named-user/group ACLs as well as mode permissions.
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks one installation location for an executable the runner may start.
 * Returns `{ path }` for an acceptable executable, `{ refusal }` with the reason
 * when one exists but fails a check, or `{}` when nothing is installed there. A
 * link to a missing file is a refusal, not an absence.
 * Paths are resolved through symlinks first, so a Homebrew link is judged by the
 * folders its target lives in. `resolveTrustedOp` and `resolveTrustedGit` use it
 * for each of their fixed locations; it is exported for tests and diagnostics.
 */
export function inspectExecutableCandidate(root, executable, { uid = process.getuid?.(), platform = process.platform } = {}) {
  const candidate = join(root, executable);
  try {
    const resolved = realpathSync(candidate);
    const trustedRoot = realpathSync(root);
    const shown = resolved === candidate ? candidate : `${candidate} (resolves to ${resolved})`;
    if (!resolved.startsWith(`${trustedRoot}${sep}`)) return { refusal: `${shown} is outside ${trustedRoot}` };
    const info = statSync(resolved);
    if (!info.isFile()) return { refusal: `${shown} is not a regular file` };
    // Windows op candidates come only from the protected roots below. Realpath
    // containment above refuses executables that link outside their root.
    if (platform === "win32") return { path: resolved };
    if (!runnableByCurrentUser(resolved, info)) return { refusal: `${shown} is not executable` };
    const problem = ownershipProblem(info, uid);
    if (problem) return { refusal: `${shown} ${problem}` };
    const acl = platform === "darwin" ? macosAclProblem(resolved) : null;
    if (acl) return { refusal: `${shown} ${acl}` };
    const folder = directoryProblem(resolved, trustedRoot, uid, platform);
    return folder ? { refusal: `${shown}: ${folder}` } : { path: resolved };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return brokenLink(candidate);
    return { refusal: `${candidate} could not be checked (${error.code ?? error.name})` };
  }
}

// A link to a file that is gone is a broken install, which is worth naming. Without
// this, a removed Homebrew cask reads exactly like no op at all.
function brokenLink(candidate) {
  try {
    return { refusal: `${candidate} links to ${readlinkSync(candidate)}, which does not exist` };
  } catch {
    // Not a link either, so nothing is installed at this location.
    return {};
  }
}

// Node obtains sharedObjects from EnumProcessModules/GetModuleFileNameW. kernel32 is
// an OS KnownDLL already loaded into this process, not a file searched via PATH.
// Never write/log the report: it can include the parent environment and secrets.
export function windowsSystemDirectory(getReport = () => process.report.getReport()) {
  let modules;
  try { modules = getReport().sharedObjects; } catch { modules = []; }
  const kernels = (Array.isArray(modules) ? modules : []).filter(file =>
    typeof file === "string" && win32.basename(file).toLowerCase() === "kernel32.dll");
  if (kernels.length !== 1 || !/^[a-z]:\\/i.test(kernels[0])) {
    throw new MissingAgentCredentialsError("Cannot determine authoritative Windows system directory; refusing executable lookup.");
  }
  return win32.dirname(kernels[0]);
}

function systemPowerShell(system) {
  return win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function windowsKnownFolders({ getReport, run = spawnSync } = {}) {
  const system = windowsSystemDirectory(getReport);
  // .NET Framework delegates these SpecialFolder values to the Windows Shell API.
  // No profiles, inherited environment, project working directory, or credentials.
  // Direct .NET output avoids importing PowerShell.Utility just to serialize roots.
  const script = `$PSModuleAutoLoadingPreference = 'None'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine([Environment]::GetFolderPath('ProgramFiles'))
[Console]::WriteLine([Environment]::GetFolderPath('ProgramFilesX86'))
[Console]::WriteLine([Environment]::SystemDirectory)`;
  const result = run(systemPowerShell(system), ["-NoProfile", "-NonInteractive", "-Command", script], {
    cwd: system, env: { SystemRoot: win32.dirname(system) },
    encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error?.code === "ETIMEDOUT") {
    throw new MissingAgentCredentialsError("Authoritative Windows folder lookup timed out; refusing executable lookup.");
  }
  const roots = typeof result.stdout === "string" ? result.stdout.trim().split(/\r?\n/) : [];
  if (result.error || result.status !== 0 || roots.length !== 3 || !roots.every(root => /^[a-z]:\\/i.test(root))) {
    throw new MissingAgentCredentialsError("Cannot determine authoritative Windows known folders; refusing executable lookup.");
  }
  const [programFiles, programFilesX86, systemDirectory] = roots;
  return { programFiles, programFilesX86, system: systemDirectory };
}

// Lazy enumeration retains account-local Git even when machine folder discovery fails.
function* executableLocations(name, home, platform, knownFolders) {
  if (platform !== "win32") {
    yield* [join(home, ".local"), "/opt/homebrew", "/usr/local", "/usr"].map(root => [root, join("bin", name)]);
    return;
  }
  if (name === "git") yield [join(home, "AppData", "Local", "Programs", "Git"), join("cmd", "git.exe")];
  const roots = knownFolders();
  const executable = name === "op" ? join("1Password CLI", "op.exe") : join("Git", "cmd", "git.exe");
  yield* [roots.programFiles, roots.programFilesX86].map(root => [root, executable]);
  yield [roots.system, `${name}.exe`];
}

// The first acceptable executable in the fixed locations. When none is acceptable,
// the error names every installed one that was refused and why, so a refused
// install (for example Homebrew's group-writable Caskroom) is not mistaken for a
// missing one.
function resolveTrustedExecutable(name, { home = userInfo().homedir, uid = process.getuid?.(), platform = process.platform, knownFolders = windowsKnownFolders } = {}) {
  const refusals = [];
  for (const [root, executable] of executableLocations(name, home, platform, knownFolders)) {
    const { path, refusal } = inspectExecutableCandidate(root, executable, { uid, platform });
    if (path) return path;
    if (refusal) refusals.push(refusal);
  }
  const install = platform === "win32"
    ? `Install ${name}.exe under the OS-known Program Files or System directory; op refuses LocalAppData and WinGet user paths.`
    : `Install ${name} in a standard trusted installation directory; project PATH and environment HOME are never used for executable selection.`;
  throw new MissingAgentCredentialsError(refusals.length ? `${install} Refused: ${refusals.join("; ")}.` : install);
}

export function resolveTrustedGit(options = {}) {
  return resolveTrustedExecutable("git", options);
}

export function resolveTrustedOp(options = {}) {
  return resolveTrustedExecutable("op", options);
}

// POSIX modes do not restrict Windows ACLs. Protect the empty directory before
// writing any item JSON, and never give this helper the service-account token.
function protectWindowsTemplateDirectory(dir, run) {
  const script = `
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$acl.SetOwner($identity)
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath $env:FACTORY_TEMPLATE_DIR -AclObject $acl
$actual = Get-Acl -LiteralPath $env:FACTORY_TEMPLATE_DIR
if (-not $actual.AreAccessRulesProtected) { throw 'ACL inheritance remains enabled' }
$rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $identity -or $rules[0].AccessControlType -ne 'Allow') { throw 'Unexpected directory ACL' }
`;
  const system = windowsSystemDirectory();
  const result = run(systemPowerShell(system),
    ["-NoProfile", "-NonInteractive", "-Command", script], {
      cwd: system, env: { SystemRoot: win32.dirname(system), FACTORY_TEMPLATE_DIR: dir },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
    });
  if (result.status !== 0 || result.error) throw new Error("Cannot establish a private Windows ACL for the item template.");
}

// op 2.x no longer reads an item template from piped stdin: `op item create -`
// fails with "provide the item category with '--category' flag". Item create and
// edit therefore receive their JSON through --template, as an owner-only file in
// a private temporary directory that is removed as soon as op returns.
function itemTemplateFile(args, input, platform, run) {
  if (input === undefined || args[0] !== "item" || (args[1] !== "create" && args[1] !== "edit")) return null;
  const dir = mkdtempSync(join(tmpdir(), "factory-secrets-op-"));
  const file = join(dir, "item.json");
  try {
    if (platform === "win32") protectWindowsTemplateDirectory(dir, run);
    writeFileSync(file, input, { mode: 0o600, flag: "wx" });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    args: [...args.filter((arg) => arg !== "-"), "--template", file],
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Returns `op(args, { input, timeoutMs })`, which checks the arguments, runs `op`
 * with the agent service account, and returns stdout. A non-zero exit throws
 * OnePasswordCommandError. `op.raw` returns the spawn result instead, for callers
 * that read `status` themselves. `run` has spawnSync's signature, for tests.
 */
export function createOpRunner({ run = spawnSync, env = process.env, home, uid, platform = process.platform, timeoutMs = 30_000, resolveOp = run === spawnSync ? resolveTrustedOp : () => "/usr/bin/op" } = {}) {
  const raw = (args, options = {}) => {
    assertAllowedOpArgs(args);
    const executable = resolveOp({ home, uid, platform, env });
    const opEnv = agentOpEnvironment({ env, home, uid });
    const template = itemTemplateFile(args, options.input, platform, run);
    let result;
    try {
      result = run(executable, template ? template.args : args, {
        encoding: "utf8",
        env: opEnv,
        input: template ? undefined : options.input,
        stdio: [options.input === undefined || template ? "ignore" : "pipe", "pipe", "pipe"],
        timeout: options.timeoutMs ?? timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
    } finally {
      template?.remove();
    }
    if (result?.error?.code === "ENOENT") {
      throw new MissingAgentCredentialsError("The 1Password CLI `op` is not installed or not on PATH.");
    }
    if (result?.error?.code === "ETIMEDOUT" || result?.signal === "SIGTERM") {
      throw new OnePasswordCommandError(
        `op ${args.slice(0, 2).join(" ")} timed out. The agent service account never waits for a prompt; check the token and network.`,
        { status: result?.status },
      );
    }
    if (result?.error) throw result.error;
    return result;
  };
  const op = (args, options = {}) => {
    const result = raw(args, options);
    if (result.status !== 0) {
      throw new OnePasswordCommandError(`op ${args.slice(0, 2).join(" ")} failed: ${shortError(result)}`, {
        status: result.status,
        stderr: result.stderr,
      });
    }
    return result.stdout;
  };
  op.raw = raw;
  return op;
}

function parseJson(text, context) {
  try {
    return JSON.parse(text || "null");
  } catch (error) {
    throw new OnePasswordCommandError(`Invalid JSON from op ${context}: ${error?.message ?? error}`);
  }
}

function normalizedAccountUrl(value) {
  try {
    const url = new URL(value);
    url.hostname = url.hostname.toLowerCase();
    const href = url.href;
    let end = href.length;
    while (end > 0 && href[end - 1] === "/") end--;
    return href.slice(0, end);
  } catch { return null; }
}

/**
 * Doctor check: `op whoami` must be the agent service account. Never prompts;
 * missing credentials throw MissingAgentCredentialsError.
 */
export function requireServiceAccount(op = createOpRunner()) {
  const who = parseJson(op(["whoami", "--format", "json"], { timeoutMs: 15_000 }), "whoami");
  const userType = who?.user_type ?? who?.UserType ?? null;
  if (userType !== "SERVICE_ACCOUNT") {
    throw new OnePasswordGuardError(
      `1Password is signed in as ${userType ?? "an unknown identity"}, not the agent service account. ${AGENT_ONLY_RULE}`,
    );
  }
  if (who.account_uuid !== FACTORY_SECRETS_POLICY.accountUuid || normalizedAccountUrl(who.url) !== normalizedAccountUrl(FACTORY_SECRETS_POLICY.accountUrl)) {
    throw new OnePasswordGuardError("The service account must belong to the pinned BFD 1Password account.");
  }
  return { ok: true, userType, url: who.url, vault: SHARED_VAULT };
}

/** Prove read, create, edit and archive permissions before provisioning. */
export function requireSharedVaultWriteAccess(op = createOpRunner()) {
  const identity = requireServiceAccount(op);
  const title = `factory-preflight/${randomUUID()}`;
  const item = { title, category: "SECURE_NOTE", tags: ["factory-preflight"], fields: [] };
  const created = parseJson(op(["item", "create", "-", "--vault", SHARED_VAULT, "--format", "json"], {
    input: JSON.stringify(item),
  }), "preflight create");
  if (!created?.id) throw new OnePasswordCommandError(`Preflight create returned no item ID for ${title}.`);
  try {
    op(["item", "get", created.id, "--vault", SHARED_VAULT, "--format", "json"]);
    op(["item", "edit", created.id, "--vault", SHARED_VAULT], { input: JSON.stringify({ ...item, id: created.id }) });
  } finally {
    op(["item", "delete", created.id, "--vault", SHARED_VAULT, "--archive"]);
  }
  return { ...identity, writeAccess: true };
}

// --- App secret items --------------------------------------------------------

export function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG.test(slug)) throw new Error(`Invalid app slug "${slug}".`);
  return slug;
}

export function appSecretItemTitle(slug, environment) {
  assertSlug(slug);
  if (!APP_SECRET_ENVIRONMENTS.includes(environment)) throw new Error(`Unknown app secret environment "${environment}".`);
  return `${FACTORY_SECRETS_POLICY.itemPrefix}/${slug}/${environment}/${FACTORY_SECRETS_POLICY.itemName}`;
}

export function appSecretTags(slug, environment) {
  appSecretItemTitle(slug, environment);
  return [FACTORY_SECRETS_POLICY.tag, slug, environment];
}

/** production, staging or uat when the name carries that word; otherwise shared. */
export function environmentForSecret(name) {
  const parts = new Set(String(name).toUpperCase().split(/[^A-Z0-9]+/));
  if (parts.has("PRODUCTION") || parts.has("PROD")) return "production";
  if (parts.has("STAGING")) return "staging";
  if (parts.has("UAT")) return "uat";
  return "shared";
}

export function groupSecretsByEnvironment(values, classify = environmentForSecret) {
  const groups = Object.fromEntries(APP_SECRET_ENVIRONMENTS.map((environment) => [environment, {}]));
  for (const [name, value] of Object.entries(values ?? {})) {
    if (value === null || value === undefined || value === "") continue;
    const environment = classify(name);
    if (!groups[environment]) throw new Error(`Secret ${name} maps to unknown environment "${environment}".`);
    groups[environment][name] = String(value);
  }
  return groups;
}

/** A 1Password item template. Public values are STRING, everything else CONCEALED. */
export function buildAppSecretItem({ slug, environment, values, publicFields = [], notes }) {
  const isPublic = new Set(publicFields);
  const fields = [
    {
      id: "notesPlain",
      label: "notesPlain",
      type: "STRING",
      purpose: "NOTES",
      value: notes ?? `${environment} runtime and deployment secrets for ${slug}, written by BFD Factory OS.`,
    },
  ];
  for (const [label, value] of Object.entries(values)) {
    if (value === null || value === undefined || value === "") continue;
    fields.push({ id: label, label, type: isPublic.has(label) ? "STRING" : "CONCEALED", value: String(value) });
  }
  return {
    title: appSecretItemTitle(slug, environment),
    category: "API_CREDENTIAL",
    tags: appSecretTags(slug, environment),
    fields,
  };
}

function itemsTitled(op, title) {
  const listed = parseJson(op(["item", "list", "--vault", SHARED_VAULT, "--format", "json"]), "item list");
  return (Array.isArray(listed) ? listed : []).filter((entry) => entry?.title === title);
}

function archiveConcurrentDuplicate(op, title, id) {
  if (!itemsTitled(op, title).some(entry => entry.id === id)) return;
  try {
    op(["item", "delete", id, "--vault", SHARED_VAULT, "--archive"]);
  } catch (error) {
    // Archival is idempotent across writers only when readback proves absence.
    if (itemsTitled(op, title).some(entry => entry.id === id)) throw error;
  }
}

function reconcileConcurrentItems(op, item, observed) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const [kept, ...duplicates] = observed.toSorted((a, b) => String(a.id).localeCompare(String(b.id), "en"));
    if (!kept) break;
    try {
      const current = parseJson(op(["item", "get", kept.id, "--vault", SHARED_VAULT, "--format", "json"]), "item get");
      op(["item", "edit", kept.id, "--vault", SHARED_VAULT], {
        input: JSON.stringify({ ...current, ...item, id: kept.id }),
      });
    } catch (error) {
      observed = itemsTitled(op, item.title);
      if (observed.some(entry => entry.id === kept.id)) throw error;
      continue;
    }
    for (const duplicate of duplicates) archiveConcurrentDuplicate(op, item.title, duplicate.id);
    observed = itemsTitled(op, item.title);
    if (observed.length === 1 && observed[0].id === kept.id) {
      return { title: item.title, id: kept.id, action: "updated-concurrently" };
    }
  }
  throw new OnePasswordCommandError("Concurrent escrow did not converge to one item; rerun before marking the step complete.");
}

/**
 * Creates or replaces the item with this exact title. Never leaves two items
 * with one title: an existing duplicate stops the write, and a duplicate created
 * by a concurrent run is archived again straight away.
 */
export function upsertAppSecretItem(op, item) {
  const existing = itemsTitled(op, item.title);
  if (existing.length > 1) {
    throw new OnePasswordCommandError(
      `${existing.length} items in ${SHARED_VAULT} are titled "${item.title}". Archive the extras, then rerun.`,
    );
  }
  if (existing.length === 1) {
    const id = existing[0].id;
    const current = parseJson(op(["item", "get", id, "--vault", SHARED_VAULT, "--format", "json"]), "item get");
    op(["item", "edit", id, "--vault", SHARED_VAULT], {
      input: JSON.stringify({ ...current, title: item.title, category: item.category, tags: item.tags, fields: item.fields, id }),
    });
    return { title: item.title, id, action: "updated" };
  }
  const created = parseJson(
    op(["item", "create", "-", "--vault", SHARED_VAULT, "--tags", item.tags.join(","), "--format", "json"], {
      input: JSON.stringify(item),
    }),
    "item create",
  );
  const observed = itemsTitled(op, item.title);
  if (!created?.id || observed.length === 0) {
    throw new OnePasswordCommandError("Created escrow item was not visible in readback; rerun before marking the step complete.");
  }
  if (observed.length === 1 && observed[0].id === created.id) {
    return { title: item.title, id: created.id, action: "created" };
  }
  return reconcileConcurrentItems(op, item, observed);
}

/**
 * Writes one item per environment that has values. `values` is a flat
 * NAME -> value map; names are grouped by environmentForSecret unless
 * `classify` is given. Dry runs only report the titles they would write.
 */
export function escrowAppSecrets(
  { slug, values, publicFields = [], classify, dryRun = false, log = () => {} },
  { op } = {},
) {
  assertSlug(slug);
  const groups = groupSecretsByEnvironment(values, classify);
  const items = [];
  for (const environment of APP_SECRET_ENVIRONMENTS) {
    const entries = groups[environment];
    if (Object.keys(entries).length === 0) continue;
    const item = buildAppSecretItem({ slug, environment, values: entries, publicFields });
    const fields = item.fields.filter((field) => field.id !== "notesPlain").map((field) => field.label);
    if (dryRun) {
      log(`[dry-run/1password] would upsert "${item.title}" in ${SHARED_VAULT}`);
      items.push({ title: item.title, environment, action: "planned", fields });
      continue;
    }
    const result = upsertAppSecretItem(op ?? createOpRunner(), item);
    log(`[1password] ${result.action} "${item.title}" in ${SHARED_VAULT}`);
    items.push({ ...result, environment, fields });
  }
  return { status: dryRun ? "planned" : "pass", vault: SHARED_VAULT, items };
}

function appItems(op, slug) {
  const titles = new Set(APP_SECRET_ENVIRONMENTS.map(environment => appSecretItemTitle(slug, environment)));
  const listed = parseJson(op(["item", "list", "--vault", SHARED_VAULT, "--format", "json"]), "item list");
  if (!Array.isArray(listed)) throw new OnePasswordCommandError("Cannot verify app items: item list was not an array.");
  return listed.filter(entry => typeof entry?.title === "string" && titles.has(entry.title)
    && Array.isArray(entry?.tags) && entry.tags.includes(FACTORY_SECRETS_POLICY.tag));
}

/** Teardown: archive canonically titled, Factory-tagged items and verify none remain. */
export function removeAppSecrets({ slug, dryRun = false, log = () => {} }, { op = createOpRunner() } = {}) {
  assertSlug(slug);
  const mine = appItems(op, slug);
  for (const entry of mine) {
    if (dryRun) log(`[dry-run/1password] would archive "${entry.title}"`);
    else {
      op(["item", "delete", entry.id, "--vault", SHARED_VAULT, "--archive"]);
      log(`[1password] archived "${entry.title}"`);
    }
  }
  if (!dryRun && appItems(op, slug).length > 0) throw new OnePasswordCommandError("App secret items remain active after teardown.");
  return { status: dryRun ? "planned" : "pass", vault: SHARED_VAULT, archived: mine.map((entry) => entry.title) };
}

// --- Static check ------------------------------------------------------------

const Q = "[\"'`]";
const OP_TOKEN = String.raw`(?:^|[\s"'${"`"}/\\(;|&])op(?:\.exe)?(?:\\?["'${"`"}])?`;
const OP_VALUE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s;|&]+)`;
const OP_OPTIONS = String.raw`(?:--?[a-z][a-z0-9-]*(?:=${OP_VALUE})?(?:\s+${OP_VALUE})?\s+)*(?:\\?${Q})?`;
const PROCESS_CALL = String.raw`\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|run)\s*\(\s*`;
const QUOTED_OP = String.raw`${Q}(?:[^"'${"`"}\n]*[/\\])?op(?:\.exe)?${Q}`;
const OP_INVOCATION = String.raw`(?:\b(?:op|runOp)\s*\(\s*\[\s*|${PROCESS_CALL}(?:${QUOTED_OP}\s*,\s*\[\s*|\[\s*${QUOTED_OP}\s*,\s*))`;
const rule = (id, source, flags = "") => ({ id, pattern: new RegExp(source, flags) });

// Rules read one line with its whitespace collapsed to single spaces.
/** Each rule names a step that would need a person, or bypass the guarded runner. */
export const HUMAN_CREDENTIAL_RULES = Object.freeze([
  rule("vault-creation", String.raw`\bvault${Q}?,? ?${Q}?create\b`, "i"),
  rule("vault-creation-permission", String.raw`--can-create-vaults\b`),
  rule("service-account-creation", String.raw`\bservice-account${Q}?,? ?${Q}?create\b`, "i"),
  rule("interactive-sign-in", String.raw`${OP_TOKEN}\s+${OP_OPTIONS}(?:signin|signout|account add)\b`, "i"),
  rule("interactive-sign-in", String.raw`${OP_INVOCATION}${Q}(?:signin|signout)${Q}`, "i"),
  rule("interactive-sign-in", String.raw`${OP_INVOCATION}${Q}account${Q} ?, ?${Q}add${Q}`, "i"),
  rule("other-vault", String.raw`--vault[= ](?!${Q}?BFD Automation\b)${Q}?(?![$<{[])[A-Za-z0-9]`),
  rule("other-vault", String.raw`${Q}--vault${Q} ?, ?${Q}(?!BFD Automation${Q})[^"'${"`"}$]`),
  rule("other-vault", String.raw`op://(?!BFD(?: |%20)Automation/)(?![$<{[])[^/ "'${"`"}]+/`),
  rule("biometric-or-desktop-prompt", String.raw`\btouch ?id\b|\bbiometric`, "i"),
  rule("biometric-or-desktop-prompt", String.raw`OP_BIOMETRIC_UNLOCK_ENABLED ?[=:] ?${Q}?(?:true|1)\b`, "i"),
  rule("biometric-or-desktop-prompt", "desktop[- ]app (?:integration|unlock|prompt|approval)|authorize the desktop|approve the 1Password prompt", "i"),
  rule("direct-op-call", String.raw`${OP_TOKEN}(?=\s+${OP_OPTIONS}(?:item|vault|read|inject|run|document|whoami|signin|signout|account|service-account)\b)`, "i"),
  rule("direct-op-call", String.raw`${PROCESS_CALL}(?:\[\s*)?${QUOTED_OP}\s*,`, "i"),
]);

/**
 * Lines in `text` that would need a person's credential or bypass the guarded
 * runner. Lines that state AGENT_ONLY_RULE verbatim are allowed.
 */
export function findHumanCredentialSteps(text, file = "") {
  const findings = [];
  // Formatters can wrap the required policy sentence across multiple lines.
  // Remove only that sentence, retaining newlines and scanning all other text.
  const policy = new RegExp(AGENT_ONLY_RULE.replaceAll(".", String.raw`\.`).replaceAll(" ", String.raw`\s+`), "g");
  const scanned = String(text).replace(policy, match => match.replaceAll(/[^\n]/g, " "));
  const logicalLines = scanned.split("\n");
  for (let index = logicalLines.length - 2; index >= 0; index--) {
    if (/\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|run|runOp|op)\s*\(\s*$/i.test(logicalLines[index])) {
      logicalLines[index] += logicalLines[index + 1];
      logicalLines[index + 1] = "";
    }
    if (/\\\r?$/.test(logicalLines[index])) {
      logicalLines[index] = logicalLines[index].replace(/\\\r?$/, "") + logicalLines[index + 1];
      logicalLines[index + 1] = "";
    }
  }
  logicalLines.forEach((raw, index) => {
    const line = raw.trim().replaceAll(/\s+/g, " ");
    for (const { id, pattern } of HUMAN_CREDENTIAL_RULES) {
      if (pattern.test(line)) findings.push({ file, line: index + 1, rule: id, text: line.slice(0, 160) });
    }
  });
  return findings;
}

function asText(bytes) {
  return bytes.includes(0) ? null : bytes.toString("utf8");
}

function git(root, args, input) {
  const executable = resolveTrustedExecutable("git");
  // Git needs no service tokens, project PATH, config overrides or desktop session.
  const env = { PATH: dirname(executable), HOME: userInfo().homedir, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };
  return execFileSync(executable, ["-c", "core.fsmonitor=false", ...args],
    { cwd: root, env, input, maxBuffer: 1024 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"] });
}

// Git selects tracked plus untracked, nonignored files; read their current bytes.
function workingFiles(root, keep) {
  try {
    const top = git(root, ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
    if (realpathSync(top) !== realpathSync(root)) return null;
  } catch {
    return null;
  }
  const files = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .toString("utf8").split("\0").filter(Boolean);
  return [...new Set(files)].filter(file => keep(file)).sort((a, b) => a.localeCompare(b)).flatMap(file => {
    const path = join(root, file);
    try {
      if (!lstatSync(path).isFile()) return [];
      return [{ file, text: asText(readFileSync(path)) }];
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  });
}

// A new app that is not a Git checkout yet is checked file by file instead.
function folderFiles(root, keep, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git" || entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return folderFiles(root, keep, path);
    const file = relative(root, path).split(sep).join("/");
    if (!entry.isFile() || !keep(file)) return [];
    return [{ file, text: asText(readFileSync(path)) }];
  });
}

/**
 * This scanner is a guardrail against accidental direct 1Password calls, not an
 * adversarial sandbox. Service-account permissions and the doctor enforce policy.
 * It reads current tracked and untracked-but-not-ignored working files. `skip(file)`
 * drops whole files (this module and its check); `allow` maps a file to the
 * rule ids it may break, each with a written reason.
 */
export function scanRepository(root, { skip = () => false, allow = new Map() } = {}) {
  const keep = (file) => !skip(file);
  const files = workingFiles(root, keep) ?? folderFiles(root, keep);
  return files.flatMap(({ file, text }) => {
    if (text === null) return [];
    const allowed = allow.get(file)?.rules ?? [];
    return findHumanCredentialSteps(text, file).filter((finding) => !allowed.includes(finding.rule));
  });
}
