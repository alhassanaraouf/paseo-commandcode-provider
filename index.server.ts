import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCommandcodeProvider } from "./server/provider";
import { commandcodeUsage } from "./server/usage";
import { cliSettings } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(cliSettings);
  server.registerProvider(createCommandcodeProvider());
  server.registerUsageSource?.(commandcodeUsage());
  return () => {};
}
