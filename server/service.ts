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
  private inFlightUsage: { epoch: number; promise: Promise<UsageSnapshot> } | null = null;
  /** 每次切换/保存活跃账号递增，防止旧的飞行中查询结果回写污染新账号缓存 */
  private accountEpoch = 0;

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

    const requestEpoch = this.accountEpoch;
    if (!forceRefresh && this.inFlightUsage && this.inFlightUsage.epoch === requestEpoch) {
      return this.inFlightUsage.promise;
    }

    const promise: Promise<UsageSnapshot> = (async (): Promise<UsageSnapshot> => {
      const agyBinary = await resolveAgyBinary();
      const snapshot = await queryLocalAgyUsage(agyBinary);

      // 若查询期间用户已切换账号，丢弃过期结果，绝不写入缓存
      if (this.accountEpoch !== requestEpoch) {
        return snapshot;
      }

      // 若 agy 偶发返回缺少 Gemini 组的残缺结果，不覆盖已有完整缓存，也不写入 5 分钟缓存
      if (snapshot.status === "signed-in" && !hasGeminiQuota(snapshot)) {
        if (this.usageCache && this.usageCache.activeAccountId === config.activeAccountId) {
          return this.usageCache.snapshot;
        }
        return {
          status: "error",
          groups: [],
          checkedAt: snapshot.checkedAt,
          error: "本次未获取到 Gemini 额度分组，请点击右上角刷新重试。",
        };
      }

      // 仅对正常登录结果写入 5 分钟缓存；未登录/报错不长缓存，便于用户登录或修好环境后立即恢复
      if (hasGeminiQuota(snapshot)) {
        const cachedAtMs = Date.now();
        this.usageCache = {
          snapshot,
          cachedAtMs,
          activeAccountId: config.activeAccountId,
        };
        await this.store.writeUsageCache(this.usageCache).catch(() => undefined);
      } else if (snapshot.status === "signed-out") {
        this.usageCache = null;
        await this.store.clearUsageCache();
      }
      return snapshot;
    })();

    this.inFlightUsage = { epoch: requestEpoch, promise };
    try {
      return await promise;
    } finally {
      if (this.inFlightUsage?.promise === promise) {
        this.inFlightUsage = null;
      }
    }
  }

  async getState(options?: { refreshUsage?: boolean }): Promise<SwitcherState> {
    // 必须先完成额度查询，确保 agy 最新日志已落盘后再读邮箱，杜绝旧日志反向覆盖活跃账号
    const usage = await this.getUsage(options?.refreshUsage === true);
    const config = await this.store.readConfig();

    const configuredActive = config.activeAccountId
      ? config.accounts.find((item) => item.id === config.activeAccountId) ?? null
      : null;

    // 仅在明确已登录且尚未绑定已保存账号时，才借助最新日志识别当前邮箱
    const detectedEmail = usage.status === "signed-in" ? await detectRecentAgyEmail() : null;

    let activeAccount = configuredActive;
    if (!activeAccount && detectedEmail) {
      activeAccount =
        config.accounts.find(
          (item) => item.email?.toLowerCase() === detectedEmail.toLowerCase(),
        ) ?? null;
    }

    const currentEmail =
      usage.status === "signed-out"
        ? null
        : (activeAccount?.email ?? detectedEmail ?? null);

    return {
      activeAccountId: activeAccount?.id ?? null,
      currentEmail,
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
    const { config, saved } = await this.store.saveAccountSnapshot({
      alias,
      email,
      credential,
      markActive: true,
    });
    // 若已有当前账号的有效内存缓存，迁移到新保存的 accountId，避免重复查一次 agy
    if (this.usageCache && hasGeminiQuota(this.usageCache.snapshot)) {
      this.usageCache = { ...this.usageCache, activeAccountId: saved.id };
      await this.store.writeUsageCache(this.usageCache).catch(() => undefined);
    }
    return {
      activeAccountId: saved.id,
      currentEmail: saved.email,
      accounts: config.accounts,
      usage: this.usageCache?.snapshot ?? (await this.getUsage(false)),
      storageKind: currentStorageKind(),
    };
  }

  /** 启动基于官方 `agy acp --login` 的独立新账号添加流程（不影响当前系统活跃账号） */
  async startAddAccount(): Promise<{ loginId: string; url: string; expiresAt: string }> {
    const agyBinary = await resolveAgyBinary();
    return this.signIn.start(agyBinary);
  }

  /** 提交授权码并保存新账号快照（仅保存不自动切换，直接复用已有余额状态秒返） */
  async completeAddAccount(params: {
    loginId: string;
    code: string;
    alias?: string;
  }): Promise<{ added: SavedAccount; state: SwitcherState }> {
    const { credential, email } = await this.signIn.complete(params.loginId, params.code);
    const fallbackAlias = email ? email.split("@")[0]! : `account-${Date.now().toString(36)}`;
    const resolvedAlias = params.alias?.trim() || fallbackAlias;

    const { config, saved } = await this.store.saveAccountSnapshot({
      alias: resolvedAlias,
      email,
      credential,
      markActive: false,
    });

    const activeAccount = config.activeAccountId
      ? config.accounts.find((item) => item.id === config.activeAccountId) ?? null
      : null;

    return {
      added: saved,
      state: {
        activeAccountId: activeAccount?.id ?? null,
        currentEmail: activeAccount?.email ?? null,
        accounts: config.accounts,
        usage: this.usageCache?.snapshot ?? null,
        storageKind: currentStorageKind(),
      },
    };
  }

  async cancelAddAccount(loginId: string): Promise<{ ok: true }> {
    await this.signIn.cancel(loginId);
    return { ok: true };
  }

  async dispose(): Promise<void> {
    await this.signIn.dispose();
  }

  /**
   * 仅负责凭据写入与活跃状态切换（~50ms 秒级返回），额度刷新交由前端异步触发，
   * 避免前端账户列表选中态被 5–12s 的 agy usage 阻塞。
   */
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
    const nextConfig = await this.store.setActiveAccount(accountId);
    const active = nextConfig.accounts.find((item) => item.id === accountId) ?? null;

    // 递增 epoch 并清空旧缓存，阻止切号前的飞行中查询覆盖新账号状态
    this.accountEpoch += 1;
    this.inFlightUsage = null;
    this.usageCache = null;
    await this.store.clearUsageCache();

    return {
      activeAccountId: active?.id ?? accountId,
      currentEmail: active?.email ?? null,
      accounts: nextConfig.accounts,
      usage: null,
      storageKind: currentStorageKind(),
    };
  }

  async deleteAccount(accountId: string): Promise<SwitcherState> {
    const nextConfig = await this.store.deleteAccount(accountId);
    const activeAccount = nextConfig.activeAccountId
      ? nextConfig.accounts.find((item) => item.id === nextConfig.activeAccountId) ?? null
      : null;
    return {
      activeAccountId: activeAccount?.id ?? null,
      currentEmail: activeAccount?.email ?? null,
      accounts: nextConfig.accounts,
      usage: this.usageCache?.snapshot ?? null,
      storageKind: currentStorageKind(),
    };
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
