import path from "node:path";
import type { SavedAccount, SwitcherState, UsageSnapshot } from "../shared/contracts";
import { detectRecentAgyEmail, hasGeminiQuota, queryLocalAgyUsage, resolveAgyBinary } from "./agy";
import {
  currentStorageKind,
  extractEmailFromCredential,
  findRunningAgyPids,
  readActiveCredential,
  writeActiveCredential,
} from "./credentials";
import { SignInManager } from "./signin";
import { AccountStore, defaultDataDir } from "./store";

/** 按需额度缓存时长：5 分钟（与 Paseo 原生缓存一致，无后台定时轮询） */
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;

export class SwitcherService {
  private readonly store: AccountStore;
  private readonly signIn: SignInManager;
  private usageCache: { snapshot: UsageSnapshot; cachedAtMs: number; activeAccountId: string | null } | null = null;
  private cacheLoadedFromDisk = false;
  private inFlightUsage: Promise<UsageSnapshot> | null = null;

  constructor(store = new AccountStore(), tempLoginDir = path.join(defaultDataDir(), ".login-tmp")) {
    this.store = store;
    this.signIn = new SignInManager(tempLoginDir);
  }

  /** 启动后首次按需加载磁盘上保存的最近一次有效额度缓存，避免重启客户端先闪 "-" */
  private async hydrateUsageCache(activeAccountId: string | null): Promise<void> {
    if (this.cacheLoadedFromDisk) return;
    this.cacheLoadedFromDisk = true;
    const persisted = await this.store.readUsageCache();
    if (
      persisted &&
      persisted.activeAccountId === activeAccountId &&
      hasGeminiQuota(persisted.snapshot)
    ) {
      this.usageCache = persisted;
    }
  }

  /** 按需获取当前活跃账号额度（带 5 分钟缓存与并发去重，绝不探测闲置账号） */
  async getUsage(forceRefresh = false): Promise<UsageSnapshot> {
    const config = await this.store.readConfig();
    await this.hydrateUsageCache(config.activeAccountId);

    const now = Date.now();
    if (
      !forceRefresh &&
      this.usageCache &&
      this.usageCache.activeAccountId === config.activeAccountId &&
      now - this.usageCache.cachedAtMs < USAGE_CACHE_TTL_MS
    ) {
      return this.usageCache.snapshot;
    }
    if (this.inFlightUsage) {
      return this.inFlightUsage;
    }

    this.inFlightUsage = (async () => {
      const agyBinary = await resolveAgyBinary();
      const snapshot = await queryLocalAgyUsage(agyBinary);

      // 若 agy 偶发返回缺少 Gemini 组的残缺结果，不覆盖已有完整缓存，也不写入 5 分钟缓存
      if (snapshot.status === "signed-in" && !hasGeminiQuota(snapshot)) {
        if (this.usageCache && this.usageCache.activeAccountId === config.activeAccountId) {
          return this.usageCache.snapshot;
        }
        return {
          status: "error",
          groups: [],
          checkedAt: snapshot.checkedAt,
          error: "本次 agy 未返回 Gemini 配额分组，请点击刷新重试。",
        };
      }

      const cachedAtMs = Date.now();
      this.usageCache = {
        snapshot,
        cachedAtMs,
        activeAccountId: config.activeAccountId,
      };
      if (hasGeminiQuota(snapshot)) {
        await this.store.writeUsageCache(this.usageCache).catch(() => undefined);
      }
      return snapshot;
    })();

    try {
      return await this.inFlightUsage;
    } finally {
      this.inFlightUsage = null;
    }
  }

