import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { MonthlyArcadeGame } from './arcade-extractors.js';

export const MONTHLY_GAMES_ARCHIVE_DIR = 'data/arcade_monthly_games_history';

export function arcadeMonthKey(game: MonthlyArcadeGame): string | null {
    if (game.month && /^\d{4}-\d{2}$/.test(game.month)) return game.month;
    if (!game.deadline) return null;

    const deadline = new Date(game.deadline);
    if (Number.isNaN(deadline.getTime())) return null;

    const parts = new Intl.DateTimeFormat('en-US', {
        year: 'numeric',
        month: '2-digit',
        timeZone: game.deadlineTimeZone,
    }).formatToParts(deadline);
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;

    return year && month ? `${year}-${month}` : null;
}

export function monthlyArchiveFile(archiveDir: string, month: string): string {
    const match = month.match(/^(\d{4})-(\d{2})$/);
    if (!match) throw new Error(`Invalid Arcade month key: ${month}`);

    return join(archiveDir, match[1], `${match[2]}.json`);
}

export function mergeMonthlyGames(
    existing: MonthlyArcadeGame[],
    incoming: MonthlyArcadeGame[],
): MonthlyArcadeGame[] {
    const merged = [...existing];
    const index = buildGameIndex(merged);

    for (const game of incoming) {
        const matchIndex = findMatchingGameIndex(index, game, merged);
        if (matchIndex === -1) {
            const nextIndex = merged.length;
            merged.push(game);
            registerGameInIndex(index, game, nextIndex);
            continue;
        }

        const updated = mergeGame(merged[matchIndex], game);
        merged[matchIndex] = updated;
        registerGameInIndex(index, updated, matchIndex);
    }

    return merged.sort((left, right) => left.title.localeCompare(right.title, 'en'));
}

export async function persistMonthlyGames(
    games: MonthlyArcadeGame[],
    latestFile: string,
    archiveDir = MONTHLY_GAMES_ARCHIVE_DIR,
): Promise<string[]> {
    if (games.length === 0) return [];

    await mkdir(dirname(latestFile), { recursive: true });
    const { games: existing, rawText: existingRaw } = await readGamesWithRaw(latestFile);
    const index = buildGameIndex(existing);
    const latest = games.map((game) => {
        const matchIndex = findMatchingGameIndex(index, game, existing);
        if (matchIndex === -1) {
            const month = game.month ?? arcadeMonthKey(game);
            return month ? { ...game, month } : game;
        }

        return mergeLatestGame(existing[matchIndex], game);
    });

    await writeJsonIfChanged(latestFile, latest, existingRaw);

    return persistMonthlyGameArchives(latest, archiveDir);
}

export async function persistMonthlyGameArchives(
    games: MonthlyArcadeGame[],
    archiveDir = MONTHLY_GAMES_ARCHIVE_DIR,
): Promise<string[]> {
    if (games.length === 0) return [];

    const byMonth = new Map<string, MonthlyArcadeGame[]>();

    for (const game of games) {
        const month = arcadeMonthKey(game);
        if (!month) continue;

        let monthGames = byMonth.get(month);
        if (!monthGames) {
            monthGames = [];
            byMonth.set(month, monthGames);
        }
        monthGames.push({ ...game, month });
    }

    const archiveFiles = await Promise.all(
        Array.from(byMonth.entries(), async ([month, monthGames]) => {
            const archiveFile = monthlyArchiveFile(archiveDir, month);
            await mkdir(dirname(archiveFile), { recursive: true });
            const { games: existing, rawText: existingRaw } = await readGamesWithRaw(archiveFile);
            const merged = mergeMonthlyGames(existing, monthGames);
            await writeJsonIfChanged(archiveFile, merged, existingRaw);
            return archiveFile;
        }),
    );

    return archiveFiles.sort();
}

async function readGamesWithRaw(
    path: string,
): Promise<{ games: MonthlyArcadeGame[]; rawText: string | null }> {
    try {
        const rawText = await readFile(path, 'utf8');
        const decoded = JSON.parse(rawText) as unknown;
        const games = Array.isArray(decoded)
            ? decoded.filter((game): game is MonthlyArcadeGame => Boolean(game && typeof game === 'object'))
            : [];
        return { games, rawText };
    } catch (error) {
        if (isMissingFile(error)) return { games: [], rawText: null };
        throw error;
    }
}

async function writeJsonIfChanged(path: string, value: unknown, existingRaw: string | null) {
    const nextText = `${JSON.stringify(value, null, 2)}\n`;
    if (existingRaw !== null && existingRaw.replace(/\r\n/g, '\n') === nextText) return;
    await writeFile(path, nextText, 'utf8');
}

type GameIndex = {
    byId: Map<string, number>;
    byName: Map<string, Set<number>>;
};

