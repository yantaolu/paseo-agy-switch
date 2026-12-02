import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const quotaBucketSchema = z.object({
  id: z.string(),
  name: z.string(),
  window: z.string(),
  remainingFraction: z.number().min(0).max(1).nullable(),
  resetTime: z.string().nullable(),
  disabled: z.boolean(),
});

export type QuotaBucket = z.infer<typeof quotaBucketSchema>;

export const quotaGroupSchema = z.object({
  name: z.string(),
  buckets: z.array(quotaBucketSchema),
});

export type QuotaGroup = z.infer<typeof quotaGroupSchema>;

export const usageSnapshotSchema = z.object({
  status: z.enum(["signed-in", "signed-out", "error"]),
  groups: z.array(quotaGroupSchema),
  checkedAt: z.string(),
  error: z.string().nullable(),
});

export type UsageSnapshot = z.infer<typeof usageSnapshotSchema>;

export const savedAccountSchema = z.object({
  id: z.string(),
  alias: z.string(),
  email: z.string().nullable(),
  savedAt: z.string(),
});

export type SavedAccount = z.infer<typeof savedAccountSchema>;

export const switcherStateSchema = z.object({
  activeAccountId: z.string().nullable(),
  currentEmail: z.string().nullable(),
  accounts: z.array(savedAccountSchema),
  usage: usageSnapshotSchema.nullable(),
  storageKind: z.enum(["macos-keychain", "file"]),
});

export type SwitcherState = z.infer<typeof switcherStateSchema>;

export const getStateRpc = defineRpc({
  name: "agy_switch.get_state",
  input: z.object({ refreshUsage: z.boolean().optional() }),
  output: switcherStateSchema,
});

export const saveAccountRpc = defineRpc({
  name: "agy_switch.save_account",
  input: z.object({ alias: z.string().trim().min(1).max(40) }),
  output: switcherStateSchema,
});

export const switchAccountRpc = defineRpc({
  name: "agy_switch.switch_account",
  input: z.object({ accountId: z.string().min(1) }),
  output: switcherStateSchema,
});

export const deleteAccountRpc = defineRpc({
  name: "agy_switch.delete_account",
  input: z.object({ accountId: z.string().min(1) }),
  output: switcherStateSchema,
});

export const startAddAccountRpc = defineRpc({
  name: "agy_switch.start_add_account",
  input: z.object({}),
  output: z.object({
    loginId: z.string(),
    url: z.string(),
    expiresAt: z.string(),
  }),
});

export const completeAddAccountRpc = defineRpc({
  name: "agy_switch.complete_add_account",
  input: z.object({
    loginId: z.string().min(1),
    code: z.string().min(1),
    alias: z.string().trim().max(40).optional(),
  }),
  output: z.object({
    added: savedAccountSchema,
    state: switcherStateSchema,
  }),
});

export const cancelAddAccountRpc = defineRpc({
  name: "agy_switch.cancel_add_account",
  input: z.object({ loginId: z.string().min(1) }),
  output: z.object({ ok: z.literal(true) }),
});
