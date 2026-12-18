import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import {
    ARCADE_TIME_ZONE,
    extractGameDetails,
    extractMonthlyGames,
    extractTierSpots,
    type MonthlyArcadeGame,
} from '../src/arcade-extractors.js';
import {
    arcadeMonthKey,
    mergeMonthlyGames,
    persistMonthlyGameArchives,
    persistMonthlyGames,
} from '../src/monthly-games-archive.js';

let sharedBrowser: Browser | undefined;

after(async () => {
    await sharedBrowser?.close();
    sharedBrowser = undefined;
});

async function withPage(html: string, run: (page: Page) => Promise<void>) {
    sharedBrowser ??= await chromium.launch({ headless: true });
    const context = await sharedBrowser.newContext();
    try {
        const page = await context.newPage();
        await page.setContent(html);
        await run(page);
    } finally {
        await context.close();
    }
}

const tierHtml = `
    <div class="tier-points">4,052 / 6000 spots left</div>
    <div class="tier-points">3413 / 4000 spots left</div>
    <div class="tier-points">2,765 / 3000 spots left</div>
    <div class="tier-points">2496 / 2500 spots left</div>
`;

function monthlyCard(options: {
    title: string;
    code: string;
    points?: number;
    gameId: number;
    image: string;
    wide?: boolean;
}) {
    return `
        <div class="${options.wide ? 'dark-back pt-4 py-3 ' : 'col-md-3 mb-3 '}shuffle-item">
            <div class="${options.wide ? 'container' : ''}">
                <h3 class="card-title">${options.title}</h3>
                <a href="https://www.skills.google/games/${options.gameId}">
                    <img class="card-img-top" src="${options.image}">
                </a>
                <p><span>Access code:</span> ${options.code}</p>
                <p>Arcade points: ${options.points ?? 1}</p>
                <a href="https://www.skills.google/games/${options.gameId}?utm_source=googleskills&utm_medium=lp&utm_campaign=future-month&foo=bar">
                    <button>START!</button>
                </a>
            </div>
        </div>
    `;
}

function archivedGame(overrides: Partial<MonthlyArcadeGame> = {}): MonthlyArcadeGame {
    return {
        title: 'Pitch Perfect',
        imageUrl: 'https://example.test/pitch.png',
        accessCode: '1q-analysis-5026',
        deadline: '2026-09-30T17:29:28.000Z',
        deadlineTimeZone: ARCADE_TIME_ZONE,
        description: 'September game',
        points: 1,
        joinUrl: 'https://www.skills.google/games/7446?utm_source=hoangsvit',
        spotsRemaining: 4557,
        ...overrides,
    };
}

test('monthly extraction does not depend on month or game names and normalizes join URLs', async () => {
    const futureMonthCards = [
        monthlyCard({
            title: 'Arcade Nebula September 2026',
            code: '1q-nebula-11111',
            gameId: 8101,
            image: 'https://example.test/nebula.png',
        }),
        monthlyCard({
            title: 'Cloud Quest: October Edition',
            code: '1q-cloudquest-22222',
            gameId: 8102,
            image: 'https://example.test/cloudquest.png',
            wide: true,
        }),
        monthlyCard({
            title: 'A Completely New Arcade Name',
            code: '1q-newgame-33333',
            gameId: 8103,
            image: 'https://example.test/newgame.png',
        }),
    ];

    await withPage(`${tierHtml}${futureMonthCards.join('')}`, async (page) => {
        const result = await extractMonthlyGames(page.mainFrame());

        assert.equal(result.candidateCount, 3);
        assert.equal(result.skippedCount, 0);
        assert.deepEqual(
            result.games.map((game) => game.title),
            [
                'Arcade Nebula September 2026',
                'Cloud Quest: October Edition',
                'A Completely New Arcade Name',
            ],
        );
        assert.deepEqual(
            result.games.map((game) => game.accessCode),
            ['1q-nebula-11111', '1q-cloudquest-22222', '1q-newgame-33333'],
        );
        assert.deepEqual(
            result.games.map((game) => game.joinUrl),
            [
                'https://www.skills.google/games/8101?utm_source=hoangsvit',
                'https://www.skills.google/games/8102?utm_source=hoangsvit',
                'https://www.skills.google/games/8103?utm_source=hoangsvit',
            ],
        );
        assert.ok(result.games.every((game) => game.points === 1));
        assert.ok(result.games.every((game) => game.spotsRemaining === null));
        assert.ok(result.games.every((game) => game.description === null));
        assert.ok(result.games.every((game) => game.deadlineTimeZone === ARCADE_TIME_ZONE));
    });
});

