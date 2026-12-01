export declare const FACTORY_SECRETS_POLICY: Readonly<{
  version: string;
  accountUuid: string;
  accountUrl: string;
  vault: "BFD Automation";
  itemPrefix: "factory-app";
  itemName: "runtime-and-deployment-secrets";
  tag: "factory-app";
}>;
export declare const SHARED_VAULT: "BFD Automation";
export declare const SHARED_VAULT_RULE: string;
export declare const AGENT_ONLY_RULE: string;
export type AppSecretEnvironment = "production" | "staging" | "uat" | "shared";
export declare const APP_SECRET_ENVIRONMENTS: readonly AppSecretEnvironment[];

export declare class OnePasswordGuardError extends Error {}
export declare class MissingAgentCredentialsError extends Error {}
export declare class OnePasswordCommandError extends Error {
  status?: number | null;
  stderr?: string;
}

export declare function assertAllowedOpArgs(args: readonly string[]): void;
export declare function bootstrapTokenPath(home?: string): string;
export declare function readBootstrapToken(file: string, uid?: number | null): string | null;
export declare function agentOpEnvironment(options?: {
  env?: Record<string, string | undefined>;
  home?: string;
  uid?: number | null;
}): Record<string, string | undefined>;

export type SpawnLike = (
  command: string,
  args: string[],
  options: Record<string, unknown>,
) => { status: number | null; stdout?: string; stderr?: string; error?: NodeJS.ErrnoException; signal?: string | null };

export type OpOptions = { input?: string; timeoutMs?: number };
export interface OpRunner {
  (args: string[], options?: OpOptions): string;
  raw(args: string[], options?: OpOptions): ReturnType<SpawnLike>;
}
export declare function resolveTrustedOp(options?: { home?: string; uid?: number; platform?: NodeJS.Platform; env?: Record<string, string | undefined>; knownFolders?: () => WindowsKnownFolders }): string;
export declare function inspectExecutableCandidate(
  root: string,
  executable: string,
  options?: { uid?: number; platform?: NodeJS.Platform },
): { path?: string; refusal?: string };
export declare function createOpRunner(options?: {
  run?: SpawnLike;
  platform?: NodeJS.Platform;
  resolveOp?: typeof resolveTrustedOp;
  env?: Record<string, string | undefined>;
  home?: string;
  uid?: number | null;
  timeoutMs?: number;
}): OpRunner;
export declare function requireServiceAccount(op?: OpRunner): {
  ok: true;
  userType: "SERVICE_ACCOUNT";
  url: string | null;
  vault: "BFD Automation";
};

export declare function assertSlug(slug: string): string;
export declare function appSecretItemTitle(slug: string, environment: AppSecretEnvironment): string;
export declare function appSecretTags(slug: string, environment: AppSecretEnvironment): string[];
export declare function environmentForSecret(name: string): AppSecretEnvironment;
export declare function groupSecretsByEnvironment(
  values: Record<string, unknown>,
  classify?: (name: string) => AppSecretEnvironment,
): Record<AppSecretEnvironment, Record<string, string>>;
export type AppSecretField = { id: string; label: string; type: "STRING" | "CONCEALED"; value: string; purpose?: string };
export declare function buildAppSecretItem(options: {
  slug: string;
  environment: AppSecretEnvironment;
  values: Record<string, unknown>;
  publicFields?: Iterable<string>;
  notes?: string;
}): { title: string; category: "API_CREDENTIAL"; tags: string[]; fields: AppSecretField[] };
export type UpsertResult = { title: string; id: string | null; action: "created" | "updated" | "updated-concurrently" };
export declare function upsertAppSecretItem(op: OpRunner, item: ReturnType<typeof buildAppSecretItem>): UpsertResult;
export declare function escrowAppSecrets(
  options: {
    slug: string;
    values: Record<string, unknown>;
    publicFields?: Iterable<string>;
    classify?: (name: string) => AppSecretEnvironment;
    dryRun?: boolean;
    log?: (line: string) => void;
  },
  deps?: { op?: OpRunner },
): {
  status: "pass" | "planned";
  vault: "BFD Automation";
  items: Array<{ title: string; environment: AppSecretEnvironment; action: string; fields: string[]; id?: string | null }>;
};
export declare function removeAppSecrets(
  options: { slug: string; dryRun?: boolean; log?: (line: string) => void },
  deps?: { op?: OpRunner },
): { status: "pass" | "planned"; vault: "BFD Automation"; archived: string[] };

export type HumanCredentialFinding = { file: string; line: number; rule: string; text: string };
export declare const HUMAN_CREDENTIAL_RULES: ReadonlyArray<{ id: string; pattern: RegExp; code?: boolean; prose?: boolean }>;
export declare function findHumanCredentialSteps(text: string, file?: string): HumanCredentialFinding[];
export declare function scanRepository(
  root: string,
  options?: {
    skip?: (file: string) => boolean;
    allow?: Map<string, { rules: string[]; reason: string }>;
  },
): HumanCredentialFinding[];

export declare function requireSharedVaultWriteAccess(op?: OpRunner): ReturnType<typeof requireServiceAccount> & { writeAccess: true };

export function resolveTrustedGit(options?: { home?: string; uid?: number; platform?: string; env?: Record<string, string | undefined>; knownFolders?: () => WindowsKnownFolders }): string;

export interface WindowsKnownFolders { programFiles: string; programFilesX86: string; system: string }
export declare function windowsSystemDirectory(getReport?: () => { sharedObjects?: string[] }): string;
export declare function windowsKnownFolders(options?: { getReport?: () => { sharedObjects?: string[] }; run?: typeof import('node:child_process').spawnSync }): WindowsKnownFolders;

export declare function macosAclProblem(file: string, run?: typeof import("node:child_process").spawnSync): string | null;
