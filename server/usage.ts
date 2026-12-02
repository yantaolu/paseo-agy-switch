import type { UsageSourceRegistration, UsageWindow } from "@getpaseo/plugin/server";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageScope,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { QuotaGroup } from "../shared/contracts";
import type { SwitcherService } from "./service";

const usageInputSchema = z.object({ scope: z.literal("active") }).strict();

const WINDOW_DURATION_SECONDS: Readonly<Record<string, number>> = {
  "5h": 5 * 3600,
  daily: 86_400,
  weekly: 7 * 86_400,
  monthly: 30 * 86_400,
};

function shortWindowLabel(windowName: string): string {
  const normalized = windowName.trim().toLowerCase();
  if (normalized === "weekly") return "wk";
  if (normalized === "daily") return "1d";
  if (normalized === "monthly") return "mo";
  return windowName.trim();
}

function displayWindowLabel(windowName: string): string {
  const normalized = windowName.trim().toLowerCase();
  if (normalized === "weekly") return "Weekly";
  if (normalized === "5h") return "5h";
  if (normalized === "daily") return "Daily";
  if (normalized === "monthly") return "Monthly";
  return windowName.trim();
}

function shortGroupLabel(groupName: string): string {
  return groupName.trim().replace(/\s+models$/i, "").trim() || groupName.trim();
}

/**
 * 将 `agy usage --json` 的配额分组转为 Paseo 标准 UsageWindow 列表。
 * 默认 `summary: false`，避免与左下角插件状态条重复占两行；在「使用情况」弹窗内可完整查看并按需钉选。
 */
export function buildUsageWindows(groups: readonly QuotaGroup[]): UsageWindow[] {
  const includeGroup = groups.length > 1;
  return groups.flatMap((group) => {
    const groupLabel = shortGroupLabel(group.name);
    return group.buckets.flatMap((bucket) => {
      if (!bucket.disabled && bucket.remainingFraction === null) return [];
      const usedPct =
        bucket.disabled || bucket.remainingFraction === null
          ? null
          : Math.max(0, Math.min(100, (1 - bucket.remainingFraction) * 100));
      const normalizedWindow = bucket.window.trim().toLowerCase();
      const shortPeriod = shortWindowLabel(bucket.window);
      return [
        windowFromUsedPct({
          id: bucket.id,
          label: `${groupLabel} · ${displayWindowLabel(bucket.window)}${bucket.disabled ? " · Disabled" : ""}`,
          shortLabel: includeGroup ? `${groupLabel} ${shortPeriod}` : shortPeriod,
          summary: false,
          utilizationPct: usedPct,
          durationSeconds: WINDOW_DURATION_SECONDS[normalizedWindow],
          resetsAt: bucket.disabled ? null : bucket.resetTime,
          tone: usedPct === null ? "default" : toneFromUsedPct(usedPct),
        }),
      ];
    });
  });
}

export function createAntigravityUsageSource(service: SwitcherService): UsageSourceRegistration {
  return {
    id: "paseo-agy-switch",
    label: "Antigravity",
    icon: "assets/antigravity-mark.svg",
    input: usageInputSchema,
    async discover(scope: UsageScope) {
      // 仅报告当前激活的单个系统账号，绝不枚举或探测闲置账号
      if (scope.kind !== "global") return [];
      const active = await service.getActiveAccountDisplay();
      return [
        {
          key: hashAccountKey(`paseo-agy-switch:${active.key}`),
          ...(active.label ? { label: active.label } : {}),
          harness: "Antigravity",
          input: { scope: "active" },
        },
      ];
    },
    async fetch(value: unknown) {
      usageInputSchema.parse(value);
      // 复用服务端 5 分钟按需缓存，不重复执行 agy usage --json
      const snapshot = await service.getUsage(false);
      if (snapshot.status === "signed-in") {
        const windows = buildUsageWindows(snapshot.groups);
        if (windows.length === 0) {
          return unavailable({ kind: "no_quota", detail: "agy 未返回可用配额信息" });
        }
        return {
          status: "available",
          observedAt: snapshot.checkedAt,
          windows,
        };
      }
      if (snapshot.status === "signed-out") {
        return unavailable({
          kind: "no_quota",
          detail: snapshot.error ?? "当前未登录 agy，请先在终端登录。",
        });
      }
      return {
        status: "error",
        error: snapshot.error ?? "读取 Antigravity 额度失败",
      };
    },
  };
}
