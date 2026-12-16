// Checks a bundle before it leaves the popup (and from the command line while developing an
// adapter): the shared envelope, the broker's own shape, and that no credential travels in it.

import { BROKERS } from './brokers.js';

/** Keys a bundle must never carry, at any depth. */
const FORBIDDEN_KEYS = /^(?:token|accesstoken|refreshtoken|authorization|password|pass|pin|otp|secret|cookie|session)$/i;
/** Values that look like a bearer token or a JWT. */
const FORBIDDEN_VALUES = [/^Bearer\s/i, /^eyJ[\w-]{10,}\.[\w-]{10,}\./];
const MAX_BYTES = 4 * 1024 * 1024;
const ACCOUNT_KINDS = new Set(['main', 'managed_portfolio', 'joint', 'savings', 'credit']);

function credentials(value, path, problems) {
  if (typeof value === 'string') {
    if (FORBIDDEN_VALUES.some((pattern) => pattern.test(value)))
      problems.push(`${path} looks like a credential`);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.test(key)) problems.push(`${path}.${key} is a forbidden key`);
    credentials(child, `${path}.${key}`, problems);
  }
}

const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value);
const isNumber = (value) =>
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value));

function validateFundOrders(orders, prefix, problems) {
  if (!Array.isArray(orders)) {
    problems.push(`${prefix}fundOrders must be an array`);
    return;
  }
  for (const [index, order] of orders.entries()) {
    const at = `${prefix}fundOrders[${index}]`;
    for (const key of ['isin', 'fundName', 'operationType', 'status', 'currency'])
      if (typeof order?.[key] !== 'string') problems.push(`${at}.${key} must be a string`);
    if (order?.status === 'COMPLETE') {
      if (!isNumber(order?.shares)) problems.push(`${at}.shares must be a number`);
      const execution = order.detail?.relatedOperations?.[0];
      if (!execution) problems.push(`${at} is complete but has no detail.relatedOperations[0]`);
      else {
        if (!isDate(execution.executionDate)) problems.push(`${at} execution has no executionDate`);
        if (!isNumber(execution.netAmountFundCurrency))
          problems.push(`${at} execution has no netAmountFundCurrency`);
      }
    } else if (order?.shares !== null && order?.shares !== undefined && !isNumber(order.shares)) {
      problems.push(`${at}.shares must be a number`);
    }
  }
}

function validateStockOrders(orders, prefix, problems) {
  if (!Array.isArray(orders)) {
    problems.push(`${prefix}stockOrders must be an array`);
    return;
  }
  for (const [index, order] of orders.entries()) {
    const at = `${prefix}stockOrders[${index}]`;
    for (const key of ['status', 'operation'])
      if (typeof order?.[key] !== 'string') problems.push(`${at}.${key} must be a string`);
    if (order?.status === 'COMPLETE') {
      const detail = order.detail ?? {};
      for (const key of ['instrumentIsin', 'instrumentName', 'instrumentCurrency'])
        if (typeof detail[key] !== 'string') problems.push(`${at}.detail.${key} must be a string`);
      for (const key of ['executionDate', 'finishDate'])
        if (!isDate(detail[key])) problems.push(`${at}.detail.${key} must be a date`);
      for (const key of ['executedShares', 'netAmountCurrency', 'netAmountEUR'])
        if (!isNumber(detail[key])) problems.push(`${at}.detail.${key} must be a number`);
    }
  }
}

function validateCash(cashList, prefix, problems) {
  if (!Array.isArray(cashList)) {
    problems.push(`${prefix}cash must be an array`);
    return;
  }
  for (const [index, account] of cashList.entries()) {
    const at = `${prefix}cash[${index}]`;
    if (!/^[A-Z]{3}$/.test(account?.currency ?? '')) problems.push(`${at}.currency must be an ISO code`);
    if (account?.startBalance !== null && account?.startBalance !== undefined && !isNumber(account.startBalance))
      problems.push(`${at}.startBalance must be a number`);
    if (account?.endBalance !== null && account?.endBalance !== undefined && !isNumber(account.endBalance))
      problems.push(`${at}.endBalance must be a number`);
    if (!Array.isArray(account?.flows)) {
      problems.push(`${at}.flows must be an array`);
      continue;
    }
    for (const [row, flow] of account.flows.entries()) {
      const where = `${at}.flows[${row}]`;
      if (!isDate(flow?.operationDate) || !isDate(flow?.valueDate))
        problems.push(`${where} needs operationDate and valueDate`);
      if (!isNumber(flow?.amount)) problems.push(`${where}.amount must be a number`);
      if (flow?.flowType !== 'IN' && flow?.flowType !== 'OUT')
        problems.push(`${where}.flowType must be IN or OUT`);
      if (typeof flow?.operationType !== 'string') problems.push(`${where}.operationType must be a string`);
    }
  }
}

