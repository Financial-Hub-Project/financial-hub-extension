import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { matchExploreChecklist, MYINVESTOR_EXPLORE_CHECKLIST } from '../src/explorer.js';
import { bundleReport } from '../src/report.js';

// Privacy: a report goes into a public issue, so it must keep the structure, counts and the
// broker's fixed labels, and drop every value of the user's.
const bundle = {
  format: 'financial-hub/myinvestor-api',
  version: 1,
  capturedAt: '2026-11-01T10:00:00.000Z',
  fundOrders: [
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
  ],
  stockOrders: [],
  cash: [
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
  ],
};

test('a bundle report keeps counts, structure and labels but none of the values', () => {
  const report = bundleReport(JSON.stringify(bundle));
  assert.deepEqual(report.counts, { fundOrders: 1, stockOrders: 0, cash: 1 });
  assert.deepEqual(report.problems, []);
  assert.equal(report.labels.operationType['TRANSFERENCIA SEPA'], 1);
  assert.equal(report.labels.market.FEX, 1);
  assert.equal(report.shape.cash[0].flows[0].amount, 'number');
  assert.equal(report.shape.cash[0].flows[0].operationDate, 'date');
  const text = JSON.stringify(report);
  for (const secret of [
    'LU0000000001', 'SECRET FUND NAME', '202609030000001', '123456789', '15.88782', '2032.37',
    'JOHN DOE', '777.77', '9999.99', 'REF-SECRET-42', '2026-10-11', '2026-09-04',
  ])
    assert.equal(text.includes(secret), false, `report leaks ${secret}`);
});

test('a v2 bundle report aggregates counts across accounts without leaking personal values', () => {
  const v2 = {
    format: 'financial-hub/myinvestor-api',
    version: 2,
    capturedAt: '2026-11-01T10:00:00.000Z',
    accounts: [
      {
        id: 'acc_a1b2c3d4e5f6',
        kind: 'managed_portfolio',
        fundOrders: bundle.fundOrders,
        stockOrders: [],
        cash: bundle.cash,
        positions: [{ isin: 'LU0000000001', shares: 15.88782, marketValue: 2050.1, currency: 'EUR', asOf: '2026-11-01' }],
      },
    ],
    probed: { positions: true, managedPortfolios: true, pensionPlans: false },
  };
  const report = bundleReport(JSON.stringify(v2));
  assert.deepEqual(report.problems, []);
  assert.equal(report.counts.accounts, 1);
  assert.equal(report.counts.fundOrders, 1);
  assert.equal(report.counts.cash, 1);
  assert.equal(report.counts.positions, 1);
  assert.equal(report.labels.kind.managed_portfolio, 1);
  const text = JSON.stringify(report);
  for (const secret of ['JOHN DOE', 'SECRET FUND NAME', '2050.1', 'acc_a1b2c3d4e5f6'])
    assert.equal(text.includes(secret), false, `v2 report leaks ${secret}`);
});

test('explore checklist marks observed MyInvestor categories from sanitized paths', () => {
  const records = [
    { path: 'https://api.myinvestor.es/cperf-server/api/v2/cash-accounts/self' },
    { path: 'https://api.myinvestor.es/cperf-server/api/v3/securities-accounts/{id}/orders' },
    { path: 'https://api.myinvestor.es/broker/v2/stock-orders' },
    { path: 'https://api.myinvestor.es/cperf-server/api/v2/pension-plans/self' },
  ];
  const matched = matchExploreChecklist(records, MYINVESTOR_EXPLORE_CHECKLIST);
  assert.equal(matched.length, 6);
  const byId = Object.fromEntries(matched.map((item) => [item.id, item.done]));
  assert.deepEqual(byId, {
    cash: true,
    funds: true,
    stocks: true,
    managed: false,
    pension: true,
    credit: false,
  });
});