test('special Arcade cards outside .shuffle-item are extracted without promotional cards', async () => {
    const regular = monthlyCard({
        title: 'Arcade Base Camp October 2026',
        code: '1q-basecamp-61332',
        gameId: 7499,
        image: 'https://example.test/basecamp-oct.png',
    });
    // Match the Google Sites October markup: the outer cards are scrollBox,
    // not shuffle-item, and START lives in a separate link from the image.
    const specialZone = `
        <div id="game-shuffle-container">
            <div class="dark-back pt-4 py-3"><div class="container">
                <div class="card scrollBox"><div class="row g-0">
                    <div class="col-lg-6"><div class="card-body">
                        <a href="https://www.skills.google/games/7501">
                            <img class="card-img-top specialBadge" src="https://example.test/arcspec-oct.png">
                        </a>
                    </div></div>
                    <div class="col-lg-6 p-5">
                        <h3 class="card-title"> Trick-or-Metric </h3>
                        <p>Banish cloud haunts this Halloween!</p>
                        <p><span>Access code:</span> 1q-spooky-33057</p>
                        <p>Arcade points: 1</p>
                        <a href="https://www.skills.google/games/7501?utm_campaign=special">
                            <button class="btn subsBtn">START!</button>
                        </a>
                    </div>
                </div></div>
            </div></div>
            <div class="dark-back pt-4 py-3"><div class="container">
                <div class="card scrollBox"><div class="row g-0">
                    <div class="col-lg-6"><div class="card-body">
                        <a href="https://www.skills.google/games/7500">
                            <img class="card-img-top specialBadge" src="https://example.test/simul-oct.png">
                        </a>
                    </div></div>
                    <div class="col-lg-6 p-5">
                        <h3 class="card-title"> Arcade Simulator: Site Reliability Engineer </h3>
                        <p>Master SRE in this Arcade Simulator!</p>
                        <p><span>Access code:</span> 1q-reliability-21924</p>
                        <p>Arcade points: 1</p>
                        <a href="https://www.skills.google/games/7500?utm_campaign=special">
                            <button class="btn subsBtn">START!</button>
                        </a>
                    </div>
                </div></div>
            </div></div>
            <div class="card scrollBox">
                <h3 class="card-title">Complete your Skill Badge Journey.</h3>
                <p>Informational content, not a game.</p>
            </div>
        </div>
    `;

    await withPage(`${tierHtml}${regular}${specialZone}`, async (page) => {
        const result = await extractMonthlyGames(page.mainFrame());
        assert.equal(result.candidateCount, 3);
        assert.equal(result.skippedCount, 0);
        assert.deepEqual(
            result.games.map((game) => [game.title, game.accessCode, game.joinUrl]),
            [
                ['Arcade Base Camp October 2026', '1q-basecamp-61332', 'https://www.skills.google/games/7499?utm_source=hoangsvit'],
                ['Trick-or-Metric', '1q-spooky-33057', 'https://www.skills.google/games/7501?utm_source=hoangsvit'],
                ['Arcade Simulator: Site Reliability Engineer', '1q-reliability-21924', 'https://www.skills.google/games/7500?utm_source=hoangsvit'],
            ],
        );
    });
});

