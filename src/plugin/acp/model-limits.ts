/**
 * ACP model limits advertised to OpenCode.
 *
 * Purpose:
 *     Re-exports `acpModelLimits` from `model-windows`, which derives the
 *     advertised context from a compaction plan instead of the deleted native
 *     Antigravity model definitions. The native-definition dependency is
 *     removed (spec 7.3); `acpNativeModelKey` is no longer used.
 */

export { acpModelLimits, type AcpModelLimits } from "./model-windows"
