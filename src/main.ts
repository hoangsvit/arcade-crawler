import 'dotenv/config';

import { PlaywrightCrawler, sleep } from 'crawlee';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Page } from 'playwright';
import {
    applicationDefault,
    cert,
    getApp,
    getApps,
    initializeApp,
} from 'firebase-admin/app';
import { getRemoteConfig } from 'firebase-admin/remote-config';
import {
    cleanText,
    extractGameDetails,
    extractHistoricalMonthlyGames,
    extractMonthlyGames,
    extractTierSpots,
    TIER_POINTS_SELECTOR,
    type MonthlyArcadeGame,
} from './arcade-extractors.js';
import { persistMilestoneHistory } from './milestone-history.js';
import { isLegacyTierCollectionOpen, LEGACY_TIER_SEASON_ID } from './tier-season.js';
import {
    MONTHLY_GAMES_ARCHIVE_DIR,
    persistMonthlyGameArchives,
    persistMonthlyGames,
} from './monthly-games-archive.js';

const START_URL = 'https://go.skills.google/arcade';
const SELECTOR_TIMEOUT_MS = 90_000;
const SECONDARY_EXTRACTION_GRACE_MS = 5_000;
const GAME_DETAIL_TIMEOUT_MS = 15_000;
const GAME_DETAIL_CONCURRENCY = 3;
const REMOTE_CONFIG_PARAMETER_KEY =
    process.env.FIREBASE_REMOTE_CONFIG_KEY ?? 'arcade_milestones';
const SHOULD_PUBLISH_REMOTE_CONFIG =
    process.env.PUBLISH_REMOTE_CONFIG?.toLowerCase() === 'true';
const MILESTONES_FILE = 'data/arcade_milestones.json';
const MONTHLY_GAMES_FILE = 'data/arcade_monthly_games.json';
const BLOCKED_MAIN_RESOURCE_TYPES = new Set(['media', 'font']);
const BLOCKED_DETAIL_RESOURCE_TYPES = new Set(['image', 'media', 'font']);
const routedPages = new WeakSet<Page>();

async function blockResourceTypes(page: Page, blockedTypes: ReadonlySet<string>) {
    if (routedPages.has(page)) return;
    routedPages.add(page);
    await page.route('**/*', (route) => {
        const action = blockedTypes.has(route.request().resourceType())
            ? route.abort()
            : route.continue();
        return action.catch(() => {});
    });
}

function isFrameDetachedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return (
        message.includes('Frame was detached')
        || message.includes('Frame has been detached')
        || message.includes('Execution context was destroyed')
        || message.includes('Cannot find context with specified id')
    );
}

const TIERS = [
    { points: 50, league: 'Arcade Trooper', slots: 6000 },
    { points: 75, league: 'Arcade Ranger', slots: 4000 },
    { points: 95, league: 'Arcade Champion', slots: 3000 },
    { points: 120, league: 'Arcade Legend', slots: 2500 },
] as const;

