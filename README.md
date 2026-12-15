# GMV Chargeback & Dispute Ops MCP Server (Offline)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-gmvdotdev-chargeback-dispute-mcp-10f6c9f1/badge.svg)](https://www.tensorblock.co/mcp/servers/github-gmvdotdev-chargeback-dispute-mcp-10f6c9f1)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/gmvdotdev/chargeback-dispute-mcp/blob/main/LICENSE)
[![Network: Zero / Offline](https://img.shields.io/badge/Network-100%25_Offline-10B981.svg)](#offline--security-guarantees)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP: stdio](https://img.shields.io/badge/MCP-Stdio_Local_Server-111827.svg)](#quick-start)

A **100% local, offline, zero-network** MIT-licensed [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server (`@gmvdotdev/chargeback-dispute-mcp`, binary `gmv-chargeback-dispute-mcp`) implementing **6 deterministic e-commerce chargeback & dispute ops tools** — built with the official `@modelcontextprotocol/sdk` and `zod` over `StdioServerTransport`.

- **Exact BigInt integer-cent & basis-point math:** Zero IEEE-754 floating-point drift across Visa VAMP ratios (`0.9%` / `1.5%` / `2.2%`), Mastercard ECP (`1.5%` & `>=100`), Stripe/Shopify alert bands (`0.75%` / `1.0%`), dispute headroom, monthly direct loss, and fight-vs-accept-vs-RDR expected value.
- **Zero-fabrication representment packets:** Generates issuer-ready executive summaries, chronological timelines, rebuttal bullets, exhibit indexes, and page-budget checks strictly from supplied factual fields — flagging missing proofs instead of inventing facts.
- **100% offline & zero API keys:** Zero `fetch()`, zero `http`/`https`/`net`/`tls`/`dgram`/`child_process` imports anywhere in `src/` or `bin/` — verified with `docker run --rm -i --network=none`.
- **Dual output contract:** Every tool declares complete MCP annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`) and returns both human-readable `content` text and machine-readable `structuredContent` JSON (plus structured `{ isError: true }` on domain/input errors).

[Verified Listing & Tool Traces (`gmv.dev/tools/gmv-chargeback-dispute-mcp`)](https://gmv.dev/tools/gmv-chargeback-dispute-mcp) · [All GMV MCPs (`gmv.dev/mcps`)](https://gmv.dev/mcps) · [Hosted Catalog MCP (`gmv.dev/mcp`)](https://gmv.dev/mcp) · [Open Agent Skills (`gmvdotdev/skills`)](https://github.com/gmvdotdev/skills)

---

## Tools (6 Local, Offline, Read-Only)

| Tool | Purpose | Key Inputs | Key Outputs |
| --- | --- | --- | --- |
| **`score_dispute_evidence_pack`** | Scores merchant representment evidence completeness (`0–100`, grade `A–F`), win-likelihood tier, Visa Compelling Evidence 3.0 readiness, and itemized missing high-impact proofs weighted by dispute category, network, order type, and high-value signature thresholds. | `network`, `disputeCategory`, `reasonCode`, `orderType`, `orderAmountUsd`, `evidence` | `score`, `grade`, `winLikelihoodTier`, `estimatedWinRatePctRange`, `visaCe3Readiness`, `providedProofs[]`, `missingHighImpactProofs[]` |
| **`lookup_reason_code_playbook`** | Deterministic playbook lookup across **Visa** (`10.4`, `10.5`, `13.1`, `13.2`, `13.3`, `13.6`, `13.7`), **Mastercard** (`4837`, `4853`, `4855`, `4863`, `4841`), **Amex** (`F29`, `C08`, `C31`, `C28`), and **Stripe/Shopify** canonical categories (`fraudulent`, `product_not_received`, `product_unacceptable`, `subscription_canceled`, `duplicate`, `credit_not_processed`). | `codeOrCategory`, `network` | `mandatoryEvidenceChecklist[]`, `responseWindows`, `visaCe3`, `autoLossPitfalls[]`, `mappedNetworkCodes` |
| **`calculate_vamp_chargeback_risk`** | Exact `BigInt` integer-basis-point & integer-cent risk calculator for **Visa VAMP** (combined TC40 fraud + TC15 disputes vs `0.9%` / `1.5%` / `2.2%` & minimum monthly count), **Mastercard ECP** (`1.5%` & `>=100` disputes), and **Stripe/Shopify Payments** alert bands (`0.75%` / `1.0%`), plus exact dispute headroom and monthly direct loss. | `monthlySettledTransactions`, `monthlyTc40FraudCount`, `monthlyTc15DisputeCount`, `averageOrderValueUsd` / `disputedGmvUsd`, `disputeFeeUsd`, `cogsPct` | `overallRiskTier`, `visaVamp`, `mastercardEcp`, `processorAlertBands`, `monthlyDirectLoss` (`totalMonthlyDirectLossCents`, `annualizedDirectLossCents`) |
| **`triage_friendly_fraud_signals`** | Weighted deterministic classifier (`likely_friendly_fraud` \| `likely_true_fraud` \| `merchant_error_fulfillment`) using identity, billing/shipping/IP/device/account age, prior undisputed orders (`120–365` days for Visa CE 3.0), GPS/signature delivery, digital usage, and support contact telemetry. | `network`, `disputeCategory`, `reasonCode`, `orderDate`, `disputeDate`, `telemetry` | `classification`, `friendlyFraudScore` (`0–100`), `visaCe3Eligible`, `visaCe3Criteria`, `recommendedAction` (`ce3_deflect` \| `fight_representment` \| `accept_and_refund`), `keyEvidenceFactors[]` |
| **`generate_representment_narrative`** | Deterministic issuer-ready representment rebuttal packet generator built strictly from supplied factual fields — never fabricates facts. Outputs executive summary, chronological timeline, reason-code-aligned rebuttal bullets, exhibit index, page/word budget check, and missing-fact warnings. | `orderId`, `merchantName`, `orderDate`, `orderAmountUsd`, `network`, `reasonCode`, `customerFacts`, `fulfillmentFacts`, `policyFacts`, `communicationFacts`, `exhibits[]` | `executiveSummary`, `chronologicalTimeline[]`, `rebuttalBullets[]`, `exhibitIndex[]`, `budgetCheck`, `missingFactWarnings[]`, `fabricationGuard`, `formattedPacketMarkdown` |
| **`calculate_dispute_fight_roi`** | Exact `BigInt` integer-cent expected-value & breakeven win-rate calculator comparing `fight` vs `accept` vs `pre_dispute_alert` (Ethoca/Verifi RDR) with refundable/non-refundable fee modeling, COGS, shipping, ops labor, optional RDR alert fee, and estimated win rate. | `orderAmountUsd`, `disputeFeeUsd`, `disputeFeeNonRefundable`, `cogsUsd`, `shippingCostUsd`, `opsLaborCostUsd`, `rdrAlertFeeUsd`, `estimatedWinRatePct` | `strategies` (`fight`, `accept`, `preDisputeAlert`), `breakeven` (`winRateBps`, `winRatePct`), `comparison` (`recommendedStrategy`, `savingsVsWorstCents`, `rationale`) |

---

## Quick Start

### Run locally from source (Node.js >= 20)

```bash
git clone https://github.com/gmvdotdev/chargeback-dispute-mcp.git
cd chargeback-dispute-mcp
npm ci --omit=dev --ignore-scripts

# Verify CLI & version
node bin/chargeback-dispute-mcp.mjs --version
node bin/chargeback-dispute-mcp.mjs --help
```

### Run offline in Docker (`--network=none`)

```bash
docker build -t gmv-chargeback-dispute-mcp .

printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0.0"}}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' \
  | docker run --rm -i --network=none gmv-chargeback-dispute-mcp
```

---

## Client Configuration (7 Clients)

Replace `/path/to/chargeback-dispute-mcp` with your local checkout path.

### 1. Claude Code

```bash
claude mcp add --transport stdio --scope user chargeback-dispute -- node /path/to/chargeback-dispute-mcp/bin/chargeback-dispute-mcp.mjs
```

### 2. Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "chargeback-dispute": {
      "command": "node",
      "args": ["/path/to/chargeback-dispute-mcp/bin/chargeback-dispute-mcp.mjs"]
    }
  }
}
```

### 3. Codex CLI (`~/.codex/config.toml`)

```bash
codex mcp add chargeback-dispute -- node /path/to/chargeback-dispute-mcp/bin/chargeback-dispute-mcp.mjs
```

Or add directly to `~/.codex/config.toml`:

```toml
[mcp_servers.chargeback-dispute]
command = "node"
args = ["/path/to/chargeback-dispute-mcp/bin/chargeback-dispute-mcp.mjs"]
```

### 4. Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "chargeback-dispute": {
      "command": "node",
      "args": ["/path/to/chargeback-dispute-mcp/bin/chargeback-dispute-mcp.mjs"]
    }
  }
}
```

### 5. Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "chargeback-dispute": {
      "command": "node",
      "args": ["/path/to/chargeback-dispute-mcp/bin/chargeback-dispute-mcp.mjs"]
    }
  }
}
```