  async getState(options?: { refreshUsage?: boolean }): Promise<SwitcherState> {
    const [config, detectedEmail, usage] = await Promise.all([
      this.store.readConfig(),
      detectRecentAgyEmail(),
      this.getUsage(options?.refreshUsage === true),
    ]);

    const configuredActive = config.activeAccountId
      ? config.accounts.find((item) => item.id === config.activeAccountId) ?? null
      : null;

    // 若从本地日志探测到当前登录邮箱，且与已保存列表不一致，优先按真实邮箱对齐活跃状态
    const activeAccount = (() => {
      if (detectedEmail) {
        const matchedByEmail = config.accounts.find(
          (item) => item.email?.toLowerCase() === detectedEmail.toLowerCase(),
        );
        if (matchedByEmail) return matchedByEmail;
        if (configuredActive?.email && configuredActive.email.toLowerCase() !== detectedEmail.toLowerCase()) {
          return null;
        }
      }
      return configuredActive;
    })();

    return {
      activeAccountId: activeAccount?.id ?? null,
      currentEmail: detectedEmail ?? activeAccount?.email ?? null,
      accounts: config.accounts,
      usage,
      storageKind: currentStorageKind(),
    };
  }

  async saveCurrentAccount(alias: string): Promise<SwitcherState> {
    const [credential, detectedEmail] = await Promise.all([
      readActiveCredential(),
      detectRecentAgyEmail(),
    ]);
    const email = extractEmailFromCredential(credential) ?? detectedEmail;
    await this.store.saveAccountSnapshot({
      alias,
      email,
      credential,
      markActive: true,
    });
    return this.getState({ refreshUsage: false });
  }

  /** 启动基于官方 `agy acp --login` 的独立新账号添加流程（不影响当前系统活跃账号） */
  async startAddAccount(): Promise<{ loginId: string; url: string; expiresAt: string }> {
    const agyBinary = await resolveAgyBinary();
    return this.signIn.start(agyBinary);
  }

  /** 提交授权码并保存新账号快照（仅保存不自动切换） */
  async completeAddAccount(params: {
    loginId: string;
    code: string;
    alias?: string;
  }): Promise<{ added: SavedAccount; state: SwitcherState }> {
    const { credential, email } = await this.signIn.complete(params.loginId, params.code);
    const fallbackAlias = email ? email.split("@")[0]! : `account-${Date.now().toString(36)}`;
    const resolvedAlias = params.alias?.trim() || fallbackAlias;

    const { saved } = await this.store.saveAccountSnapshot({
      alias: resolvedAlias,
      email,
      credential,
      markActive: false,
    });
    const state = await this.getState({ refreshUsage: false });
    return { added: saved, state };
  }

  async cancelAddAccount(loginId: string): Promise<{ ok: true }> {
    await this.signIn.cancel(loginId);
    return { ok: true };
  }

  async dispose(): Promise<void> {
    await this.signIn.dispose();
  }

  async switchAccount(accountId: string): Promise<SwitcherState> {
    const runningPids = await findRunningAgyPids();
    if (runningPids.length > 0) {
      throw new Error(
        `检测到正在运行的 agy 进程（PID: ${runningPids.join(", ")}），请先结束当前对话再切换账号。`,
      );
    }

    const [credential, agyBinary] = await Promise.all([
      this.store.readAccountCredential(accountId),
      resolveAgyBinary(),
    ]);

    await writeActiveCredential(credential, agyBinary);
    await this.store.setActiveAccount(accountId);

    // 切号后立即清空内存与磁盘旧缓存，并主动读取一次新账号余额验证登录态
    this.usageCache = null;
    await this.store.clearUsageCache();
    return this.getState({ refreshUsage: true });
  }

  async deleteAccount(accountId: string): Promise<SwitcherState> {
    await this.store.deleteAccount(accountId);
    return this.getState({ refreshUsage: false });
  }

  /** 供 Paseo 原生 UsageSource 读取当前活跃账号展示标签 */
  async getActiveAccountDisplay(): Promise<{ key: string; label?: string }> {
    const config = await this.store.readConfig();
    const active = config.activeAccountId
      ? config.accounts.find((item) => item.id === config.activeAccountId) ?? null
      : null;
    const email = active?.email ?? (await detectRecentAgyEmail());
    const label = active?.alias && email ? `${active.alias} (${email})` : (active?.alias ?? email ?? undefined);
    return {
      key: active ? `saved-${active.id}` : "system-default",
      ...(label ? { label } : {}),
    };
  }
}