function buildGameIndex(games: readonly MonthlyArcadeGame[]): GameIndex {
    const index: GameIndex = {
        byId: new Map(),
        byName: new Map(),
    };
    for (let position = 0; position < games.length; position += 1) {
        registerGameInIndex(index, games[position], position);
    }
    return index;
}

function registerGameInIndex(index: GameIndex, game: MonthlyArcadeGame, position: number) {
    const id = gameId(game);
    if (id && !index.byId.has(id)) {
        index.byId.set(id, position);
    }
    for (const name of gameNames(game)) {
        const positions = index.byName.get(name) ?? new Set<number>();
        positions.add(position);
        index.byName.set(name, positions);
    }
}

function findMatchingGameIndex(
    index: GameIndex,
    game: MonthlyArcadeGame,
    candidates: readonly MonthlyArcadeGame[],
): number {
    const id = gameId(game);
    if (id) {
        const idMatch = index.byId.get(id);
        if (idMatch !== undefined) return idMatch;
    }
    // A title can recur in a new month or season. Never inherit an old
    // deadline or game ID from a title-only match across these boundaries.
    const month = arcadeMonthKey(game);
    if (!month) return -1;
    for (const name of gameNames(game)) {
        for (const position of index.byName.get(name) ?? []) {
            const candidate = candidates[position];
            const candidateId = gameId(candidate);
            if (id && candidateId && id !== candidateId) continue;
            if (arcadeMonthKey(candidate) === month) return position;
        }
    }
    return -1;
}

function gameId(game: MonthlyArcadeGame): string | null {
    return game.joinUrl?.match(/\/games\/(\d+)/)?.[1] ?? null;
}

function gameNames(game: MonthlyArcadeGame): string[] {
    return [...new Set([
        normalize(game.title),
        ...(game.aliases ?? []).map(normalize),
        game.rawTitle ? normalize(game.rawTitle) : '',
    ].filter(Boolean))];
}

function mergeLatestGame(
    existing: MonthlyArcadeGame,
    incoming: MonthlyArcadeGame,
): MonthlyArcadeGame {
    const detailUnavailable =
        incoming.deadline === null
        && incoming.description === null
        && incoming.spotsRemaining === null;
    const deadline = incoming.deadline ?? existing.deadline ?? null;
    const description = incoming.description ?? existing.description ?? null;
    const title =
        detailUnavailable
        && existing.deadline
        && normalize(existing.title) !== normalize(incoming.title)
            ? existing.title
            : incoming.title;
    const merged: MonthlyArcadeGame = {
        ...incoming,
        title,
        deadline,
        description,
    };
    const month =
        incoming.month
        ?? arcadeMonthKey(merged)
        ?? existing.month
        ?? arcadeMonthKey(existing);

    return month ? { ...merged, month } : merged;
}

function mergeGame(existing: MonthlyArcadeGame, incoming: MonthlyArcadeGame): MonthlyArcadeGame {
    const next = { ...existing, ...incoming };

    for (const key of Object.keys(existing) as Array<keyof MonthlyArcadeGame>) {
        const incomingValue = incoming[key];
        if (incomingValue === null || incomingValue === undefined || incomingValue === '') {
            (next as Record<string, unknown>)[key] = existing[key];
        }
    }

    const aliases = [...new Set([...(existing.aliases ?? []), ...(incoming.aliases ?? [])])];
    if (aliases.length > 0 || existing.aliases !== undefined || incoming.aliases !== undefined) {
        next.aliases = aliases;
    }

    const month = incoming.month ?? existing.month ?? arcadeMonthKey(incoming) ?? arcadeMonthKey(existing);
    if (month !== null && month !== undefined) {
        next.month = month;
    }

    if (incoming.group !== undefined || existing.group !== undefined) {
        next.group = incoming.group ?? existing.group ?? null;
    }

    if (incoming.reconstructed !== undefined || existing.reconstructed !== undefined) {
        next.reconstructed =
            existing.reconstructed === false || incoming.reconstructed === false
                ? false
                : (incoming.reconstructed ?? existing.reconstructed ?? false);
    }

    if (incoming.source !== undefined || existing.source !== undefined) {
        // Preserve live crawl attribution when a historical game_over card later matches an active crawl.
        next.source =
            existing.reconstructed === false && incoming.reconstructed === true
                ? (existing.source ?? incoming.source ?? null)
                : (incoming.source ?? existing.source ?? null);
    }

    if (incoming.sourceUrl !== undefined || existing.sourceUrl !== undefined) {
        next.sourceUrl = incoming.sourceUrl ?? existing.sourceUrl ?? null;
    }

    if (incoming.status !== undefined || existing.status !== undefined) {
        next.status = incoming.status ?? existing.status ?? null;
    }

    return next;
}

function normalize(value: string): string {
    return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ');
}

function isMissingFile(error: unknown): boolean {
    return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
