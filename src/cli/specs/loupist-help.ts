export const portfolioHelp: Record<string, string> = {
  list: 'List portfolios and revisions in this profile, including deleted books available for undo.',
  create:
    'Create a profile portfolio with --book <id> and --mode live or paper. Use --cash <amount> with --currency <code> for an initial balance. Each position has its own currency.',
  rename: 'Change the display name. The book ID and history are preserved.',
  delete: 'Remove a portfolio from the active list. Undo restores its positions.',
  undo: 'Revert the latest recorded revision. Live marks do not create undo steps.',
  history: 'List recorded changes for --book <id>, newest first. Live marks do not add revisions.',
  summary:
    'Show position counts, reported valuations and P&L by unit and currency. Cash needs a valuation to count toward totals.',
  propose: 'Save a workspace draft for later application.',
  apply: 'Commit a pending draft at its expected revision.',
  discard: 'Discard a pending draft.',
  ingest:
    'Commit one JSON snapshot or delta immediately. A complete snapshot replaces all positions.',
  stream:
    'Commit NDJSON frames from stdin until EOF or a sequence gap. Read each receipt before continuing.'
}

export const ingestNotes = [
  'Send original UTF-8 CSV or JSON (up to 1 MiB). Use entity for a company name, including private companies. Use symbol or ticker for a code. Preserve leading zeros and include both name and code when the source links them.',
  'Listing qualifiers are venue (MIC such as XKOS or a supported Wikidata ID), quoteCurrency and terms. Symbols like 036930.KQ and VOD.L also carry a venue.',
  'Standard IDs are lei (issuer), isin and figi. Optional figiLevel accepts trading_venue (default), composite, share_class, crypto_asset, crypto_pair or crypto_product.',
  'No company ID is needed for SOL, BTC, ETFs, FX or other instruments. Set instrument to the source category. Only instrument=crypto accepts network and contract. A contract requires network. Omit lei on instruments.',
  'Include period or date, metric, value, unit, scope and basis. Include currency for money or per-share figures. Optional fields are lang and scale. Wide rows use metric headers in place of metric and value.',
  'Use metric and value for tvl, net_flow, market_cap and funding_rate. Other custom measures require an explicit instrument.',
  'An incomplete receipt saves no rows. Check issues for the first failing row and reason. Never guess missing identifiers.'
]

export function summary(path: string, verb: string) {
  if (path.startsWith('portfolio ')) {
    return portfolioHelp[verb]
  }
  if (path === 'knowledge signal add') {
    return 'Queue a local review. Pipe one healthSignals item with kind and pageId or revisionId. Never include notes or source text.'
  }
  if (path === 'knowledge signal list') {
    return 'List pending review signals for this workspace.'
  }
  if (path === 'knowledge recall') {
    return 'Find World relationships and Lens pages with source excerpts. Use --library world or lens to search only one.'
  }
  if (path === 'knowledge record') {
    return 'Save one source to World (structured figures and/or relationships), Lens (synthesis or claims), or both. Each destination has a separate receipt. Reuse --request-id only for an identical retry.'
  }
  if (path === 'knowledge ingest') {
    return 'Save eligible CSV or JSON structured observations to World (with optional --title, --url, --publisher provenance). Price series create a separate chart.'
  }
  if (path === 'world identity merge' || path === 'world identity split') {
    return 'Review two exact World labels. Pipe {"left":"first label","right":"second label"}. A split persists across refreshes.'
  }
  if (path === 'world identity undo') {
    return 'Remove a saved merge or split for this exact pair. Pipe the same left and right labels.'
  }
  if (path === 'world identity list-duplicates') {
    return 'Show candidate duplicate labels and identity decisions for this workspace.'
  }
  if (path === 'world restore') {
    return 'Restore a withdrawn text revision from its retained source.'
  }
  if (path === 'world claim supersede') {
    return 'Compare two sourced claims. Pipe left and right revision IDs with optional priorDate and effectiveDate (YYYY-MM-DD).'
  }
  if (verb === 'propose') {
    return 'Save a sourced relationship between two named subjects (companies, products, facilities, regulators, funds, protocols, etc.). Include an optional public http(s) url in the JSON. Use knowledge record figures or knowledge ingest for standalone metrics.'
  }
  if (verb === 'models') {
    return 'List available extraction agents, model options and supported reasoning efforts.'
  }
  if (verb === 'configure') {
    return 'Choose --agent <agent> --model <option> for background extraction, --agent chat for direct writes, or --agent unset to restore the default.'
  }
  if (verb === 'graph') {
    return 'Read the World graph. Use --from with a visible entity ID to inspect its neighborhood.'
  }
  if (verb === 'extract') {
    return 'Queue a public article for background World extraction in an enabled owner chat. A queued receipt confirms submission only.'
  }
  if (verb === 'withdraw') {
    return 'Retract a saved revision and retain its history.'
  }
  return `${path} in the selected workspace.`
}
