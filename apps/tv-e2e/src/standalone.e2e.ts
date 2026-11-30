import { expect, test, type Page } from '@playwright/test';
import {
    addSource,
    backend,
    fillTvField,
    nav,
    stalker,
    start,
    xtream,
} from './helpers';
import { tvPorts } from '../ports';

/** Every request the TV sends to the home-server origin. */
function watchBackend(page: Page) {
    const requests: string[] = [];
    page.on('request', (request) => {
        if (request.url().startsWith(backend)) requests.push(request.url());
    });
    return requests;
}

async function playFirstMovie(page: Page) {
    await nav(page, 'Movies');
    await page.locator('.poster-grid .poster-card').first().click();
    await page.getByRole('button', { name: 'Watch now' }).click();
    await expect
        .poll(() =>
            page
                .locator('video')
                .evaluate((video: HTMLVideoElement) => video.currentTime)
        )
        .toBeGreaterThan(0.3);
}

test('without a home server, Xtream connects and plays from the TV itself', async ({
    page,
}) => {
    const viaBackend = watchBackend(page);
    await start(page);
    await expect(page.locator('.backend-connection')).toContainText(
        'Optional: sources connect from this TV without one.'
    );
    const direct = page.waitForRequest((request) =>
        request.url().startsWith(`${xtream}/player_api.php?`)
    );
    await addSource(page, 'xtream', { backend: '' });
    await direct;
    await playFirstMovie(page);
    expect(viaBackend).toEqual([]);
    await page.reload();
    await nav(page, 'Sources');
    await expect(page.locator('.connection-status')).toHaveText(
        'Not using a home server'
    );
    expect(viaBackend).toEqual([]);
});

test('an M3U playlist is downloaded and parsed on the TV without a home server', async ({
    page,
}) => {
    const viaBackend = watchBackend(page);
    await start(page);
    await addSource(page, 'm3u', { backend: '' });
    await nav(page, 'TV');
    await expect(page.locator('.channel').first()).toBeVisible();
    expect(viaBackend).toEqual([]);
});

test('Xtream movies still play when only category names are unavailable', async ({
    page,
}) => {
    await start(page);
    await page.route(`${xtream}/player_api.php?**`, async (route) => {
        if (
            new URL(route.request().url()).searchParams.get('action') !==
            'get_vod_categories'
        )
            return route.fallback();
        await route.fulfill({
            status: 503,
            headers: { 'Access-Control-Allow-Origin': '*' },
        });
    });
    await addSource(page, 'xtream', { backend: '' });
    await nav(page, 'Movies');
    await expect(
        page.getByText(/Movie category names are unavailable/)
    ).toBeVisible();
    await playFirstMovie(page);
});

test('a refused Xtream movie list reports status, transport and time without exposing provider text', async ({
    page,
}) => {
    await start(page);
    await page.route(`${xtream}/player_api.php?**`, async (route) => {
        if (
            new URL(route.request().url()).searchParams.get('action') !==
            'get_vod_streams'
        )
            return route.fallback();
        await route.fulfill({
            status: 403,
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: 'Synthetic private provider detail',
        });
    });
    await addSource(page, 'xtream', { backend: '' });
    await page
        .getByRole('navigation')
        .getByRole('button', { name: 'Movies', exact: true })
        .click();
    await expect(
        page
            .getByText(
                /Xtream movie list \(direct\) failed after \d+s: request status 403/
            )
            .first()
    ).toBeVisible();
    await expect(
        page.getByText('Synthetic private provider detail')
    ).toHaveCount(0);
    await expect(
        page.getByText('No titles in this category.', { exact: false })
    ).toHaveCount(0);
});