test('game detail extraction keeps canonical UTC instant for countdowns', async () => {
    const gameDetailHtml = `
        <div id="jump-content">
            <div class="game__title">
                <p class="ql-title-medium">Game</p>
                <h1 class="ql-display-large">Arcade Base Camp August 2026</h1>
            </div>
            <div class="game__details">
                <p class="ql-title-medium">
                    <ql-datetime millisecondssinceepoch="1785756931000"></ql-datetime>
                    —
                    <ql-datetime millisecondssinceepoch="1788197371000"></ql-datetime>
                    <br>
                    25 days remaining
                    <br>
                    1,472 spots remaining
                </p>
                <p>
                    Welcome to Base Camp, where you’ll develop key Google Cloud skills and earn an exclusive credential.
                </p>
            </div>
        </div>
    `;

    await withPage(gameDetailHtml, async (page) => {
        const details = await extractGameDetails(page);

        assert.deepEqual(details, {
            title: 'Arcade Base Camp August 2026',
            spotsRemaining: 1472,
            deadline: '2026-08-31T17:29:31.000Z',
            description: 'Welcome to Base Camp, where you’ll develop key Google Cloud skills and earn an exclusive credential.',
        });

        const formattedDeadline = new Intl.DateTimeFormat('en-US', {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            timeZone: ARCADE_TIME_ZONE,
        }).format(new Date(details.deadline!));

        assert.equal(formattedDeadline, 'Aug 31, 2026, 10:59 PM');
    });
});

test('tier extraction still succeeds when monthly cards cannot be extracted', async () => {
    const brokenMonthlyCard = `
        <div class="shuffle-item">
            <h3 class="card-title">Future Arcade Game</h3>
            <p>This card intentionally has no access code, points, or START button.</p>
        </div>
    `;

    await withPage(`${tierHtml}${brokenMonthlyCard}`, async (page) => {
        const tierSpots = await extractTierSpots(page.mainFrame());
        const monthly = await extractMonthlyGames(page.mainFrame());

        assert.deepEqual(tierSpots, [4052, 3413, 2765, 2496]);
        assert.equal(monthly.candidateCount, 1);
        assert.equal(monthly.games.length, 0);
        assert.equal(monthly.skippedCount, 1);
    });
});

test('missing game detail data does not affect tier extraction', async () => {
    await withPage(`${tierHtml}<div id="jump-content"></div>`, async (page) => {
        const tierSpots = await extractTierSpots(page.mainFrame());
        const details = await extractGameDetails(page);

        assert.deepEqual(tierSpots, [4052, 3413, 2765, 2496]);
        assert.deepEqual(details, {
            title: null,
            spotsRemaining: null,
            deadline: null,
            description: null,
        });
    });
});

test('monthly archive uses the Arcade deadline timezone instead of the runner timezone', () => {
    // 17:29 UTC is already October 1 in Vietnam, but still September 30 in the
    // Arcade program timezone. The archive must therefore remain 2026-09.
    assert.equal(arcadeMonthKey(archivedGame()), '2026-09');
});

