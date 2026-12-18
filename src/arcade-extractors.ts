import type { Frame, Page } from 'playwright';

export const TIER_POINTS_SELECTOR = '.tier-points';
// Regular monthly games use .shuffle-item, while featured/special games are
// rendered as .card.scrollBox inside #game-shuffle-container (October 2026).
// Scope the extra selector to game links so promotional cards are excluded.
export const MONTHLY_CARD_SELECTOR = '.shuffle-item, #game-shuffle-container .card.scrollBox:has(a[href*="/games/"])';
export const GAME_TITLE_SELECTOR = '#jump-content .game__title h1';
export const GAME_DETAILS_SELECTOR = '#jump-content .game__details';
export const GAME_DESCRIPTION_SELECTOR = '#jump-content .game__details p:not(.ql-title-medium)';
export const GAME_DATETIME_SELECTOR = '#jump-content .game__details ql-datetime[millisecondssinceepoch]';
export const ARCADE_TIME_ZONE = 'Asia/Kolkata';
export const OFFICIAL_ARCADE_SOURCE_URL = 'https://go.skills.google/arcade';

export type MonthlyArcadeGame = {
    title: string;
    imageUrl: string | null;
    accessCode: string | null;
    deadline: string | null;
    deadlineTimeZone: typeof ARCADE_TIME_ZONE;
    description: string | null;
    points: number | null;
    joinUrl: string | null;
    spotsRemaining: number | null;
    month?: string | null;
    rawTitle?: string | null;
    aliases?: string[];
    group?: string | null;
    source?: string | null;
    sourceUrl?: string | null;
    status?: string | null;
    reconstructed?: boolean;
};

export type ArcadeGameDetails = {
    title: string | null;
    spotsRemaining: number | null;
    deadline: string | null;
    description: string | null;
};

type RawMonthlyCard = {
    title: string;
    text: string;
    joinUrl: string | null;
    imageUrl: string | null;
};

type RawGameDetails = {
    title: string;
    detailsText: string;
    description: string;
    rawDeadline: string | null;
};

type HistoricalArcadeCard = {
    month: string | null;
    rawTitle: string;
    imageUrl: string | null;
    joinUrl: string | null;
    points: number | null;
};