function validatePositions(positions, prefix, problems) {
  if (positions === undefined) return;
  if (!Array.isArray(positions)) {
    problems.push(`${prefix}positions must be an array`);
    return;
  }
  for (const [index, position] of positions.entries()) {
    const at = `${prefix}positions[${index}]`;
    if (typeof position?.isin !== 'string' || !position.isin.length)
      problems.push(`${at}.isin must be a string`);
    if (!isNumber(position?.shares)) problems.push(`${at}.shares must be a number`);
    if (position?.marketValue !== null && position?.marketValue !== undefined && !isNumber(position.marketValue))
      problems.push(`${at}.marketValue must be a number`);
    if (position?.currency !== null && position?.currency !== undefined && !/^[A-Z]{3}$/.test(position.currency))
      problems.push(`${at}.currency must be an ISO code`);
    if (position?.asOf !== null && position?.asOf !== undefined && !isDate(position.asOf))
      problems.push(`${at}.asOf must be a date`);
  }
}

/** MyInvestor version 1 (flat) and version 2 (multi-account `accounts[]`). */
function myinvestor(bundle, problems) {
  if (bundle.version === 1) {
    validateFundOrders(bundle.fundOrders, '', problems);
    validateStockOrders(bundle.stockOrders, '', problems);
    validateCash(bundle.cash, '', problems);
    return;
  }
  if (bundle.version !== 2) return;
  if (!Array.isArray(bundle.accounts)) {
    problems.push('accounts must be an array');
    return;
  }
  const seenIds = new Set();
  for (const [index, account] of bundle.accounts.entries()) {
    const at = `accounts[${index}]`;
    if (typeof account?.id !== 'string' || !account.id.length) {
      problems.push(`${at}.id must be a non-empty string`);
    } else if (seenIds.has(account.id)) {
      problems.push(`${at}.id is duplicated`);
    } else {
      seenIds.add(account.id);
    }
    if (!ACCOUNT_KINDS.has(account?.kind))
      problems.push(`${at}.kind must be a valid account kind`);
    validateFundOrders(account?.fundOrders, `${at}.`, problems);
    validateStockOrders(account?.stockOrders, `${at}.`, problems);
    validateCash(account?.cash, `${at}.`, problems);
    validatePositions(account?.positions, `${at}.`, problems);
  }
  if (bundle.probed !== undefined) {
    if (!bundle.probed || typeof bundle.probed !== 'object' || Array.isArray(bundle.probed)) {
      problems.push('probed must be an object');
    } else {
      for (const [key, value] of Object.entries(bundle.probed))
        if (typeof value !== 'boolean') problems.push(`probed.${key} must be a boolean`);
    }
  }
  if (bundle.pensionPlans !== undefined) {
    if (!Array.isArray(bundle.pensionPlans)) {
      problems.push('pensionPlans must be an array');
    } else {
      for (const [index, plan] of bundle.pensionPlans.entries())
        if (typeof plan?.id !== 'string' || !plan.id.length)
          problems.push(`pensionPlans[${index}].id must be a non-empty string`);
    }
  }
}

/** Shape checks per bundle format; a new broker adds its own. */
const SHAPES = { 'financial-hub/myinvestor-api': myinvestor };

/** Problems found in a bundle (a JSON string); an empty list means it can be sent. */
export function validateBundle(text) {
  const problems = [];
  if (new TextEncoder().encode(text).byteLength > MAX_BYTES)
    return [`bundle is larger than ${MAX_BYTES} bytes`];
  let bundle;
  try {
    bundle = JSON.parse(text);
  } catch {
    return ['bundle is not valid JSON'];
  }
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return ['bundle must be an object'];
  const broker = BROKERS.find((item) => item.bundleFormat === bundle.format);
  if (!broker) problems.push(`unknown format ${JSON.stringify(bundle.format)}`);
  if (bundle.version !== 1 && bundle.version !== 2) problems.push('version must be 1 or 2');
  if (!isDate(bundle.capturedAt)) problems.push('capturedAt must be an ISO timestamp');
  credentials(bundle, 'bundle', problems);
  if (broker) SHAPES[broker.bundleFormat]?.(bundle, problems);
  return problems;
}
