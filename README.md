# JoySwap

A simple exchange for **Ammora launch tokens on GIWA Sepolia testnet**, built with
[`@ammora-protocol/sdk`](https://www.npmjs.com/package/@ammora-protocol/sdk) 0.4.3 and viem.

**Live site:** https://fadilaharif86-lgtm.github.io/joyswap/

## What it does

- **Markets** – finds new Ammora V4 launch curves straight from the factory logs with
  `discoverAmmoraPools` (no backend, no API key) and shows each curve's graduation progress
  with `AmmoraV4LaunchCurveClient.getMigrationProgressAtBlock`.
- **Swap** – buys a token with ETH or sells it back to ETH through Ammora's aggregation router:
  `AmmoraRouteClient.quoteExactIn` → `prepareExactIn` → `execute` (exact approvals, simulation
  before signing, minimum-output protection, receipt check).
- **Wallet** – MetaMask or any injected wallet; adds/switches to GIWA Sepolia (chain ID 91342).
- **History** – your own swaps, kept only in your browser.

Everything is signed in the user's own wallet. Testnet only: these tokens have no real value.

## Run it yourself

```sh
npm ci
npm run dev      # local preview
npm run build    # writes the static site to /docs (served by GitHub Pages)
```

## Links

- Ammora docs: https://docs.ammora.org
- GIWA faucet: https://faucet.giwa.io
- GIWA explorer: https://sepolia-explorer.giwa.io

MIT licensed.
