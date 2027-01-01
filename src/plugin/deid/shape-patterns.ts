// Purpose: Shared placeholder-shape regex sources and fresh matcher factories for display restore and strict inbound scanning.
// Data & Logic Flow: holds internal regex sources and exports fresh matcher factories returning new global RegExp instances per call so callers never share lastIndex state; no I/O.
// Key Components: WELL_FORMED_SHAPE_SOURCE, LOOSE_SHAPE_SOURCE, wellFormedShapeRegex, looseShapeRegex

// Well-formed token/placeholder shape: legacy token (<<LABEL_N>>) or
// marker-wrapped lowercase hex (\u00a7<hex>\u00a7).
const WELL_FORMED_SHAPE_SOURCE = "<<[A-Z][A-Z0-9_]*_\\d+>>|\u00a7[0-9a-f]+\u00a7"

// Loose / malformed placeholder shape no entry can restore: <<LABEL>> or a
// marker-wrapped run without line breaks.
const LOOSE_SHAPE_SOURCE = "<<[A-Z0-9_]+>>|\u00a7[^\u00a7\\r\\n]{1,80}\u00a7"

export function wellFormedShapeRegex(): RegExp {
  return new RegExp(WELL_FORMED_SHAPE_SOURCE, "g")
}

export function looseShapeRegex(): RegExp {
  return new RegExp(LOOSE_SHAPE_SOURCE, "g")
}