### 6. VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "chargeback-dispute": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/chargeback-dispute-mcp/bin/chargeback-dispute-mcp.mjs"]
    }
  }
}
```

### 7. Docker (`stdio` with `--network=none`)

```json
{
  "mcpServers": {
    "chargeback-dispute": {
      "command": "docker",
      "args": ["run", "--rm", "-i", "--network=none", "ghcr.io/gmvdotdev/chargeback-dispute-mcp:1.0.0"]
    }
  }
}
```

---

## Offline & Security Guarantees

- **Zero network & zero shell surface:** Source files under `src/` and `bin/` never import `http`, `https`, `http2`, `net`, `tls`, `dgram`, `undici`, `axios`, `got`, `node-fetch`, or `child_process`, and never invoke `fetch()`.
- **Exact BigInt arithmetic:** All monetary amounts (integer cents) and monitoring ratios (integer basis points) are computed using `BigInt` with strict validation rejecting `NaN`, `Infinity`, and invalid negative inputs.
- **Prototype-pollution & ReDoS safe:** Lookup maps use `Object.create(null)` + `Object.defineProperty`, string/token/date normalization runs in linear $O(n)$ time with explicit length and array size caps.
- **Hardened non-root container:** `Dockerfile` uses `node:22-alpine`, `npm ci --omit=dev --ignore-scripts`, and runs as unprivileged `USER node`.

---

## Development & Testing

```bash
npm ci --ignore-scripts
npm run check
npm test
```

Runs Node's native test runner (`node --test`) across BigInt & security primitives (`tests/primitives-security.test.mjs`), 6-tool domain suites (`tests/tools-evidence-playbook-vamp.test.mjs` and `tests/tools-triage-narrative-roi.test.mjs`), and a full spawned stdio MCP JSON-RPC integration suite (`tests/stdio-integration.test.mjs`).

---

## Related Open-Source Resources from GMV

- **[gmv.dev/tools/gmv-chargeback-dispute-mcp](https://gmv.dev/tools/gmv-chargeback-dispute-mcp)** — Verified tool explorer, live sample outputs, and 7-client setup configurator
- **[gmv.dev/mcps](https://gmv.dev/mcps)** — Curated directory of verified e-commerce MCP servers
- **[gmv.dev/mcp](https://gmv.dev/mcp)** — Free hosted remote directory MCP (`https://mcp.gmv.dev`, `dev.gmv/gmv-mcp`)
- **[github.com/gmvdotdev/ecommerce-profit-mcp](https://github.com/gmvdotdev/ecommerce-profit-mcp)** — Companion offline MCP for exact integer-cent unit economics, 2026 FBA fees, ROAS/CPA, ad CSV audit, bundles & cohort RFM
- **[github.com/gmvdotdev/storefront-cro-mcp](https://github.com/gmvdotdev/storefront-cro-mcp)** — Companion offline MCP for Shopify Liquid, PDP CRO HTML, Klaviyo 102 KB email, SEO, GMC policies & UTM/PII audits

---

## License

[MIT](LICENSE) © 2026 GMV (gmv.dev)
