import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { validateBundle } from '../src/validate.js';

// Synthetic MyInvestor bundles (v1 and v2) in the exact shape the adapter builds.
const bundleV1 = () => ({
  format: 'financial-hub/myinvestor-api',
  version: 1,
  capturedAt: '2026-11-01T10:00:00.000Z',
  range: { from: '2026-08-04', to: '2026-11-01' },
  fundOrders: [
    {
      reference: '202609030000001',
      isin: 'LU0000000001',
      fundName: 'EXAMPLE FUND A ACC EUR',
      operationType: 'INVESTMENT_FUNDS_SUBSCRIPTION',
      status: 'COMPLETE',
      shares: 15.88782,
      market: 'FEX',
      currency: 'EUR',
      detail: {
        relatedOperations: [
          {
            operationNumber: '100000001',
            executionDate: '2026-09-04T23:59:59.000Z',
            executedShares: 15.8878,
            netAmountFundCurrency: 2032.37,
            netAmountEUR: 2032.37,
          },
        ],
      },
    },
  ],
  stockOrders: [{ id: '100000000000001', status: 'CANCEL', operation: 'COMPRA RV CONTADO', marketId: 'NYS', detail: null }],
  cash: [
    {
      currency: 'EUR',
      flows: [
        {
          operationDate: '2026-10-11T00:00:00.000Z',
          valueDate: '2026-10-10T00:00:00.000Z',
          operationType: 'LIQUIDAC. INTERESES',
          concept: 'PERIODO 10/09/2026 10/10/2026',
          amount: 0.01,
          flowType: 'IN',
          currency: 'EUR',
          totalBalance: 26.68,
          operationRef: '',
        },
      ],
    },
  ],
});

const bundleV2 = () => ({
  format: 'financial-hub/myinvestor-api',
  version: 2,
  capturedAt: '2026-11-01T10:00:00.000Z',
  range: { from: '2026-08-04', to: '2026-11-01' },
  accounts: [
    {
      id: 'acc_a1b2c3d4e5f6',
      kind: 'main',
      fundOrders: bundleV1().fundOrders,
      stockOrders: bundleV1().stockOrders,
      cash: [{ ...bundleV1().cash[0], startBalance: 26.67, endBalance: 26.68 }],
      positions: [
        {
          isin: 'LU0000000001',
          shares: 15.88782,
          marketValue: 2100.5,
          currency: 'EUR',
          asOf: '2026-11-01',
        },
      ],
    },
    {
      id: 'acc_f6e5d4c3b2a1',
      kind: 'savings',
      fundOrders: [],
      stockOrders: [],
      cash: [{ currency: 'EUR', startBalance: 100, endBalance: 100, flows: [] }],
    },
  ],
  probed: { positions: true, managedPortfolios: false, pensionPlans: false },
});

test('well-formed MyInvestor v1 and v2 bundles can be sent', () => {
  assert.deepEqual(validateBundle(JSON.stringify(bundleV1())), []);
  assert.deepEqual(validateBundle(JSON.stringify(bundleV2())), []);
});

test('pending fund orders with shares: null are accepted, while COMPLETE requires numeric shares', () => {
  const pendingOrder = {
    reference: '202611010000002',
    isin: 'LU0000000002',
    fundName: 'EXAMPLE PENDING FUND',
    operationType: 'INVESTMENT_FUNDS_SUBSCRIPTION',
    status: 'PENDING',
    shares: null,
    market: 'FEX',
    currency: 'EUR',
    detail: null,
  };
  const v1 = bundleV1();
  v1.fundOrders.push(pendingOrder);
  assert.deepEqual(validateBundle(JSON.stringify(v1)), []);

  const v2 = bundleV2();
  v2.accounts[0].fundOrders.push(pendingOrder);
  assert.deepEqual(validateBundle(JSON.stringify(v2)), []);

  const badComplete = bundleV2();
  badComplete.accounts[0].fundOrders[0].shares = null;
  assert.match(validateBundle(JSON.stringify(badComplete)).join(), /accounts\[0\]\.fundOrders\[0\]\.shares must be a number/);
});

test('a bundle carrying a credential never leaves the popup (v1 and v2)', () => {
  const withKey = bundleV1();
  withKey.cash[0].flows[0].accessToken = 'abc';
  assert.match(validateBundle(JSON.stringify(withKey)).join(), /accessToken is a forbidden key/);
  const withValue = bundleV1();
  withValue.cash[0].flows[0].concept = 'Bearer abcdefghijkl';
  assert.match(validateBundle(JSON.stringify(withValue)).join(), /looks like a credential/);
  const withJwt = bundleV2();
  withJwt.accounts[0].fundOrders[0].reference = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig';
  assert.match(validateBundle(JSON.stringify(withJwt)).join(), /looks like a credential/);
  const v2Secret = bundleV2();
  v2Secret.accounts[0].cookie = 'session=xyz';
  assert.match(validateBundle(JSON.stringify(v2Secret)).join(), /cookie is a forbidden key/);
});

test('an adapter bug in the shape is reported before sending', () => {
  const noExecution = bundleV1();
  noExecution.fundOrders[0].detail = null;
  assert.match(validateBundle(JSON.stringify(noExecution)).join(), /no detail.relatedOperations/);
  const badFlow = bundleV1();
  badFlow.cash[0].flows[0].flowType = 'CREDIT';
  assert.match(validateBundle(JSON.stringify(badFlow)).join(), /flowType must be IN or OUT/);
  assert.match(validateBundle(JSON.stringify({ ...bundleV1(), format: 'x' })).join(), /unknown format/);
  assert.match(validateBundle(JSON.stringify({ ...bundleV1(), version: 3 })).join(), /version must be 1 or 2/);
  assert.deepEqual(validateBundle('{'), ['bundle is not valid JSON']);

  const badKind = bundleV2();
  badKind.accounts[0].kind = 'unknown_kind';
  assert.match(validateBundle(JSON.stringify(badKind)).join(), /kind must be a valid account kind/);

  const dupId = bundleV2();
  dupId.accounts[1].id = dupId.accounts[0].id;
  assert.match(validateBundle(JSON.stringify(dupId)).join(), /accounts\[1\]\.id is duplicated/);

  const badPosition = bundleV2();
  badPosition.accounts[0].positions[0].shares = 'NaN';
  assert.match(validateBundle(JSON.stringify(badPosition)).join(), /positions\[0\]\.shares must be a number/);
});
