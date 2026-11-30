import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
    createProvider,
    DeviceServiceTransport,
    DirectProviderTransport,
    MovieCategoryBrowseError,
} from '@iptvnator/tv/data-access';
import { XTREAM_MOVIE_STREAM_TYPE } from '@iptvnator/shared/interfaces/provider-gateway';
import type { Catalog, Source } from '@iptvnator/tv/util';

const source: Source = {
    id: 'test',
    name: 'Movies',
    url: 'https://provider.example',
    provider: 'xtream',
    username: 'test',
    password: 'fixture',
};
const encode = new TextEncoder();
function fixture(t: TestContext) {
    let pipe: ReadableStreamDefaultController<Uint8Array>;
    const actions: string[] = [];
    t.mock.method(
        globalThis,
        'fetch',
        async (input: string, init: RequestInit) => {
            const url = new URL(input);
            if (url.pathname === '/provider-targets')
                return Response.json({ targetId: 'fixture' });
            const action = url.searchParams.get('action') ?? '';
            actions.push(
                action + ':' + (url.searchParams.get('category_id') ?? 'all')
            );
            if (action === 'get_vod_categories')
                return Response.json({
                    payload: [{ category_id: '1', category_name: 'Films' }],
                });
            assert.equal(
                new Headers(init.headers).get('accept'),
                XTREAM_MOVIE_STREAM_TYPE
            );
            return new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        pipe = controller;
                    },
                }),
                { headers: { 'Content-Type': XTREAM_MOVIE_STREAM_TYPE } }
            );
        }
    );
    const transport = new DeviceServiceTransport({
        locate: async () => ({
            url: 'http://127.0.0.1:1234',
            token: 'fixture',
        }),
        invalidate: () => undefined,
    });
    const provider = createProvider(source, transport, async () => undefined);
    const write = (value: string) => pipe.enqueue(encode.encode(value));
    return {
        provider,
        actions,
        write,
        bytes: (chunk: Uint8Array) => pipe.enqueue(chunk),
        end: () => pipe.close(),
        cut: () => pipe.error(new TypeError('interrupted')),
    };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const row = (id: number) => ({
    stream_id: id,
    name: `Film ${id}`,
    category_id: '1',
    added: String(id + 1700000000),
});

test('a direct movie reply interrupted after its headers offers a smaller category list', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        const query = new URL(url).searchParams;
        if (query.get('action') === 'get_vod_categories')
            return Response.json([
                { category_id: '1', category_name: 'Films' },
            ]);
        if (query.get('category_id') === '1') return Response.json([row(7)]);
        return new Response(
            new ReadableStream({
                start(controller) {
                    controller.error(new TypeError('Transfer interrupted'));
                },
            })
        );
    });
    const client = createProvider(
        source,
        new DirectProviderTransport(),
        async () => undefined
    );
    const signal = new AbortController().signal;
    await assert.rejects(
        client.catalog('movie', '', 0, '', signal),
        MovieCategoryBrowseError
    );
    const scoped = await client.catalog('movie', '1', 0, '', signal);
    assert.deepEqual(
        scoped.items.map((item) => item.providerId),
        ['7']
    );
});

