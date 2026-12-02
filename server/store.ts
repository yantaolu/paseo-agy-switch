import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { usageSnapshotSchema, type SavedAccount, type UsageSnapshot } from "../shared/contracts";
import type { CredentialSnapshot } from "./credentials";

const storedAccountSchema = z.object({
  id: z.string().min(1),
  alias: z.string().min(1),
  email: z.string().nullable(),
  savedAt: z.string(),
});

const configSchema = z.object({
  version: z.literal(1),
  activeAccountId: z.string().nullable(),
  accounts: z.array(storedAccountSchema),
});

const tokenFileSchema = z.object({
  storage: z.enum(["macos-keychain", "file"]),
  encoding: z.enum(["keychain-w", "base64"]),
  payload: z.string().min(1),
});

export type StoreConfig = z.infer<typeof configSchema>;

export function defaultDataDir(): string {
  return path.join(os.homedir(), ".paseo", "agy-switch");
}

/** 将用户输入的别名转为安全的文件名标识，保留中文时回落短哈希 */
export function buildAccountId(alias: string, existingIds: ReadonlySet<string>): string {
  const asciiSlug = alias
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const base =
    asciiSlug || `acc-${crypto.createHash("sha256").update(alias).digest("hex").slice(0, 8)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

const persistedUsageSchema = z.object({
  activeAccountId: z.string().nullable(),
  cachedAtMs: z.number(),
  snapshot: usageSnapshotSchema,
});

export type PersistedUsageCache = z.infer<typeof persistedUsageSchema>;

export class AccountStore {
  private readonly rootDir: string;
  private readonly tokensDir: string;
  private readonly configPath: string;
  private readonly usageCachePath: string;

  constructor(rootDir = defaultDataDir()) {
    this.rootDir = rootDir;
    this.tokensDir = path.join(rootDir, "tokens");
    this.configPath = path.join(rootDir, "config.json");
    this.usageCachePath = path.join(rootDir, "usage-cache.json");
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.tokensDir, { recursive: true, mode: 0o700 });
  }

  private tokenPath(accountId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(accountId)) {
      throw new Error("非法的账号标识。");
    }
    return path.join(this.tokensDir, `${accountId}.json`);
  }

  private async writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, filePath);
  }

  async readConfig(): Promise<StoreConfig> {
    try {
      const raw = await fs.readFile(this.configPath, "utf8");
      return configSchema.parse(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { version: 1, activeAccountId: null, accounts: [] };
      }
      throw error;
    }
  }

  async writeConfig(config: StoreConfig): Promise<void> {
    await this.ensureDirs();
    await this.writeJsonAtomic(this.configPath, config);
  }

  async saveAccountSnapshot(params: {
    alias: string;
    email: string | null;
    credential: CredentialSnapshot;
    /** 是否同时将保存的账号标记为当前活跃账号（保存当前登录为 true，独立 OAuth 添加新账号为 false） */
    markActive?: boolean;
  }): Promise<{ config: StoreConfig; saved: SavedAccount }> {
    await this.ensureDirs();
    const config = await this.readConfig();
    const trimmedAlias = params.alias.trim();
    const now = new Date().toISOString();

    // 若别名已存在，直接覆盖更新该账号快照
    const existing = config.accounts.find(
      (item) => item.alias.toLowerCase() === trimmedAlias.toLowerCase(),
    );
    const id = existing
      ? existing.id
      : buildAccountId(trimmedAlias, new Set(config.accounts.map((item) => item.id)));

    await this.writeJsonAtomic(this.tokenPath(id), params.credential);

    const saved: SavedAccount = {
      id,
      alias: trimmedAlias,
      email: params.email ?? existing?.email ?? null,
      savedAt: now,
    };

    const nextAccounts = existing
      ? config.accounts.map((item) => (item.id === id ? saved : item))
      : [...config.accounts, saved];

    const nextConfig: StoreConfig = {
      version: 1,
      activeAccountId: params.markActive === false ? config.activeAccountId : id,
      accounts: nextAccounts,
    };
    await this.writeConfig(nextConfig);
    return { config: nextConfig, saved };
  }

  async readAccountCredential(accountId: string): Promise<CredentialSnapshot> {
    const raw = await fs.readFile(this.tokenPath(accountId), "utf8");
    return tokenFileSchema.parse(JSON.parse(raw));
  }

  async setActiveAccount(accountId: string): Promise<StoreConfig> {
    const config = await this.readConfig();
    if (!config.accounts.some((item) => item.id === accountId)) {
      throw new Error("目标账号不存在。");
    }
    const nextConfig: StoreConfig = { ...config, activeAccountId: accountId };
    await this.writeConfig(nextConfig);
    return nextConfig;
  }

  async deleteAccount(accountId: string): Promise<StoreConfig> {
    const config = await this.readConfig();
    await fs.rm(this.tokenPath(accountId), { force: true });
    const nextAccounts = config.accounts.filter((item) => item.id !== accountId);
    const nextActive = config.activeAccountId === accountId ? null : config.activeAccountId;
    const nextConfig: StoreConfig = {
      version: 1,
      activeAccountId: nextActive,
      accounts: nextAccounts,
    };
    await this.writeConfig(nextConfig);
    return nextConfig;
  }

  async readUsageCache(): Promise<PersistedUsageCache | null> {
    try {
      const raw = await fs.readFile(this.usageCachePath, "utf8");
      return persistedUsageSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async writeUsageCache(entry: PersistedUsageCache): Promise<void> {
    await this.ensureDirs();
    await this.writeJsonAtomic(this.usageCachePath, entry);
  }

  async clearUsageCache(): Promise<void> {
    await fs.rm(this.usageCachePath, { force: true }).catch(() => undefined);
  }
}