test('an unreadable full movie list offers category browsing and playback without a home server', async ({
    page,
}) => {
    await start(page);
    let recoverFull = false;
    let full = 0;
    const scoped: string[] = [];
    const movie = {
        stream_id: 7,
        name: 'Synthetic category movie',
        category_id: '17',
        container_extension: 'webm',
        direct_source: `${xtream}/tv-test-media.webm`,
    };
    await page.route(`${xtream}/player_api.php?**`, async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const options = {
            headers: { 'Access-Control-Allow-Origin': '*' },
        };
        switch (params.get('action')) {
            case 'get_vod_streams': {
                const id = params.get('category_id');
                if (!id) {
                    full++;
                    if (!recoverFull)
                        return route.fulfill({
                            ...options,
                            body: '[{"stream_id":',
                        });
                } else scoped.push(id);
                return route.fulfill({ ...options, json: [movie] });
            }
            case 'get_vod_categories':
                return route.fulfill({
                    ...options,
                    json: [
                        {
                            category_id: '17',
                            category_name: 'Fixture films',
                        },
                    ],
                });
            case 'get_vod_info':
                return route.fulfill({
                    ...options,
                    json: { info: {}, movie_data: movie },
                });
            default:
                return route.fallback();
        }
    });
    await addSource(page, 'xtream', { backend: '' });
    await nav(page, 'Movies');
    await expect(page.getByText(/Choose a movie category/)).toBeVisible();
    const attempts = full;
    expect(scoped).toEqual([]);
    await page.getByRole('combobox', { name: 'Category', exact: true }).click();
    await page
        .getByRole('option', { name: 'Fixture films', exact: true })
        .click();
    const card = page
        .locator('.poster-grid .poster-card')
        .filter({ hasText: movie.name });
    await card.click();
    await page.getByRole('button', { name: 'Watch now' }).click();
    await expect
        .poll(() =>
            page
                .locator('video')
                .evaluate((video) => (video as HTMLVideoElement).currentTime)
        )
        .toBeGreaterThan(0.3);
    expect(scoped).toEqual(['17']);
    expect(full).toBe(attempts);
    await page.keyboard.press('Escape');
    await nav(page, 'Movies');
    await expect(page.getByText(/Choose a movie category/)).toBeVisible();
    recoverFull = true;
    await page
        .getByRole('button', { name: 'Retry loading', exact: true })
        .click();
    await expect(card).toBeVisible();
    await expect(page.getByText(/Choose a movie category/)).toHaveCount(0);
});

