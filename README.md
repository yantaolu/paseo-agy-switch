# Paseo Antigravity Switch (`paseo-agy-switch`)

A lightweight, manual Antigravity (`agy`) account switcher and sidebar quota bar plugin for [Paseo](https://paseo.sh).

## Features

- **Native-style status bar**: Displays the active account's Gemini 5-hour (`5h`) and weekly (`wk`) remaining quota in a single sidebar footer row aligned with Paseo's built-in usage bar.
- **One-click popover**: Click the quota bar directly to view reset countdowns, manually refresh quota, save the current login, add another Google account, or switch between saved accounts.
- **Compliant by design**:
  - Uses only official local `agy usage --json` for quota queries and `agy acp --disable-telemetry --login` for adding accounts.
  - Zero third-party API calls, zero background polling, zero idle-account probing, zero auto-routing or 429 fallback.
  - Shares your existing `~/.gemini/antigravity-cli` session directory without isolating `$HOME`.
- **Safe credential handling**:
  - Stores snapshots under `~/.paseo/agy-switch/` (`0700` directory, `0600` files).
  - On macOS, reads and writes the `service="gemini"`, `account="antigravity"` login keychain entry via `/usr/bin/security -i` (stdin) with lossless `go-keyring-base64` encoding.
  - On Linux/SSH, reads and writes `~/.gemini/antigravity-cli/antigravity-oauth-token` atomically (`0600`).
  - Blocks switching if an active `agy` session process is detected.

## Requirements

- Paseo `>= 0.18.2`
- Official `agy` CLI installed and available on the daemon host
- macOS or Linux

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:yantaolu/paseo-agy-switch
```

Or install from a local checkout:

```bash
paseo plugin install /absolute/path/to/paseo-agy-switch
```

## Usage

1. Click the Antigravity quota bar in Paseo's sidebar footer to open the popover.
2. Save your current `agy` login with an alias (only shown when the current login is not yet saved), or click **+ 添加账户** to sign in to another Google account in an isolated temporary flow without affecting your active session.
3. Before switching accounts, end any running `agy` sessions, click the target account, confirm, and start a new session.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin reload paseo-agy-switch
```

## License

Apache-2.0