test('categories and playable movies arrive before EOF; a balanced malformed record is skipped and later pages survive', async (t) => {
    const f = fixture(t);
    const progress: Catalog[] = [];
    let more: (() => void) | undefined;
    const signal = new AbortController().signal;
    const result = f.provider.catalog(
        'movie',
        '',
        0,
        '',
        signal,
        'recent',
        (c, next) => {
            progress.push(c);
            more = next;
        }
    );
    await tick();
    assert.equal(progress[0].categories[0].name, 'Films');
    const special = {
        ...row(1),
        name: 'Escaped },{ " \\ (é) 🍿',
        extra: { arr: ['[},{'] },
    };
    const bytes = encode.encode('[' + JSON.stringify(special));
    for (const byte of bytes) f.bytes(Uint8Array.of(byte));
    await tick();
    assert.equal(progress.at(-1)?.items[0].title, special.name);
    f.write(
        ',{"stream_id":5,"name":},' +
            JSON.stringify(special) +
            ',' +
            Array.from({ length: 74 }, (_, i) =>
                JSON.stringify(row(i + 2))
            ).join(',')
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(progress.at(-1)?.items.length, 60);
    assert.ok(more);
    more();
    assert.equal(progress.at(-1)?.items.length, 75);
    f.write(']');
    f.end();
    const final = await result;
    assert.equal(final.moviePartial, true);
    assert.equal(final.page, 1);
    assert.equal(final.total, 75);
    assert.equal(final.items[0].providerId, '75');
    assert.ok(final.items.some((m) => m.title === special.name));
    assert.equal(
        f.actions.filter((a) => a === 'get_vod_streams:all').length,
        1
    );
});

test('transfer loss preserves only complete records; a category request still works and does not replace the partial all-list', async (t) => {
    const f = fixture(t);
    const signal = new AbortController().signal;
    const result = f.provider.catalog('movie', '', 0, '', signal);
    await tick();
    f.write(
        '[' + JSON.stringify(row(1)) + ',{"stream_id":2,"name":"unfinished'
    );
    await tick();
    f.cut();
    const partial = await result;
    assert.equal(partial.moviePartial, true);
    assert.deepEqual(
        partial.items.map((m) => m.providerId),
        ['1']
    );
    const category = f.provider.catalog('movie', '1', 0, '', signal);
    await tick();
    f.write(JSON.stringify([row(2)]));
    f.end();
    const recovered = await category;
    assert.equal(!!recovered.moviePartial, false);
    assert.equal(recovered.items[0].providerId, '2');
    assert.equal(
        (await f.provider.catalog('movie', '', 0, '', signal)).moviePartial,
        true
    );
    assert.deepEqual(
        f.actions.filter((a) => a.startsWith('get_vod_streams')),
        ['get_vod_streams:all', 'get_vod_streams:1']
    );
});

test('bad UTF-8, unusable and oversized rows do not hide neighbors; trailing structural damage preserves the same-chunk prefix', async (t) => {
    const f = fixture(t);
    const result = f.provider.catalog(
        'movie',
        '',
        0,
        '',
        new AbortController().signal
    );
    await tick();
    f.write('[' + JSON.stringify(row(1)) + ',{"stream_id":3,"name":"');
    f.bytes(Uint8Array.of(0xff));
    f.write(
        '"},null,{"stream_id":0,"name":"No ID"},{"stream_id":10,"name":""},' +
            JSON.stringify({ ...row(9), name: 'x'.repeat(2 * 1024 * 1024) }) +
            ',' +
            JSON.stringify(row(2)) +
            ',]'
    );
    f.end();
    const final = await result;
    assert.equal(final.moviePartial, true);
    assert.deepEqual(
        final.items.map((m) => m.providerId),
        ['2', '1']
    );
});

test('a valid empty array is complete, not an unreadable catalog', async (t) => {
    const f = fixture(t);
    const result = f.provider.catalog(
        'movie',
        '',
        0,
        '',
        new AbortController().signal
    );
    await tick();
    f.write('[ ]');
    f.end();
    const final = await result;
    assert.equal(final.moviePartial, false);
    assert.equal(final.total, 0);
});

test('cancelling never caches a preview and ambiguous framing never invents movies', async (t) => {
    const f = fixture(t);
    const owner = new AbortController();
    const load = f.provider.catalog('movie', '', 0, '', owner.signal);
    await tick();
    f.write('[' + JSON.stringify(row(1)));
    await tick();
    owner.abort();
    await assert.rejects(load, { name: 'AbortError' });
    const retry = f.provider.catalog(
        'movie',
        '',
        0,
        '',
        new AbortController().signal
    );
    await tick();
    f.write('[{"name":"unclosed, {\\"stream_id\\":4}');
    f.end();
    await assert.rejects(retry, MovieCategoryBrowseError);
    assert.equal(
        f.actions.filter((a) => a === 'get_vod_streams:all').length,
        2
    );
});
