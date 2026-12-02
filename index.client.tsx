import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AntigravityStatusBar } from "./client/SwitcherBar";

export default function contribute(client: PluginClientContext) {
  client.addSidebarFooterItem({
    id: "agy-status-switcher",
    title: "Antigravity 余额与切号",
    Component: AntigravityStatusBar,
  });
  return () => {};
}