test('monthly archive preserves games that disappear from a later crawl', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arcade-monthly-'));
    const latestFile = join(root, 'arcade_monthly_games.json');
    const archiveDir = join(root, 'history');

    try {
        const first = archivedGame();
        const second = archivedGame({
            title: 'Arcade Base Camp September 2026',
            accessCode: '1q-basecamp-09304',
            joinUrl: 'https://www.skills.google/games/7444?utm_source=hoangsvit',
        });

        await persistMonthlyGames([first, second], latestFile, archiveDir);
        await persistMonthlyGames([
            archivedGame({ spotsRemaining: 4000 }),
        ], latestFile, archiveDir);

        const archive = JSON.parse(
            await readFile(join(archiveDir, '2026', '09.json'), 'utf8'),
        ) as MonthlyArcadeGame[];
        const latest = JSON.parse(await readFile(latestFile, 'utf8')) as MonthlyArcadeGame[];

        assert.equal(archive.length, 2);
        assert.equal(archive.find((game) => game.title === 'Pitch Perfect')?.spotsRemaining, 4000);
        assert.ok(archive.some((game) => game.title === 'Arcade Base Camp September 2026'));
        assert.deepEqual(latest.map((game) => game.title), ['Pitch Perfect']);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('latest monthly snapshot preserves known deadline when detail enrichment regresses to null', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arcade-monthly-latest-'));
    const latestFile = join(root, 'arcade_monthly_games.json');
    const archiveDir = join(root, 'history');

    try {
        const detailed = archivedGame({
            title: 'Arcade Adventure: Modern Cloud Architecture',
            accessCode: '1q-architecture-01381',
            joinUrl: 'https://www.skills.google/games/7441?utm_source=hoangsvit',
            description: 'Detailed September description',
            spotsRemaining: 2085,
        });
        await persistMonthlyGames([detailed], latestFile, archiveDir);

        const cardOnly = archivedGame({
            title: 'Arcade Adventure',
            accessCode: '1q-architecture-01381',
            joinUrl: 'https://www.skills.google/games/7441?utm_source=hoangsvit',
            deadline: null,
            description: null,
            spotsRemaining: null,
        });
        await persistMonthlyGames([cardOnly], latestFile, archiveDir);

        const latest = JSON.parse(await readFile(latestFile, 'utf8')) as MonthlyArcadeGame[];
        assert.equal(latest.length, 1);
        assert.equal(latest[0].title, 'Arcade Adventure: Modern Cloud Architecture');
        assert.equal(latest[0].deadline, '2026-09-30T17:29:28.000Z');
        assert.equal(latest[0].description, 'Detailed September description');
        assert.equal(latest[0].spotsRemaining, null);
        assert.equal(latest[0].month, '2026-09');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('monthly cards missing .card-title, img, or deadline text extract or skip without hanging', async () => {
    const html = `
        <div class="shuffle-item">
            <p>Access code: 1q-notitle-00001</p>
            <p>Arcade points: 1</p>
            <a href="https://www.skills.google/games/9001"><button>START!</button></a>
        </div>
        <div class="shuffle-item">
            <h3 class="card-title">No Image Game</h3>
            <p>Deadline: </p>
            <p>Access code: 1q-noimg-00002</p>
            <p>Arcade points: 2</p>
            <a href="https://www.skills.google/games/9002"><button>START</button></a>
        </div>
    `;

    await withPage(html, async (page) => {
        const result = await extractMonthlyGames(page.mainFrame());

        assert.equal(result.candidateCount, 2);
        assert.equal(result.skippedCount, 1);
        assert.equal(result.games.length, 1);
        assert.equal(result.games[0].title, 'No Image Game');
        assert.equal(result.games[0].imageUrl, null);
        assert.equal(result.games[0].deadline, null);
        assert.equal(result.games[0].points, 2);
        assert.equal(result.games[0].joinUrl, 'https://www.skills.google/games/9002?utm_source=hoangsvit');
    });
});

test('archive merge preserves live crawl attribution when matched by reconstructed game-over card', () => {
    const live = archivedGame({
        title: 'Arcade Base Camp November 2026',
        accessCode: '1q-basecamp-02108',
        deadline: '2026-11-24T18:29:50.000Z',
        joinUrl: 'https://www.skills.google/games/7564?utm_source=hoangsvit',
        source: 'arcade_active_card',
        status: 'active',
        reconstructed: false,
        month: '2026-11',
    });
    const reconstructedGameOver = archivedGame({
        title: 'Arcade Base Camp November 2026',
        rawTitle: 'Arcade Base Camp November',
        aliases: ['Arcade Base Camp November'],
        accessCode: null,
        deadline: null,
        description: null,
        joinUrl: null,
        spotsRemaining: null,
        source: 'official_google_skills_arcade_page',
        status: 'game_over',
        reconstructed: true,
        month: '2026-11',
    });

    const merged = mergeMonthlyGames([live], [reconstructedGameOver]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].reconstructed, false);
    assert.equal(merged[0].source, 'arcade_active_card');
    assert.equal(merged[0].status, 'game_over');
    assert.equal(merged[0].accessCode, '1q-basecamp-02108');
    assert.equal(merged[0].joinUrl, 'https://www.skills.google/games/7564?utm_source=hoangsvit');
});

test('monthly archives skip rewriting unchanged files on disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'arcade-monthly-noop-'));
    try {
        const entry = archivedGame();
        const [archiveFile] = await persistMonthlyGameArchives([entry], root);
        const crlfContent = (await readFile(archiveFile, 'utf8')).replace(/\n/g, '\r\n');
        await writeFile(archiveFile, crlfContent, 'utf8');
        const past = new Date('2026-09-01T00:00:00.000Z');
        await utimes(archiveFile, past, past);
        const beforeStat = await stat(archiveFile);

        await persistMonthlyGameArchives([entry], root);
        const afterStat = await stat(archiveFile);

        assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
