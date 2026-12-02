import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelAddAccountRpc,
  completeAddAccountRpc,
  deleteAccountRpc,
  getStateRpc,
  saveAccountRpc,
  startAddAccountRpc,
  switchAccountRpc,
} from "./shared/contracts";
import { SwitcherService } from "./server/service";
import { createAntigravityUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  const service = new SwitcherService();

  server.handle(getStateRpc, async (input) => service.getState(input));
  server.handle(saveAccountRpc, async ({ alias }) => service.saveCurrentAccount(alias));
  server.handle(switchAccountRpc, async ({ accountId }) => service.switchAccount(accountId));
  server.handle(deleteAccountRpc, async ({ accountId }) => service.deleteAccount(accountId));
  server.handle(startAddAccountRpc, async () => service.startAddAccount());
  server.handle(completeAddAccountRpc, async (input) => service.completeAddAccount(input));
  server.handle(cancelAddAccountRpc, async ({ loginId }) => service.cancelAddAccount(loginId));
  server.registerUsageSource(createAntigravityUsageSource(service));

  return async () => {
    await service.dispose();
  };
}
