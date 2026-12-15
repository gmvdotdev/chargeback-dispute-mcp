#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createChargebackDisputeServer, SERVER_NAME, SERVER_VERSION } from '../src/server.mjs';

function printHelp() {
  process.stdout.write(`${SERVER_NAME} v${SERVER_VERSION} — Offline, zero-network e-commerce chargeback & dispute ops MCP server (stdio)

Usage:
  gmv-chargeback-dispute-mcp            Start MCP server over stdio (reads stdin, writes stdout)
  gmv-chargeback-dispute-mcp --version  Print version and exit
  gmv-chargeback-dispute-mcp --help     Show this help message and exit

Tools (6 local, read-only, deterministic, exact BigInt integer cents & bps, zero network calls):
  - score_dispute_evidence_pack      Representment evidence score (0-100, A-F), Visa CE 3.0 readiness & missing high-impact proofs
  - lookup_reason_code_playbook      Visa/Mastercard/Amex/Stripe/Shopify playbooks, deadlines, CE 3.0 rules & auto-loss pitfalls
  - calculate_vamp_chargeback_risk   Exact BigInt VAMP (TC40+TC15), Mastercard ECP & Stripe/Shopify bands, headroom & direct loss
  - triage_friendly_fraud_signals    Deterministic friendly-fraud vs true-fraud vs merchant-error classifier & CE 3.0 eligibility
  - generate_representment_narrative Zero-fabrication issuer-ready rebuttal packet, timeline, exhibit index & page-budget check
  - calculate_dispute_fight_roi      Exact BigInt fight vs accept vs pre-dispute RDR expected value, breakeven win rate & recommendation

Documentation & verified traces: https://gmv.dev/tools/gmv-chargeback-dispute-mcp
Repository:                      https://github.com/gmvdotdev/chargeback-dispute-mcp
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
    printHelp();
    return;
  }
  if (args.length === 1 && (args[0] === '-v' || args[0] === '--version')) {
    process.stdout.write(`${SERVER_NAME} v${SERVER_VERSION}\n`);
    return;
  }
  if (args.length > 0) {
    process.stderr.write(`Unknown argument(s): ${args.join(' ')}\nRun "${SERVER_NAME} --help" for usage.\n`);
    process.exit(2);
  }

  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') {
      process.exit(0);
    }
  });

  const server = createChargebackDisputeServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