test('Stalker explains that this TV needs a home server for MAG portals', async ({
    page,
}) => {
    await start(page);
    await nav(page, 'Sources');
    await page.getByRole('button', { name: 'STALKER', exact: true }).click();
    const form = page.locator('.source-form');
    const address = page.getByLabel('IPTVnator backend URL');
    await expect(form.getByRole('note')).toHaveText(
        'Stalker portals need IPTVnator’s home server on this TV. Enter its address under Home server below, or use Find backend.'
    );
    await fillTvField(address, '');
    await fillTvField(page.getByLabel('Name', { exact: true }), 'Portal');
    await fillTvField(
        page.getByLabel('Provider URL'),
        `${stalker}/server/load.php`
    );
    await fillTvField(page.getByLabel('MAC address'), '00:1a:79:00:00:03');
    await page.getByRole('button', { name: 'Save and connect' }).click();
    await expect(form.getByRole('alert')).toHaveText(
        'Add your home server address under Home server to save a Stalker portal on this TV.'
    );
    await expect(address).toBeFocused();
    await expect(page.locator('.source-row')).toHaveCount(0);
    await page.getByRole('button', { name: 'XTREAM', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveCount(0);
    await expect(form.getByRole('note')).toHaveCount(0);
    await page.getByRole('button', { name: 'STALKER', exact: true }).click();
    await fillTvField(address, backend);
    await expect(form.getByRole('note')).toHaveCount(0);
    await fillTvField(page.getByLabel('Name', { exact: true }), 'Portal');
    await fillTvField(
        page.getByLabel('Provider URL'),
        `${stalker}/server/load.php`
    );
    await fillTvField(page.getByLabel('MAC address'), '00:1a:79:00:00:03');
    await page.getByRole('button', { name: 'Save and connect' }).click();
    await expect(form).toHaveCount(0);
    await expect(page.locator('.loading')).toBeHidden({ timeout: 25000 });
    await expect(page.locator('.error')).toBeHidden();
});

test('stopping the home server moves a saved source to direct requests', async ({
    page,
}) => {
    await start(page);
    await addSource(page, 'xtream');
    await nav(page, 'Settings');
    await page.getByRole('tab', { name: /Connection/ }).click();
    const direct = page.waitForRequest((request) =>
        request.url().startsWith(`${xtream}/player_api.php?`)
    );
    await page
        .getByRole('button', { name: 'Stop using home server', exact: true })
        .click();
    await direct;
    await expect(page.getByLabel('Backend URL')).toHaveValue('');
    await expect(page.locator('[data-focus="backend:find"]')).toBeFocused();
    await expect(
        page.getByRole('button', { name: 'Stop using home server' })
    ).toHaveCount(0);
    const viaBackend = watchBackend(page);
    await playFirstMovie(page);
    expect(viaBackend).toEqual([]);
});

test('a saved portal explains, without retrying, that the home server it used is gone', async ({
    page,
}) => {
    await start(page);
    await addSource(page, 'stalker');
    await nav(page, 'Settings');
    await page.getByRole('tab', { name: /Connection/ }).click();
    await page
        .getByRole('button', { name: 'Stop using home server', exact: true })
        .click();
    await expect(page.getByRole('alert')).toContainText(
        'Stalker portals need IPTVnator’s home server on this TV.'
    );
    // Past the first automatic retry (2 s): only a settings change can help.
    await page.waitForTimeout(2500);
    await expect(
        page.getByRole('status').filter({ hasText: 'Reconnecting in' })
    ).toHaveCount(0);
});

async function installDeviceBridge(page: Page) {
    // The web backend stands in for the webOS JS service: both serve the
    // same provider routes. The stub answers like the Luna bus on a TV.
    await page.addInitScript(
        ({ port }) => {
            class Bridge {
                onservicecallback: (text: string) => void = () => undefined;
                call(uri: string) {
                    const reply = uri.startsWith(
                        'luna://com.iptvnator.tv.prototype.service/'
                    )
                        ? {
                              returnValue: true,
                              protocol: 1,
                              port,
                              token: 'synthetic-device-token',
                          }
                        : { returnValue: true };
                    setTimeout(() =>
                        this.onservicecallback(JSON.stringify(reply))
                    );
                }
                cancel() {
                    /* Subscription closed. */
                }
            }
            (
                window as unknown as { PalmServiceBridge: unknown }
            ).PalmServiceBridge = Bridge;
        },
        { port: tvPorts.backend }
    );
}

test('Back from a streaming movie preview restores the selected card without downloading the list again', async ({
    page,
}) => {
    await installDeviceBridge(page);
    let lists = 0;
    let browse = false;
    await page.exposeFunction('movieListRequested', () => {
        if (browse) lists++;
        return browse;
    });
    await page.addInitScript(() => {
        const fetchProvider = window.fetch.bind(window);
        window.fetch = async (input, init) => {
            const url = new URL(
                input instanceof Request ? input.url : String(input),
                location.href
            );
            if (
                url.pathname !== '/xtream' ||
                url.searchParams.get('action') !== 'get_vod_streams'
            )
                return fetchProvider(input, init);
            // Home preloads movies too. Leave its cache empty before opening Movies.
            if (
                !(await (
                    window as unknown as {
                        movieListRequested(): Promise<boolean>;
                    }
                ).movieListRequested())
            )
                return Response.json({ status: 503 });
            return new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(
                            new TextEncoder().encode(
                                '[{"stream_id":7,"name":"First fixture"},{"stream_id":8,"name":"Second fixture"}'
                            )
                        );
                    },
                }),
                {
                    headers: {
                        'Content-Type': 'application/vnd.iptvnator.movies+json',
                    },
                }
            );
        };
    });
    await start(page);
    await addSource(page, 'xtream', { backend: '' });
    browse = true;
    await nav(page, 'Movies');
    const card = page.getByRole('button', { name: /Second fixture/ });
    await expect(card).toBeVisible();
    const before = lists;
    await card.click();
    await page.locator('[data-focus="detail-back"]').click();
    await expect(
        page.getByText('Partial movie list.', { exact: false })
    ).toBeVisible();
    await expect(card).toBeFocused();
    expect(lists).toBe(before);
    await page.getByRole('button', { name: 'Retry movie list' }).click();
    await expect.poll(() => lists).toBeGreaterThan(before);
});

test('a device provider service found over Luna carries Stalker without a home server', async ({
    page,
}) => {
    await installDeviceBridge(page);
    const tokens: (string | undefined)[] = [];
    page.on('request', (request) => {
        if (request.url().startsWith(`${backend}/stalker?`))
            tokens.push(request.headers()['authorization']);
    });
    await start(page);
    await expect(page.locator('.backend-connection')).not.toContainText(
        'Stalker portals need a home server'
    );
    await addSource(page, 'stalker', { backend: '' });
    await nav(page, 'TV');
    await expect(page.locator('.channel').first()).toBeVisible();
    expect(tokens.length).toBeGreaterThan(0);
    expect(new Set(tokens)).toEqual(new Set(['Bearer synthetic-device-token']));
});
