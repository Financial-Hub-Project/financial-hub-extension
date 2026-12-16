import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { bundleReport } from '../src/report.js';

// Privacy: a report goes into a public issue, so it must keep structure, counts and fixed broker
// labels while dropping every personal value in both v1 and v2 bundles.
const fundOrders = [
  {
    reference: '202609030000001',
    isin: 'LU0000000001',
    fundName: 'SECRET FUND NAME',
    operationType: 'INVESTMENT_FUNDS_SUBSCRIPTION',
    status: 'COMPLETE',
    shares: 15.88782,
    market: 'FEX',
    currency: 'EUR',
    detail: {
      relatedOperations: [
        {
          operationNumber: '123456789',
          executionDate: '2026-09-04T23:59:59.000Z',
          executedShares: 15.8878,
          netAmountFundCurrency: 2032.37,
          netAmountEUR: 2032.37,
        },
      ],
    },
  },
];
const cash = [
  {
    currency: 'EUR',
    flows: [
      {
        operationDate: '2026-10-11T00:00:00.000Z',
        valueDate: '2026-10-10T00:00:00.000Z',
        operationType: 'TRANSFERENCIA SEPA',
        concept: 'PAYMENT TO JOHN DOE',
        amount: 777.77,
        flowType: 'IN',
        currency: 'EUR',
        totalBalance: 9999.99,
        operationRef: 'REF-SECRET-42',
      },
    ],
  },
];

test('v1 and v2 bundle reports keep counts, structure and labels with zero PII leakage', () => {
  const v1 = bundleReport(JSON.stringify({ format: 'financial-hub/myinvestor-api', version: 1, capturedAt: '2026-11-01T10:00:00.000Z', fundOrders, stockOrders: [], cash }));
  assert.deepEqual(v1.counts, { fundOrders: 1, stockOrders: 0, cash: 1 });
  assert.deepEqual(v1.problems, []);
  assert.equal(v1.labels.operationType['TRANSFERENCIA SEPA'], 1);
  assert.equal(v1.labels.market.FEX, 1);
  assert.equal(v1.shape.cash[0].flows[0].amount, 'number');
  assert.equal(v1.shape.cash[0].flows[0].operationDate, 'date');

  const v2 = bundleReport(
    JSON.stringify({
      format: 'financial-hub/myinvestor-api',
      version: 2,
      capturedAt: '2026-11-01T10:00:00.000Z',
      accounts: [
        {
          id: 'acc_a1b2c3d4e5f6',
          kind: 'managed_portfolio',
          fundOrders,
          stockOrders: [],
          cash,
          positions: [{ isin: 'LU0000000001', shares: 15.88782, marketValue: 2050.1, currency: 'EUR', asOf: '2026-11-01' }],
        },
      ],
      probed: { positions: true, managedPortfolios: true, pensionPlans: false },
    }),
  );
  assert.deepEqual(v2.problems, []);
  assert.equal(v2.counts.accounts, 1);
  assert.equal(v2.counts.fundOrders, 1);
  assert.equal(v2.counts.cash, 1);
  assert.equal(v2.counts.positions, 1);
  assert.equal(v2.labels.kind.managed_portfolio, 1);

  const combined = JSON.stringify([v1, v2]);
  for (const secret of [
    'LU0000000001', 'SECRET FUND NAME', '202609030000001', '123456789', '15.88782', '2032.37',
    'JOHN DOE', '777.77', '9999.99', 'REF-SECRET-42', '2026-10-11', '2026-09-04', '2050.1', 'acc_a1b2c3d4e5f6',
  ])
    assert.equal(combined.includes(secret), false, `report leaks ${secret}`);
});
