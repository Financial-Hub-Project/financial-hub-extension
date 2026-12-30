// What a Financial Hub page answers through the bridge, read field by field: only the known ones,
// with the expected type and a sane size. Anything else is dropped or makes the answer unusable, so
// nothing unexpected reaches the popup or a read's state.

const text = (value, max = 200) => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);
const count = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
const record = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** Whether someone is signed in there, and their portfolios (`coverage` is checked in modes.js). */
export function statusAnswer(data) {
  const { signedIn, portfolios } = record(data);
  return {
    signedIn: signedIn === true,
    portfolios: (Array.isArray(portfolios) ? portfolios : [])
      .filter((item) => text(item?.id))
      .map(({ id, name, coverage }) => ({ id, name: text(name) ?? '', coverage: coverage ?? null })),
  };
}

/** The review of an uploaded bundle, or null when the answer does not name one. */
export function uploadAnswer(data) {
  const answer = record(data);
  const sessionId = text(answer.sessionId);
  if (!sessionId) return null;
  return {
    sessionId,
    compilationHash: text(answer.compilationHash),
    portfolioId: text(answer.portfolioId),
    portfolioName: text(answer.portfolioName),
    reviewUrl: text(answer.reviewUrl, 2000) ?? `/carteras/importar?sesion=${encodeURIComponent(sessionId)}`,
    applyReady: answer.applyReady === true,
    needsAmendConfirm: Boolean(answer.needsAmendConfirm),
    // A count that cannot be read must not pass for «nothing blocks it».
    blockingCount: Number.isFinite(answer.blockingCount) ? answer.blockingCount : 1,
    warningCount: count(answer.warningCount),
    counts: Object.fromEntries(Object.entries(record(answer.counts)).map(([key, value]) => [key, count(value)])),
  };
}

/** Where the portfolio of an applied import is, when the page says it. */
export const applyAnswer = (data) => ({ portfolioUrl: text(record(data).portfolioUrl, 2000) });
