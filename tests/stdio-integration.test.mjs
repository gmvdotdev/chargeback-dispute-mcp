import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN_PATH = join(ROOT_DIR, 'bin/chargeback-dispute-mcp.mjs');

function openStdioSession() {
  const child = spawn(process.execPath, [BIN_PATH], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  let nextId = 1;
  const pending = new Map();
  let stderr = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  function request(method, params = {}) {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new Error(`Timeout waiting for ${method}; stderr=${stderr}`));
      }, 10_000);
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      child.stdin.write(payload);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function close() {
    child.stdin.end();
    await new Promise((r) => child.once('close', r));
  }

  return { request, notify, close };
}

test('CLI: --version and --help exit 0 and reference canonical gmv.dev URL', () => {
  const ver = spawnSync(process.execPath, [BIN_PATH, '--version'], { encoding: 'utf8' });
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^gmv-chargeback-dispute-mcp v\d+\.\d+\.\d+$/);

  const help = spawnSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('https://gmv.dev/tools/gmv-chargeback-dispute-mcp'));
  assert.ok(help.stdout.includes('score_dispute_evidence_pack'));
  assert.ok(help.stdout.includes('calculate_dispute_fight_roi'));

  const badArg = spawnSync(process.execPath, [BIN_PATH, '--bogus-flag'], { encoding: 'utf8' });
  assert.equal(badArg.status, 2);
});

test('Security: zero network or child_process imports/calls in src/ and bin/', () => {
  const dirs = [
    join(ROOT_DIR, 'src'),
    join(ROOT_DIR, 'src/lib'),
    join(ROOT_DIR, 'src/tools'),
    join(ROOT_DIR, 'bin'),
  ];
  const forbidden = [
    /\bfetch\s*\(/,
    /['"`](?:node:)?(?:https?|http2|net|tls|dgram|undici|axios|got|node-fetch|child_process)['"`]/,
  ];
  let checked = 0;
  for (const dir of dirs) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
      const content = readFileSync(join(dir, entry.name), 'utf8');
      checked++;
      for (const re of forbidden) {
        assert.equal(re.test(content), false, `Forbidden pattern ${re} matched in ${entry.name}`);
      }
    }
  }
  assert.ok(checked >= 10, `Expected >= 10 source files scanned, got ${checked}`);
});

