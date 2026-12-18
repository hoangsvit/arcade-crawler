import assert from 'node:assert/strict';
import test from 'node:test';
import type { MonthlyArcadeGame } from '../src/arcade-extractors.js';
import { mergeMonthlyGames } from '../src/monthly-games-archive.js';
import { isLegacyTierCollectionOpen } from '../src/tier-season.js';

function game(overrides: Partial<MonthlyArcadeGame>): MonthlyArcadeGame {
    return {
        title: 'Arcade Base Camp',
        imageUrl: null,
        accessCode: null,
        deadline: null,
        deadlineTimeZone: 'Asia/Kolkata',
        description: null,
        points: 1,
        joinUrl: null,
        spotsRemaining: null,
        ...overrides,
    };
}

test('2026 feed closes without assuming a future season', () => {
    assert.equal(isLegacyTierCollectionOpen(new Date('2026-12-25T17:00:00Z')), true);
    assert.equal(isLegacyTierCollectionOpen(new Date('2026-12-25T18:59:59.999Z')), true);
    assert.equal(isLegacyTierCollectionOpen(new Date('2026-12-25T19:00:00Z')), false);
    assert.equal(isLegacyTierCollectionOpen(new Date('2027-07-01T00:00:00Z')), false);
    assert.equal(isLegacyTierCollectionOpen(new Date('2026-12-25T17:00:00Z'), 'invalid'), false);
});

test('same name with different game IDs is not merged', () => {
    const first = game({ month: '2026-12', joinUrl: 'https://www.skills.google/games/100' });
    const second = game({ month: '2026-12', joinUrl: 'https://www.skills.google/games/101' });
    assert.equal(mergeMonthlyGames([first], [second]).length, 2);
});

test('same name and no ID across months stays separate', () => {
    assert.equal(mergeMonthlyGames(
        [game({ month: '2026-12' })],
        [game({ month: '2027-01' })],
    ).length, 2);
});

test('reconstructed same-month title can match a newly discovered ID', () => {
    const first = game({ month: '2026-12' });
    const second = game({ month: '2026-12', joinUrl: 'https://www.skills.google/games/100' });
    assert.deepEqual(mergeMonthlyGames([first], [second]), [second]);
});