export function cleanText(value: string | null | undefined): string {
    return (value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeUrl(value: string | null, baseUrl: string): string | null {
    if (!value) return null;
    try {
        const url = new URL(value, baseUrl);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
    } catch {
        return null;
    }
}

export function normalizeGameJoinUrl(value: string | null, baseUrl: string): string | null {
    if (!value) return null;

    try {
        const url = new URL(value, baseUrl);
        const gameMatch = url.pathname.match(/^\/games\/(\d+)\/?$/);
        if (!gameMatch || url.hostname !== 'www.skills.google') return null;

        return `https://www.skills.google/games/${gameMatch[1]}?utm_source=hoangsvit`;
    } catch {
        return null;
    }
}

export async function extractTierSpots(frame: Frame): Promise<Array<number | null>> {
    const texts = await frame.locator(TIER_POINTS_SELECTOR).allTextContents();
    return texts.map((text) => {
        const firstNumber = cleanText(text).match(/\d[\d,]*/)?.[0];
        return firstNumber ? Number(firstNumber.replace(/,/g, '')) : null;
    });
}

export async function extractMonthlyGames(frame: Frame) {
    // Use a raw browser-side script instead of a TS callback so tsx/esbuild
    // never injects helper symbols (e.g. __name) inside the browser context.
    const script = `(() => {
        const selector = ${JSON.stringify(MONTHLY_CARD_SELECTOR)};
        const clean = (value) => (value || '').replace(/\\s+/g, ' ').trim();
        const cards = Array.from(document.querySelectorAll(selector));
        const rawCards = [];

        for (const card of cards) {
            const title = clean(card.querySelector('.card-title')?.textContent);
            const text = clean(card.textContent);
            let joinUrl = null;

            for (const button of card.querySelectorAll('a[href] > button')) {
                if (/^START!?$/i.test(clean(button.textContent))) {
                    joinUrl = button.parentElement?.getAttribute('href') ?? null;
                    break;
                }
            }

            const imageUrl = card.querySelector('img.card-img-top[src], img[src]')?.getAttribute('src') ?? null;
            rawCards.push({ title, text, joinUrl, imageUrl });
        }

        return rawCards;
    })()`;

    const rawCards = await frame.evaluate(script) as RawMonthlyCard[];
    const frameUrl = frame.url();
    const games: MonthlyArcadeGame[] = [];
    let skippedCount = 0;

    for (const card of rawCards) {
        const accessCode = card.text.match(/Access\s*code\s*:\s*([a-z0-9-]+)/i)?.[1] ?? null;
        const pointsMatch = card.text.match(/Arcade\s*points?\s*:\s*(\d+)/i);
        const normalizedJoinUrl = normalizeGameJoinUrl(card.joinUrl, frameUrl);

        if (!card.title || !accessCode || !pointsMatch || !normalizedJoinUrl) {
            if (card.title || accessCode || pointsMatch || card.joinUrl) skippedCount += 1;
            continue;
        }

        const deadline =
            card.text.match(/Deadline\s*:\s*(.*?)(?=Access\s*code|Arcade\s*points?|START!?|$)/i)?.[1]?.trim()
            || null;

        games.push({
            title: card.title,
            imageUrl: normalizeUrl(card.imageUrl, frameUrl),
            accessCode,
            deadline,
            deadlineTimeZone: ARCADE_TIME_ZONE,
            description: null,
            points: Number(pointsMatch[1]),
            joinUrl: normalizedJoinUrl,
            spotsRemaining: null,
            source: 'arcade_active_card',
            sourceUrl: OFFICIAL_ARCADE_SOURCE_URL,
            status: 'active',
            reconstructed: false,
        });
    }

    return { games, candidateCount: rawCards.length, skippedCount };
}

/**
 * Extract the official "Game over" history section. Month comments in that
 * section are treated as the authoritative month boundaries. This lets the
 * crawler reconstruct Jan-Aug data even though the active monthly crawler was
 * introduced later in the year.
 */
export async function extractHistoricalMonthlyGames(frame: Frame, year = 2026) {
    // Use a raw browser-side script instead of a TS callback. tsx/esbuild can add
    // helper symbols (for example __name) to nested functions in evaluate callbacks;
    // those helpers do not exist inside the browser execution context.
    const script = `(() => {
        const targetYear = ${JSON.stringify(year)};
        const container = document.querySelector('.goContainer');
        if (!container) return { cards: [], candidateCount: 0 };

        const months = {
            jan: '01', january: '01',
            feb: '02', february: '02',
            mar: '03', march: '03',
            apr: '04', april: '04',
            may: '05',
            jun: '06', june: '06',
            jul: '07', july: '07',
            aug: '08', august: '08',
            sep: '09', sept: '09', september: '09',
            oct: '10', october: '10',
            nov: '11', november: '11',
            dec: '12', december: '12'
        };
        const monthPattern = /(?:^|[^a-z])(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)(?:$|[^a-z])/i;
        const yearPattern = /(?:^|\\D)(20\\d{2})(?:\\D|$)/;
        const cards = [];
        let currentYear = targetYear;
        let currentMonthNum = '01';
        let candidateCount = 0;

        const clean = (value) => (value || '').replace(/\\s+/g, ' ').trim();
        const applyCommentBoundary = (value) => {
            const normalized = (value || '').toLowerCase();
            const monthMatch = normalized.match(monthPattern);
            if (!monthMatch) return;
            const yearMatch = normalized.match(yearPattern);
            if (yearMatch) currentYear = Number(yearMatch[1]);
            currentMonthNum = months[monthMatch[1].toLowerCase()];
        };
        const walk = (node) => {
            for (const child of Array.from(node.childNodes)) {
                if (child.nodeType === Node.COMMENT_NODE) {
                    applyCommentBoundary(child.nodeValue || '');
                    continue;
                }
                if (!(child instanceof Element)) continue;
                if (child.classList.contains('col-lg-2')) {
                    const titleNode = child.querySelector('p.pt-5');
                    if (titleNode) {
                        candidateCount += 1;
                        const rawTitle = clean(titleNode.textContent);
                        const titleYearMatch = rawTitle.match(yearPattern);
                        if (titleYearMatch) currentYear = Number(titleYearMatch[1]);
                        const paragraphs = Array.from(child.querySelectorAll('p')).map((item) => clean(item.textContent));
                        const pointsText = paragraphs.find((text) => /^Arcade\\s*points?\\s*:/i.test(text)) || '';
                        const pointsMatch = pointsText.match(/^Arcade\\s*points?\\s*:\\s*(\\d+(?:\\.\\d+)?)/i);
                        cards.push({
                            month: currentYear + '-' + currentMonthNum,
                            rawTitle,
                            imageUrl: child.querySelector('img[src]')?.getAttribute('src') || null,
                            joinUrl: child.querySelector('a[href*="/games/"]')?.getAttribute('href') || null,
                            points: pointsMatch ? Number(pointsMatch[1]) : null
                        });
                        continue;
                    }
                }
                walk(child);
            }
        };

        walk(container);
        return { cards, candidateCount };
    })()`;

    const extracted = await frame.evaluate(script) as {
        cards: HistoricalArcadeCard[];
        candidateCount: number;
    };

    const frameUrl = frame.url();
    const games: MonthlyArcadeGame[] = [];
    let skippedCount = 0;

    for (const card of extracted.cards) {
        if (!card.month || !/^\d{4}-\d{2}$/.test(card.month) || card.points === null || !card.rawTitle) {
            skippedCount += 1;
            continue;
        }

        const imageUrl = normalizeUrl(card.imageUrl, frameUrl);
        const title = canonicalHistoricalTitle(card.rawTitle, card.month, imageUrl);
        const aliases = historicalAliases(title, card.rawTitle, card.month);

        games.push({
            title,
            rawTitle: card.rawTitle,
            aliases,
            imageUrl,
            accessCode: null,
            deadline: null,
            deadlineTimeZone: ARCADE_TIME_ZONE,
            description: null,
            points: card.points,
            joinUrl: normalizeGameJoinUrl(card.joinUrl, frameUrl),
            spotsRemaining: null,
            month: card.month,
            group: historicalGroup(title),
            source: 'official_google_skills_arcade_page',
            sourceUrl: OFFICIAL_ARCADE_SOURCE_URL,
            status: 'game_over',
            reconstructed: true,
        });
    }

    return {
        games,
        candidateCount: extracted.candidateCount,
        skippedCount,
    };
}

export async function extractGameDetails(page: Page): Promise<ArcadeGameDetails> {
    const script = `(() => {
        const clean = (value) => (value || '').replace(/\\s+/g, ' ').trim();
        const title = clean(document.querySelector(${JSON.stringify(GAME_TITLE_SELECTOR)})?.textContent);
        const detailsText = clean(document.querySelector(${JSON.stringify(GAME_DETAILS_SELECTOR)})?.textContent);
        const description = clean(document.querySelector(${JSON.stringify(GAME_DESCRIPTION_SELECTOR)})?.textContent);
        const dateTimeNodes = document.querySelectorAll(${JSON.stringify(GAME_DATETIME_SELECTOR)});
        const rawDeadline = dateTimeNodes.length >= 2
            ? dateTimeNodes[1].getAttribute('millisecondssinceepoch')
            : null;
        return { title, detailsText, description, rawDeadline };
    })()`;

    const raw = await page.evaluate(script) as RawGameDetails;
    const spotsMatch = raw.detailsText.match(/([\d,]+)\s+spots?\s+remaining/i);

    let deadline: string | null = null;
    if (raw.rawDeadline) {
        const deadlineMs = Number(raw.rawDeadline);
        if (Number.isFinite(deadlineMs)) {
            // Keep the canonical deadline as an absolute UTC instant for countdowns.
            // Consumers must use ARCADE_TIME_ZONE when rendering the calendar date/time.
            deadline = new Date(deadlineMs).toISOString();
        }
    }

    return {
        title: raw.title || null,
        spotsRemaining: spotsMatch ? Number(spotsMatch[1].replace(/,/g, '')) : null,
        deadline,
        description: raw.description || null,
    };
}

function canonicalHistoricalTitle(rawTitle: string, month: string, imageUrl: string | null): string {
    const normalized = normalizeTitle(rawTitle);
    const image = (imageUrl ?? '').toLowerCase();
    const monthLabel = monthName(month);
    const year = month.slice(0, 4);

    if (month === '2026-06' && image.includes('arcade-spe-jun')) return 'Logic Log';
    if (month === '2026-06' && image.includes('arcade-wmp-june')) return 'Work Meets Play: Cloud Canvas';

    const fixed: Record<string, string> = {
        'arcade work life refresh': 'Work Life Refresh',
        'arcade a cloud that cares': 'Work Meets Play: A Cloud That Cares',
        'arcade journey made easy': 'Work Meets Play: Journeys Made Easy',
        'arcade from foundation to wonders': 'From Foundations To Wonders',
        'arcade skills at the pitch': 'Skills At The Pitch',
        'arcade holi istic infrastrectures': 'Holi-istic Infrastructures',
        'arcade matrics in motion': 'Work Meets Play: Metrics in Motion',
        'arcade skills spawn': 'Works Meet Play: Skills Spawn',
        'arcade expressive efficiency': 'Work Meets Play: Expressive Efficiency',
        'arcade skill up summer': 'Skill Up Summer',
    };
    if (fixed[normalized]) return fixed[normalized];

    if (/^arcade base camp(?: [a-z]+)?(?: \d{4})?$/.test(normalized)) {
        return month === '2026-01'
            ? 'Google Skills Arcade Base Camp January 2026'
            : `Arcade Base Camp ${monthLabel} ${year}`;
    }

    if (normalized === 'arcade certification zone') {
        return month === '2026-01'
            ? 'Google Skills Arcade Certification Zone January 2026'
            : `Arcade Certification Zone ${monthLabel} ${year}`;
    }

    const week = normalized.match(/^week (\d+) january (20\d{2})$/);
    if (week) return `Google Skills Arcade Trivia January ${week[2]} Week ${week[1]}`;

    const sprint = normalized.match(/^sprint (\d+) ([a-z]+) (20\d{2})$/);
    if (sprint) return `Arcade ${monthLabel} ${sprint[3]} Sprint ${sprint[1]}`;

    return cleanText(rawTitle);
}

function historicalAliases(title: string, rawTitle: string, month: string): string[] {
    const aliases = new Set<string>();
    if (normalizeTitle(title) !== normalizeTitle(rawTitle)) aliases.add(cleanText(rawTitle));

    const monthLabel = monthName(month);
    const year = month.slice(0, 4);
    const normalizedTitle = normalizeTitle(title);

    if (normalizedTitle.includes('base camp')) {
        aliases.add(`Arcade Base Camp ${monthLabel}`);
        aliases.add(`Base Camp ${monthLabel}`);
        aliases.add(`Google Skills Arcade Base Camp ${monthLabel} ${year}`);
    }
    if (normalizedTitle.includes('certification zone')) {
        aliases.add('Arcade Certification Zone');
        aliases.add('Certification Zone');
    }

    return [...aliases];
}

function historicalGroup(title: string): string {
    const normalized = normalizeTitle(title);
    if (normalized.includes('work meets play') || normalized.includes('works meet play')) return 'workMeetsPlay';
    if (normalized.includes('base camp')) return 'baseCampBadges';
    if (normalized.includes('certification zone') || normalized === 'skill up summer') return 'certificationBadges';
    if (
        normalized.includes('arcade simulator')
        || normalized === 'work life refresh'
        || normalized === 'from foundations to wonders'
        || normalized === 'skills at the pitch'
        || normalized === 'holi istic infrastructures'
        || normalized === 'arcade safe spaces'
        || normalized === 'safe spaces'
    ) {
        return 'specialBadges';
    }
    if (normalized.includes('trivia') || normalized.includes('sprint ')) return 'triviaBadges';
    return 'levelBadges';
}

function monthName(month: string): string {
    const index = Number(month.slice(5, 7));
    return [
        '', 'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ][index] ?? month;
}

function normalizeTitle(value: string): string {
    return cleanText(value)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
