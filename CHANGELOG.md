# Changelog

## 0.3.0

- **Account usage:** on Paseo 0.19.3 and newer, the agent's usage meter and the host Usage screen show Command Code's 5-hour and weekly limits, reset times, and monthly, purchased and free credit balances. Local-only launches and custom wrapper scripts don't report usage. ([#23](https://github.com/alhassanaraouf/paseo-commandcode-provider/pull/23))
- Management slash commands (`/status` and the others) now run with the environment Paseo passes to the Command Code launch.
- Changing the CLI binary setting applies to the next session without reloading the plugin.
- The "binary not found" error names Paseo as the source when Paseo picked the binary.