function initializeFirebase() {
    if (getApps().length > 0) return getApp();

    const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
    let rawServiceAccount:
        | {
            project_id?: string;
            client_email?: string;
            private_key?: string;
        }
        | undefined;
    if (serviceAccountJson) {
        try {
            rawServiceAccount = JSON.parse(serviceAccountJson) as {
                project_id?: string;
                client_email?: string;
                private_key?: string;
            };
        } catch (error) {
            throw new Error(
                `FIREBASE_SERVICE_ACCOUNT_JSON không phải JSON hợp lệ: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        if (
            !rawServiceAccount?.project_id
            || !rawServiceAccount?.client_email
            || !rawServiceAccount?.private_key
        ) {
            throw new Error(
                'FIREBASE_SERVICE_ACCOUNT_JSON thiếu project_id, client_email hoặc private_key.',
            );
        }
    }
    const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || rawServiceAccount?.project_id;

    return initializeApp({
        credential: rawServiceAccount
            ? cert({
                projectId: rawServiceAccount.project_id!,
                clientEmail: rawServiceAccount.client_email!,
                privateKey: rawServiceAccount.private_key!.replace(/\\n/g, '\n'),
            })
            : applicationDefault(),
        ...(projectId ? { projectId } : {}),
    });
}

async function publishToRemoteConfig(data: unknown) {
    const app = initializeFirebase();
    const remoteConfig = getRemoteConfig(app);
    const template = await remoteConfig.getTemplate();
    const nextValue = JSON.stringify(data);
    const currentDefaultValue = template.parameters[REMOTE_CONFIG_PARAMETER_KEY]?.defaultValue;
    const currentValue =
        currentDefaultValue && 'value' in currentDefaultValue
            ? currentDefaultValue.value
            : undefined;

    if (currentValue === nextValue) {
        return {
            changed: false,
            projectId: app.options.projectId,
            version: template.version?.versionNumber,
        };
    }

    template.parameters[REMOTE_CONFIG_PARAMETER_KEY] = {
        defaultValue: { value: nextValue },
        description: 'Google Cloud Skills Boost Arcade prize tiers',
        valueType: 'JSON',
    };
    template.version = {
        description: `Update ${REMOTE_CONFIG_PARAMETER_KEY} from Arcade crawler`,
    };

    const publishedTemplate = await remoteConfig.publishTemplate(template);
    return {
        changed: true,
        projectId: app.options.projectId,
        version: publishedTemplate.version?.versionNumber,
    };
}

let lastCrawlError: unknown;

const crawler = new PlaywrightCrawler({
    maxRequestRetries: 3,
    maxRequestsPerCrawl: 1,
    navigationTimeoutSecs: 60,
    requestHandlerTimeoutSecs: 180,
    saveResponseCookies: false,
    preNavigationHooks: [
        async ({ request, session, page, gotoOptions }) => {
            if (request.retryCount > 0) {
                session?.retire();
                await sleep(request.retryCount * 3_000);
            }

            await blockResourceTypes(page, BLOCKED_MAIN_RESOURCE_TYPES);
            gotoOptions.waitUntil = 'domcontentloaded';
            gotoOptions.timeout = 60_000;
        },
    ],
    errorHandler: async ({ request, session, log }, error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (
            message.includes('ERR_EMPTY_RESPONSE')
            || message.includes('ERR_CONNECTION_RESET')
            || message.includes('ERR_TIMED_OUT')
        ) {
            session?.retire();
        }

        log.warning('Arcade request failed; Crawlee will retry.', {
            url: request.url,
            retryCount: request.retryCount,
            error: message,
        });
    },
    failedRequestHandler: async ({ request, log }, error) => {
        lastCrawlError = error;
        log.error('Arcade request failed permanently.', {
            url: request.url,
            error: error instanceof Error ? error.message : String(error),
        });
    },
    async requestHandler({ request, page, log, pushData }) {
        const timeoutAt = Date.now() + SELECTOR_TIMEOUT_MS;
        const collectTiers = isLegacyTierCollectionOpen(
            new Date(),
            process.env.ARCADE_2026_TIER_COLLECTION_END?.trim() || undefined,
        );
        let matchingFrameUrl: string | undefined;
        let spotsLeft: Array<number | null> | undefined;
        let lastPartialSpots: Array<number | null> | undefined;
        let spotsResolvedAt: number | undefined;
        let monthlyGames: MonthlyArcadeGame[] = [];
        let monthlyCandidateCount = 0;
        let monthlySkippedCount = 0;
        let monthlyCandidateSeenAt: number | undefined;
        let historicalGames: MonthlyArcadeGame[] = [];
        let historicalCandidateCount = 0;
        let historicalSkippedCount = 0;

        while (Date.now() < timeoutAt) {
            const now = Date.now();
            for (const frame of page.frames()) {
                if (frame.isDetached()) continue;

                try {
                    if (collectTiers && !spotsLeft) {
                        const values = await extractTierSpots(frame);
                        if (values.length > 0) {
                            lastPartialSpots = values;
                            if (values.length === TIERS.length && values.every((value) => value !== null)) {
                                matchingFrameUrl = frame.url();
                                spotsLeft = values;
                                spotsResolvedAt = now;
                            }
                        }
                    }

                    if (monthlyGames.length === 0) {
                        const extracted = await extractMonthlyGames(frame);
                        if (extracted.candidateCount > 0) {
                            monthlyCandidateCount = Math.max(monthlyCandidateCount, extracted.candidateCount);
                            monthlySkippedCount = extracted.skippedCount;
                            if (extracted.games.length > 0) {
                                monthlyGames.push(...extracted.games);
                            } else {
                                monthlyCandidateSeenAt ??= now;
                            }
                        }
                    }

                    if (historicalGames.length === 0 && historicalCandidateCount === 0) {
                        const historical = await extractHistoricalMonthlyGames(frame);
                        if (historical.candidateCount > 0) {
                            historicalCandidateCount += historical.candidateCount;
                            historicalSkippedCount += historical.skippedCount;
                            historicalGames.push(...historical.games);
                        }
                    }
                } catch (error) {
                    if (isFrameDetachedError(error)) {
                        continue;
                    }
                    throw error;
                }
            }

            const hasCompleteTiers = !collectTiers || Boolean(spotsLeft);
            const hasMonthlyOrTimedOutGrace =
                monthlyGames.length > 0
                || (monthlyCandidateSeenAt !== undefined
                    && Date.now() - monthlyCandidateSeenAt >= SECONDARY_EXTRACTION_GRACE_MS);
            const hasHistoricalOrTimedOutGrace =
                historicalGames.length > 0
                || (spotsResolvedAt !== undefined
                    && Date.now() - spotsResolvedAt >= SECONDARY_EXTRACTION_GRACE_MS)
                || (!collectTiers && Date.now() >= timeoutAt - SELECTOR_TIMEOUT_MS + SECONDARY_EXTRACTION_GRACE_MS);

            if (hasCompleteTiers && hasMonthlyOrTimedOutGrace && hasHistoricalOrTimedOutGrace) {
                break;
            }

            await sleep(1_000);
        }

        if (collectTiers && !spotsLeft && !lastPartialSpots) {
            await mkdir('storage', { recursive: true });
            const title = await page.title();
            const bodyText = cleanText(await page.locator('body').textContent()).slice(0, 2_000);
            await page.screenshot({
                path: 'storage/arcade-selector-not-found.png',
                fullPage: true,
            });

            log.warning(
                `Không tìm thấy ${TIER_POINTS_SELECTOR}. `
                + `URL: ${page.url()}; title: ${title}; body: ${bodyText}; `
                + 'screenshot: storage/arcade-selector-not-found.png',
            );
        }
        if (collectTiers && !spotsLeft && lastPartialSpots) {
            log.warning(`Dữ liệu tier không hợp lệ: ${JSON.stringify(lastPartialSpots)}`);
        }

        if (collectTiers && !spotsLeft && monthlyGames.length === 0 && historicalGames.length === 0) {
            throw new Error('No valid Arcade tiers or game records could be extracted.');
        }

        monthlyGames = Array.from(
            new Map(monthlyGames.map((game) => [
                `${game.title}|${game.accessCode ?? ''}`,
                game,
            ])).values(),
        );
        historicalGames = Array.from(
            new Map(historicalGames.map((game) => [
                `${game.month ?? ''}|${game.title}|${game.joinUrl ?? ''}`,
                game,
            ])).values(),
        );

        // Never write invalid or unrecognized tier data to the legacy 2026 feed.
        // Monthly/historical game extraction still runs during a season gap.
        const validSpots = collectTiers && spotsLeft?.every((value, index) =>
            value !== null && Number.isSafeInteger(value) && value >= 0 && value <= TIERS[index].slots)
            ? spotsLeft
            : undefined;
        const milestones = validSpots
            ? TIERS.map((tier, index) => ({ ...tier, spotsLeft: validSpots[index] as number }))
            : [];

        await mkdir('data', { recursive: true });
        const milestoneHistory = milestones.length > 0
            ? await persistMilestoneHistory(milestones)
            : undefined;
        if (milestoneHistory) {
            await writeFile(MILESTONES_FILE, `${JSON.stringify(milestones, null, 2)}\n`, 'utf8');
        }

        const publishedTemplate = SHOULD_PUBLISH_REMOTE_CONFIG && milestones.length > 0
            ? await publishToRemoteConfig(milestones)
            : undefined;
        if (!milestoneHistory) {
            log.warning('2026 tier feed preserved; no new tier snapshot was published.', {
                seasonId: LEGACY_TIER_SEASON_ID,
                reason: collectTiers ? 'tiers_unavailable_or_invalid' : 'collection_window_closed',
            });
        }

        await writeFile('data/arcade_tier_feed_status.json', `${JSON.stringify({
            seasonId: LEGACY_TIER_SEASON_ID,
            status: milestoneHistory ? 'updated' : collectTiers ? 'unavailable' : 'collection_closed',
            observedAt: new Date().toISOString(),
        }, null, 2)}\n`, 'utf8');

        let monthlyDetailFailedCount = 0;
        const archiveFiles = new Set<string>();

        // Historical cards are append-only source data. Persist them first, then let
        // richer current-month entries update the same archive record where possible.
        for (const file of await persistMonthlyGameArchives(
            historicalGames,
            MONTHLY_GAMES_ARCHIVE_DIR,
        )) {
            archiveFiles.add(file);
        }

        if (monthlyGames.length > 0) {
            const context = page.context();
            const workerCount = Math.min(GAME_DETAIL_CONCURRENCY, monthlyGames.length);
            let nextIndex = 0;

            const workers = Array.from({ length: workerCount }, async () => {
                const detailPage = await context.newPage();
                try {
                    await blockResourceTypes(detailPage, BLOCKED_DETAIL_RESOURCE_TYPES);

                    while (nextIndex < monthlyGames.length) {
                        const index = nextIndex;
                        nextIndex += 1;
                        const game = monthlyGames[index];

                        if (!game.joinUrl) {
                            monthlyDetailFailedCount += 1;
                            continue;
                        }

                        try {
                            await detailPage.goto(game.joinUrl, {
                                waitUntil: 'domcontentloaded',
                                timeout: GAME_DETAIL_TIMEOUT_MS,
                            });

                            const details = await extractGameDetails(detailPage);
                            monthlyGames[index] = {
                                ...game,
                                title: details.title ?? game.title,
                                deadline: details.deadline ?? game.deadline,
                                description: details.description ?? game.description,
                                spotsRemaining: details.spotsRemaining,
                            };
                        } catch (error) {
                            monthlyDetailFailedCount += 1;
                            log.warning('Arcade game detail enrichment failed; keeping card data.', {
                                joinUrl: game.joinUrl,
                                error: error instanceof Error ? error.message : String(error),
                            });
                        }
                    }
                } finally {
                    await detailPage.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
                    await detailPage.close();
                }
            });

            await Promise.all(workers);

            for (const file of await persistMonthlyGames(
                monthlyGames,
                MONTHLY_GAMES_FILE,
                MONTHLY_GAMES_ARCHIVE_DIR,
            )) {
                archiveFiles.add(file);
            }
        } else {
            log.warning(
                'Monthly Arcade games were not extracted; keeping the previous monthly data file.',
                {
                    candidateCount: monthlyCandidateCount,
                    skippedCount: monthlySkippedCount,
                },
            );
        }

        if (historicalGames.length === 0) {
            log.warning('Historical Arcade game cards were not extracted; existing archives are unchanged.', {
                candidateCount: historicalCandidateCount,
                skippedCount: historicalSkippedCount,
            });
        }

        const monthlyArchiveFiles = [...archiveFiles].sort();

        await pushData({
            url: request.loadedUrl,
            frameUrl: matchingFrameUrl,
            milestones,
            tierSeasonId: LEGACY_TIER_SEASON_ID,
            tierSnapshotStatus: milestoneHistory ? 'updated' : collectTiers ? 'unavailable' : 'collection_closed',
            monthlyGames,
            historicalGames,
            monthlyExtraction: {
                found: monthlyGames.length > 0,
                candidateCount: monthlyCandidateCount,
                skippedCount: monthlySkippedCount,
                detailFailedCount: monthlyDetailFailedCount,
            },
            historicalExtraction: {
                found: historicalGames.length > 0,
                candidateCount: historicalCandidateCount,
                skippedCount: historicalSkippedCount,
            },
            files: {
                milestones: MILESTONES_FILE,
                milestoneHistory: milestoneHistory?.latestFile ?? null,
                milestoneHistoryArchive: milestoneHistory?.archiveFile ?? null,
                monthlyGames: monthlyGames.length > 0 ? MONTHLY_GAMES_FILE : null,
                monthlyGameArchives: monthlyArchiveFiles,
            },
            remoteConfig: {
                published: Boolean(publishedTemplate),
                changed: publishedTemplate?.changed ?? false,
                projectId: publishedTemplate?.projectId,
                parameterKey: REMOTE_CONFIG_PARAMETER_KEY,
                version: publishedTemplate?.version,
            },
        });

        log.info('Arcade data collected.', {
            url: request.loadedUrl,
            milestoneCount: milestones.length,
            milestoneHistoryChanged: milestoneHistory?.changed ?? false,
            milestoneHistorySamples: milestoneHistory?.snapshotCount ?? 0,
            monthlyGameCount: monthlyGames.length,
            historicalGameCount: historicalGames.length,
            monthlyArchiveCount: monthlyArchiveFiles.length,
            monthlyCandidateCount,
            monthlySkippedCount,
            monthlyDetailFailedCount,
            historicalCandidateCount,
            historicalSkippedCount,
            published: Boolean(publishedTemplate),
            changed: publishedTemplate?.changed ?? false,
        });
    },
});

const stats = await crawler.run([
    {
        url: START_URL,
        uniqueKey: `arcade-data-${Date.now()}`,
    },
]);

if (stats.requestsFailed > 0 || stats.requestsSucceeded === 0) {
    throw lastCrawlError instanceof Error
        ? lastCrawlError
        : new Error(
            `Arcade crawl failed (succeeded: ${stats.requestsSucceeded}, failed: ${stats.requestsFailed}).`,
        );
}