test('MCP stdio integration: initialize, tools/list annotations, dual text+structuredContent, and isError handling', async () => {
  const session = openStdioSession();
  try {
    const init = await session.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'unit-test-client', version: '1.0.0' },
    });
    assert.equal(init.error, undefined);
    assert.equal(init.result.serverInfo.name, 'gmv-chargeback-dispute-mcp');
    assert.equal(init.result.serverInfo.version, '1.0.0');
    session.notify('notifications/initialized', {});

    const list = await session.request('tools/list', {});
    assert.equal(list.error, undefined);
    const tools = list.result.tools;
    assert.equal(tools.length, 6);
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'score_dispute_evidence_pack',
        'lookup_reason_code_playbook',
        'calculate_vamp_chargeback_risk',
        'triage_friendly_fraud_signals',
        'generate_representment_narrative',
        'calculate_dispute_fight_roi',
      ],
    );

    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} readOnlyHint`);
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} destructiveHint`);
      assert.equal(tool.annotations?.idempotentHint, true, `${tool.name} idempotentHint`);
      assert.equal(tool.annotations?.openWorldHint, false, `${tool.name} openWorldHint`);
    }

    // Happy-path call returns dual content + structuredContent
    const okCall = await session.request('tools/call', {
      name: 'calculate_dispute_fight_roi',
      arguments: {
        orderAmountUsd: 120,
        disputeFeeUsd: 15,
        cogsUsd: 30,
        shippingCostUsd: 6,
        opsLaborCostUsd: 15,
        estimatedWinRatePct: 60,
      },
    });
    assert.equal(okCall.error, undefined);
    assert.equal(Boolean(okCall.result.isError), false);
    assert.equal(okCall.result.content[0].type, 'text');
    assert.ok(okCall.result.content[0].text.includes('Dispute Fight ROI Analysis'));
    assert.equal(okCall.result.structuredContent.comparison.recommendedStrategy, 'fight');
    assert.equal(okCall.result.structuredContent.breakeven.vsAccept.winRateBps, 1250);

    // Visa 13.3 over stdio: Zod schema preserves checkoutListingComparisonSummary and does not fabricate conformity
    const visa133OnlyProduct = await session.request('tools/call', {
      name: 'generate_representment_narrative',
      arguments: {
        orderId: 'ORD-STDIO-133A',
        merchantName: 'Northwind Goods',
        orderDate: '2026-10-10',
        orderAmountUsd: 199.0,
        network: 'visa',
        reasonCode: '13.3',
        fulfillmentFacts: {
          productSummary: 'Espresso Tamper 58mm Walnut (SKU: ET-58W)',
        },
      },
    });
    assert.equal(visa133OnlyProduct.error, undefined);
    assert.equal(Boolean(visa133OnlyProduct.result.isError), false);
    assert.equal(
      visa133OnlyProduct.result.structuredContent.formattedPacketMarkdown.includes('strictly matched the checkout description'),
      false,
    );
    assert.ok(
      visa133OnlyProduct.result.structuredContent.rebuttalBullets.includes(
        'Fulfilled Item Summary: Espresso Tamper 58mm Walnut (SKU: ET-58W).',
      ),
    );
    assert.ok(
      visa133OnlyProduct.result.structuredContent.missingFactWarnings.some(
        (w) =>
          w.field === 'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits' &&
          w.severity === 'high',
      ),
    );

    const visa133WithComparison = await session.request('tools/call', {
      name: 'generate_representment_narrative',
      arguments: {
        orderId: 'ORD-STDIO-133B',
        merchantName: 'Northwind Goods',
        orderDate: '2026-10-10',
        orderAmountUsd: 199.0,
        network: 'visa',
        reasonCode: '13.3',
        fulfillmentFacts: {
          productSummary: 'Espresso Tamper 58mm Walnut (SKU: ET-58W)',
          checkoutListingComparisonSummary:
            'Checkout listing specifies 58mm flat steel base and walnut handle; QC scan confirmed SKU ET-58W weight and 58.0mm caliper measurement',
        },
        exhibits: [
          {
            title: 'PDP Listing & QC Record',
            category: 'product_description',
            description: 'Checkout product page screenshot and warehouse QC sheet for SKU ET-58W.',
            pageCount: 2,
          },
        ],
      },
    });
    assert.equal(visa133WithComparison.error, undefined);
    assert.equal(Boolean(visa133WithComparison.result.isError), false);
    assert.ok(
      visa133WithComparison.result.structuredContent.rebuttalBullets.includes(
        'Product Listing Comparison: Checkout listing specifies 58mm flat steel base and walnut handle; QC scan confirmed SKU ET-58W weight and 58.0mm caliper measurement. [Exhibit A]',
      ),
    );
    assert.equal(
      visa133WithComparison.result.structuredContent.missingFactWarnings.some(
        (w) => w.field === 'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits',
      ),
      false,
    );

    // Invalid domain input returns clean { isError: true } without crashing
    const badCode = await session.request('tools/call', {
      name: 'lookup_reason_code_playbook',
      arguments: { codeOrCategory: 'UNKNOWN_999' },
    });
    assert.equal(badCode.error, undefined);
    assert.equal(badCode.result.isError, true);
    assert.equal(badCode.result.structuredContent.error.code, 'UNKNOWN_REASON_CODE');

    const badAmount = await session.request('tools/call', {
      name: 'calculate_dispute_fight_roi',
      arguments: { orderAmountUsd: -10, estimatedWinRatePct: 50 },
    });
    assert.equal(badAmount.error, undefined);
    assert.equal(badAmount.result.isError, true);
    assert.equal(badAmount.result.structuredContent.error.code, 'INVALID_AMOUNT');
  } finally {
    await session.close();
  }
});
