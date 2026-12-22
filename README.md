# Task manager

What every conversation, command, terminal and plugin of Vantaloom uses, and the watchdog that warns about conversations that use a lot for long.

| Directory | |
| --- | --- |
| `src/` | The service, in Rust. |
| `ui/` | The page in the settings, the figures in the conversation menu, and the warnings. |

- Rust is compiled and tested on GitHub Actions only, not on a developer's machine.
- Local development expects the main repository checked out at `../../Vantaloom-ui`: the interface SDK comes from there.
- Built and released across 6 platforms (`linux/darwin/windows × amd64/arm64`) by the shared release workflow (`release-plugin.yml` on the `plugin-sdk` branch of `Vantaloom/Vantaloom-plugins`).
