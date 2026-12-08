// The fee rules of a pool read (PHASE3_DESIGN s.16.1 and s.16.3). Pure. A read carries candidate fee sets, the
// chain's own set always among them; the fill prices every candidate and takes the worst. Step 3c-1 needs only the
// bounds below; 3c-3 adds the candidate selection (the curve's and PumpSwap's FeeConfig tables).

export const FEE_RULES = Object.freeze({
  /** Tiers whose market-cap range meets +-3% of the read's market cap are all in `near`. */
  bandBps: 300,
  /** A PumpSwap trade that, with our overlay, moves more than 1% of the effective quote reserve is priced on `all`. */
  bigTradeBps: 100,
  /** The highest total a candidate set may carry: doubled for the 2x shadow, a part never reaches 10,000. */
  maxReadFeeBps: 4_999,
  /** The most sets a candidate list may hold. */
  maxCandidates: 128,
});
