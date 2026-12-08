---
name: filings
description: Analyze filings, financial statements, earnings releases, guidance changes, or earnings quality, including capital decisions, ownership reports, dividends and investor flows where a connected source reads them. Use for a document-based financial review; skip a price lookup or an isolated calculation with complete supplied inputs.
---

# Filings and earnings review

Identify the requested period and document version before extracting results.
Use the company fiscal calendar: name a fiscal period with its end date, since
fiscal years end in different months, and keep each amount in the currency it
was reported in. A line the filing does not report is missing, not zero. A
historical review needs the requested release and cutoff, not automatically
the newest quarter.

Read [earnings review](references/earnings-review.md) for a results update,
guidance comparison, statement reconciliation, or earnings-quality assessment.
When the figures come from OpenDART or Korea Investment, read
[Korean statements](references/korea-statements.md) first: how those sources
report statement basis and periods, and which reads cover capital decisions,
ownership, dividends and investor flows. Read [filing changes](references/filing-changes.md)
when the question is what a filing changed against the one before it. Size the
review to the question; it need not become a coverage report.

Match the followed ticker, exchange and share class to the legal issuer before
looking for reports. Confirm the reporting period and fiscal end date on the
original. Keep the filing or publication date separate from the event date.

1. Start with the regulatory record for that issuer and period. Use an enabled
   filings connection or the regulator's public register under the common
   evidence rules. For example, use OpenBB's `equity_fundamental_filings` with an
   enabled regulatory provider, EDGAR submissions for a confirmed CIK where
   applicable, or the configured local filing register. Read the relevant
   original filing and exhibits, such as a results release in Exhibit 99.1.
2. When the regulatory record cannot answer the question, search the issuer's
   newsroom, advertised RSS or Atom feed, official PDF, or a release distributed
   on a wire by that issuer. Use indexes and feeds to locate originals. If the
   listing is blocked, search for the issuer, event and period on its official
   domain or search the exact release title. Follow links as delivered and read
   the underlying document or a supplied copy whose provenance you can verify.
3. Use reputable press coverage only when those primary routes cannot establish
   the claim. Identify the publisher and date, name which issuer, period or
   claim still lacks primary verification, and note material gaps in period coverage.

Preserve original bytes separately from OCR or extracted tables. Check page
and table coverage and report unresolved extraction.

Lead with what changed and why it matters. Compute margins, growth and free
cash flow from the extracted figures with `calculate`, passing the statement in
`input_sources` and linking derived figures to the calculation result (keeping
reported and derived figures distinct).
Distinguish management explanations from your inference and keep unresolved
reconciliation items visible. Consensus is an estimate with its own date and
provider; do not invent a beat or miss without an appropriate comparison.
Retain supplied originals under the common Memory rules and create a report
when the requested outcome needs it.
