import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { validateBundle } from '../src/validate.js';

// Synthetic MyInvestor bundle in the exact shape the adapter builds.
const fundOrders = () => [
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
];
const stockOrders = () => [{ id: '100000000000001', status: 'CANCEL', operation: 'COMPRA RV CONTADO', marketId: 'NYS', detail: null }];
const cash = () => [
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
];

const bundle = () => ({
  format: 'financial-hub/myinvestor-api',
  version: 2,
  capturedAt: '2026-11-01T10:00:00.000Z',
  range: { from: '2026-08-04', to: '2026-11-01' },
  accounts: [
    {
      id: 'acc_a1b2c3d4e5f6',
      kind: 'main',
      fundOrders: fundOrders(),
      stockOrders: stockOrders(),
      cash: [{ ...cash()[0], startBalance: 26.67, endBalance: 26.68 }],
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

test('a well-formed MyInvestor bundle can be sent', () => {
  assert.deepEqual(validateBundle(JSON.stringify(bundle())), []);
});

test('pending fund orders with shares: null are accepted, while COMPLETE requires numeric shares', () => {
  const pending = bundle();
  pending.accounts[0].fundOrders.push({
    reference: '202611010000002',
    isin: 'LU0000000002',
    fundName: 'EXAMPLE PENDING FUND',
    operationType: 'INVESTMENT_FUNDS_SUBSCRIPTION',
    status: 'PENDING',
    shares: null,
    market: 'FEX',
    currency: 'EUR',
    detail: null,
  });
  assert.deepEqual(validateBundle(JSON.stringify(pending)), []);

  const badComplete = bundle();
  badComplete.accounts[0].fundOrders[0].shares = null;
  assert.match(validateBundle(JSON.stringify(badComplete)).join(), /accounts\[0\]\.fundOrders\[0\]\.shares must be a number/);
});

test('a bundle carrying a credential never leaves the popup', () => {
  const withKey = bundle();
  withKey.accounts[0].cash[0].flows[0].accessToken = 'abc';
  assert.match(validateBundle(JSON.stringify(withKey)).join(), /accessToken is a forbidden key/);
  const withValue = bundle();
  withValue.accounts[0].cash[0].flows[0].concept = 'Bearer abcdefghijkl';
  assert.match(validateBundle(JSON.stringify(withValue)).join(), /looks like a credential/);
  const withJwt = bundle();
  withJwt.accounts[0].fundOrders[0].reference = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig';
  assert.match(validateBundle(JSON.stringify(withJwt)).join(), /looks like a credential/);
  const withCookie = bundle();
  withCookie.accounts[0].cookie = 'session=xyz';
  assert.match(validateBundle(JSON.stringify(withCookie)).join(), /cookie is a forbidden key/);
});

test('an adapter bug in the shape is reported before sending', () => {
  const noExecution = bundle();
  noExecution.accounts[0].fundOrders[0].detail = null;
  assert.match(validateBundle(JSON.stringify(noExecution)).join(), /no detail.relatedOperations/);
  const badFlow = bundle();
  badFlow.accounts[0].cash[0].flows[0].flowType = 'CREDIT';
  assert.match(validateBundle(JSON.stringify(badFlow)).join(), /flowType must be IN or OUT/);
  assert.match(validateBundle(JSON.stringify({ ...bundle(), format: 'x' })).join(), /unknown format/);
  assert.deepEqual(validateBundle('{'), ['bundle is not valid JSON']);

  const badKind = bundle();
  badKind.accounts[0].kind = 'unknown_kind';
  assert.match(validateBundle(JSON.stringify(badKind)).join(), /kind must be a valid account kind/);

  const dupId = bundle();
  dupId.accounts[1].id = dupId.accounts[0].id;
  assert.match(validateBundle(JSON.stringify(dupId)).join(), /accounts\[1\]\.id is duplicated/);

  const badPosition = bundle();
  badPosition.accounts[0].positions[0].shares = 'NaN';
  assert.match(validateBundle(JSON.stringify(badPosition)).join(), /positions\[0\]\.shares must be a number/);
});

test('a flat version 1 bundle is refused: the adapter only builds the multi-account format', () => {
  const flat = { format: 'financial-hub/myinvestor-api', version: 1, capturedAt: '2026-11-01T10:00:00.000Z', fundOrders: [], stockOrders: [], cash: [] };
  assert.match(validateBundle(JSON.stringify(flat)).join(), /version must be 2/);
});
