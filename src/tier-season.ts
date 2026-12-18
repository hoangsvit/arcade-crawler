/**
 * Legacy tier feeds belong to the 2026 ruleset. Do not publish unknown future
 * seasons with those thresholds. This is independent of historical scoring.
 */
export const LEGACY_TIER_SEASON_ID = '2026';
export const DEFAULT_TIER_COLLECTION_END = '2026-12-25T23:59:59.999+05:30';

export function isLegacyTierCollectionOpen(
    now: Date,
    deadline = DEFAULT_TIER_COLLECTION_END,
): boolean {
    // An explicitly configured cutoff allows continued prize-counter monitoring
    // of 2026, but does not automatically assign future seasons to the old feed.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(deadline)) {
        return false;
    }
    const end = Date.parse(deadline);
    return Number.isFinite(end) && Number.isFinite(now.getTime()) && now.getTime() <= end;
}
