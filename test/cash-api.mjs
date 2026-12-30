// An invented MyInvestor cash list for the tests: it answers like the real one is believed to, with
// the oldest movements of the range up to a limit, newest first, and balances taken from them.

/** `days` as [day, how many movements]; every one adds `amount`, so that many are identical but for the balance. */
export function account(days, { opening = 100, amount = 1.1 } = {}) {
  let cents = opening * 100;
  return days.flatMap(([day, count]) =>
    Array.from({ length: count }, () => {
      cents += Math.round(amount * 100);
      return {
        operationDate: `${day}T00:00:00.000Z`,
        valueDate: `${day}T00:00:00.000Z`,
        operationType: 'ABONO',
        concept: 'EXAMPLE',
        amount,
        flowType: 'IN',
        currency: 'EUR',
        totalBalance: cents / 100,
      };
    }),
  );
}

/** The response data for a range. `flag` is what `hasMoreResults` says; `keep` picks what a cut leaves. */
export function answer(movements, from, to, { limit = 209, flag = (cut) => cut, keep = (list) => list.slice(0, limit) } = {}) {
  const inRange = movements.filter(({ operationDate }) => operationDate.slice(0, 10) >= from && operationDate.slice(0, 10) <= to);
  const list = keep(inRange);
  const hasMoreResults = flag(list.length < inRange.length);
  return {
    flowList: [...list].reverse(),
    startBalance: list.length ? Math.round((list[0].totalBalance - list[0].amount) * 100) / 100 : 0,
    endBalance: list.at(-1)?.totalBalance ?? 0,
    ...(hasMoreResults === undefined ? {} : { hasMoreResults }),
  };
}

const shift = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** `count` movements, `perDay` a day, from `day` on. */
export const spread = (day, count, perDay = 1) =>
  account(Array.from({ length: Math.ceil(count / perDay) }, (_, i) => [shift(day, i), Math.min(perDay, count - i * perDay)]));
