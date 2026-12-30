import assert from "node:assert/strict";
import { test } from "node:test";
import { TrailerFetch } from "../../src/ui/trailerFetch.ts";
import { DetailsState } from "../../src/ui/detailsState.ts";
import type { NativeSession } from "../../src/session/session.ts";
import { detailOperations } from "../../src/api/detailOperations.ts";
import { decodeItemDetail } from "../../src/contracts/v2/catalog.ts";
import { fixture } from "./support/fakeSilo.ts";
import { ManualClock } from "./support/clock.ts";
import { ApiError } from "../../src/api/errors.ts";

const baseline = () => decodeItemDetail(fixture("get_catalog_item_ok"));
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const localTrailer = (contentId = "local:trailer", kind: "trailer" | "teaser" = "trailer") => ({
    contentId, fileId: undefined, title: "Trailer", kind, stillUrl: undefined, durationSeconds: undefined,
});
const youtubeTrailer = (siteKey = "youtube:trailer") => ({
    kind: "trailer", site: "YouTube", siteKey, name: "Trailer", language: undefined, isOfficial: true,
});

test('trailer refresh is one non-replayed profile write with the real fixture', () => {
    const spec = detailOperations.refreshTrailers('movie:a/b');
    assert.equal(spec.path, '/catalog/items/movie%3Aa%2Fb/trailers/refresh');
    assert.equal(spec.method, 'POST'); assert.equal(spec.retry, 'never');
    assert.equal(spec.decode(fixture('refresh_catalog_item_trailers_ok')).status, 'queued');
    assert.throws(() => spec.decode({}));
});

test('DetailsState cooldown title read is non-retried and does not replay after refresh', async () => {
    const specs: Array<{ readonly path: string; readonly retry?: string; readonly replayAfterRefresh?: boolean }> = [];
    const detail = baseline();
    const session = {
        call: async (spec: typeof specs[number]) => {
            specs.push(spec);
            return spec.path.endsWith('/trailers/refresh') ? { status: 'cooldown', nextAllowedAt: undefined } : detail;
        },
    } as unknown as NativeSession;
    const state = new DetailsState(detail, session, () => {}, async () => {});
    state.trailers.start(state.detail);
    await flush();
    const titleRead = specs.find(spec => spec.path.includes('/catalog/items/'));
    assert.equal(titleRead?.retry, 'never');
    assert.equal(titleRead?.replayAfterRefresh, false);
});

test('trailer fetch terminal outcomes use Apple copy and clear after three seconds', async () => {
    for (const [status, message] of [['cooldown', 'Trailers were checked recently'], ['disabled', 'Trailers are disabled for this library'], ['unknown', 'No trailers found']]) {
        const clock = new ManualClock();
        const run = new TrailerFetch(async () => ({ status: status!, nextAllowedAt: undefined }), async () => baseline(), () => {}, () => {}, clock);
        run.start(baseline()); await flush();
        assert.equal(run.message, message); assert.equal(run.fetching, false);
        await clock.advance(3000); assert.equal(run.message, undefined);
    }
});

test('no-new endings describe the trailers already on the title', async () => {
    const cases = [
        { name: 'local trailer after a settled search', status: 'queued', detail: { ...baseline(), extras: [localTrailer()] }, expected: 'No new trailers found' },
        { name: 'local teaser after a settled search', status: 'queued', detail: { ...baseline(), extras: [localTrailer('local:teaser', 'teaser')] }, expected: 'No new trailers found' },
        { name: 'only hidden YouTube after a settled search', status: 'queued', detail: { ...baseline(), videos: [youtubeTrailer()] }, expected: 'No playable trailers here' },
        { name: 'local trailer after an unknown status', status: 'unrecognized', detail: { ...baseline(), extras: [localTrailer()] }, expected: 'No new trailers found' },
        { name: 'only hidden YouTube after an unknown status', status: 'unrecognized', detail: { ...baseline(), videos: [youtubeTrailer()] }, expected: 'No playable trailers here' },
    ] as const;

    for (const item of cases) {
        const clock = new ManualClock();
        const run = new TrailerFetch(async () => ({ status: item.status, nextAllowedAt: undefined }), async () => item.detail, () => {}, () => {}, clock);
        run.start(item.detail); await flush();
        if (item.status === 'queued') await clock.advance(60000);
        assert.equal(run.message, item.expected, item.name);
        assert.equal(run.fetching, false, item.name);
    }
});

test('an exhausted search uses the existing trailer status', async () => {
    const clock = new ManualClock();
    const detail = { ...baseline(), extras: [localTrailer()] };
    let reads = 0;
    const run = new TrailerFetch(
        async () => ({ status: 'queued', nextAllowedAt: undefined }),
        async () => { reads++; throw new Error('offline'); },
        () => assert.fail('failed observations must not publish'),
        () => {},
        clock,
    );
    run.start(detail); await flush();
    await clock.advance(120000);
    assert.equal(reads, 40);
    assert.equal(run.message, 'No new trailers found');
});

test('a title with neither local trailers nor YouTube still says no trailers found', async () => {
    const clock = new ManualClock();
    const detail = baseline();
    const run = new TrailerFetch(async () => ({ status: 'queued', nextAllowedAt: undefined }), async () => detail, () => {}, () => {}, clock);
    run.start(detail); await flush();
    await clock.advance(60000);
    assert.equal(run.message, 'No trailers found');
});

test('any local extra already shown uses the no-new-trailers message', async () => {
    const clock = new ManualClock();
    const detail = { ...baseline(), extras: [{ ...localTrailer('local:featurette'), kind: 'featurette' }], videos: [youtubeTrailer()] };
    const run = new TrailerFetch(async () => ({ status: 'unrecognized', nextAllowedAt: undefined }), async () => detail, () => {}, () => {}, clock);
    run.start(detail); await flush();
    assert.equal(run.message, 'No new trailers found');
});

test('cooldown reads once and publishes a new local trailer without polling', async () => {
    const clock = new ManualClock();
    const detail = baseline();
    const updated = { ...detail, extras: [localTrailer()] };
    let reads = 0;
    let found = 0;
    const run = new TrailerFetch(
        async () => ({ status: 'cooldown', nextAllowedAt: undefined }),
        async () => { reads++; return updated; },
        () => { found++; },
        () => {},
        clock,
    );
    run.start(detail); await flush();
    assert.equal(reads, 1);
    assert.equal(found, 1);
    assert.equal(run.fetching, false);
    assert.equal(run.message, undefined);
    await clock.advance(120000);
    assert.equal(reads, 1);
});

test('cooldown reports only-new YouTube as unplayable', async () => {
    const clock = new ManualClock();
    const detail = baseline();
    const updated = { ...detail, videos: [youtubeTrailer()] };
    let reads = 0;
    const run = new TrailerFetch(
        async () => ({ status: 'cooldown', nextAllowedAt: undefined }),
        async () => { reads++; return updated; },
        () => assert.fail('YouTube-only discovery must not publish'),
        () => {},
        clock,
    );
    run.start(detail); await flush();
    assert.equal(reads, 1);
    assert.equal(run.message, 'No playable trailers here');
    assert.equal(run.fetching, false);
});

test('unchanged, failed, and mismatched cooldown reads keep the cooldown message', async () => {
    const cases: readonly [string, (detail: ReturnType<typeof baseline>) => Promise<ReturnType<typeof baseline>>][] = [
        ['unchanged', async detail => ({ ...detail, extras: [localTrailer()] })],
        ['failed', async () => { throw new Error('offline'); }],
        ['mismatched', async detail => ({ ...detail, id: 'movie:other', extras: [localTrailer('local:other')] })],
    ];
    for (const [name, read] of cases) {
        const clock = new ManualClock();
        const detail = { ...baseline(), extras: [localTrailer()] };
        let reads = 0;
        const run = new TrailerFetch(
            async () => ({ status: 'cooldown', nextAllowedAt: undefined }),
            async () => { reads++; return read(detail); },
            () => assert.fail(`${name} cooldown read must not publish`),
            () => {},
            clock,
        );
        run.start(detail); await flush();
        assert.equal(reads, 1, name);
        assert.equal(run.message, 'Trailers were checked recently', name);
        assert.equal(run.fetching, false, name);
    }
});

test('an interrupted cooldown read can resume once without reposting or polling', async () => {
    const clock = new ManualClock();
    const detail = baseline();
    const updated = { ...detail, extras: [localTrailer()] };
    let posts = 0;
    let reads = 0;
    let found = 0;
    let resolveFirst: ((value: ReturnType<typeof baseline>) => void) | undefined;
    const firstRead = new Promise<ReturnType<typeof baseline>>(resolve => { resolveFirst = resolve; });
    const run = new TrailerFetch(
        async () => { posts++; return { status: 'cooldown', nextAllowedAt: undefined }; },
        async () => { reads++; return reads === 1 ? await firstRead : updated; },
        () => { found++; },
        () => {},
        clock,
    );
    run.start(detail); await flush();
    assert.equal(reads, 1);
    run.stop();
    resolveFirst?.(updated);
    await flush();
    assert.equal(found, 0, 'the stopped cooldown read must not publish late');

    run.resume(); await flush();
    assert.equal(posts, 1);
    assert.equal(reads, 2);
    assert.equal(found, 1);
    assert.equal(run.message, undefined);
    await clock.advance(120000);
    assert.equal(reads, 2);
});

test('a replacement owner resumes a cooldown read without reposting or polling', async () => {
    const clock = new ManualClock();
    const detail = baseline();
    const updated = { ...detail, extras: [localTrailer()] };
    let posts = 0;
    let reads = 0;
    let found = 0;
    let resolveFirst: ((value: ReturnType<typeof baseline>) => void) | undefined;
    const firstRead = new Promise<ReturnType<typeof baseline>>(resolve => { resolveFirst = resolve; });
    const request = async () => { posts++; return { status: 'cooldown', nextAllowedAt: undefined }; };
    const read = async () => { reads++; return reads === 1 ? await firstRead : updated; };
    const previous = new TrailerFetch(request, read, () => assert.fail('old owner must not publish'), () => {}, clock);
    const replacement = new TrailerFetch(request, read, detail => {
        found++;
        assert.deepEqual(detail.extras?.map(extra => extra.contentId), ['local:trailer']);
    }, () => {}, clock);
    previous.start(detail); await flush();
    replacement.restore(previous);
    resolveFirst?.(updated);
    await flush();
    replacement.resume(); await flush();
    assert.equal(posts, 1);
    assert.equal(reads, 2);
    assert.equal(found, 1);
    assert.equal(replacement.message, undefined);
    await clock.advance(120000);
    assert.equal(reads, 2);
});

test('queued trailers ignore the baseline, find replacement identities, and resume without another POST', async () => {
    const clock = new ManualClock(); let posts = 0; let reads = 0; let found = 0;
    const detail = baseline();
    const run = new TrailerFetch(async () => { posts++; return { status: 'queued', nextAllowedAt: undefined }; }, async () => {
        reads++;
        return reads === 1 ? detail : { ...detail, extras: [{ contentId: 'extra:new', fileId: undefined, title: 'New', kind: 'trailer', stillUrl: undefined, durationSeconds: undefined }] };
    }, () => { found++; }, () => {}, clock);
    run.start(detail); run.start(detail); await flush();
    await clock.advance(3000); assert.equal(found, 0);
    run.stop(); run.stop(); run.resume(); await flush();
    await clock.advance(3000);
    assert.equal(posts, 1); assert.equal(found, 1); assert.equal(run.message, undefined);
});

test('unchanged trailers cannot settle before sixty seconds', async () => {
    const clock = new ManualClock(); const detail = baseline();
    const run = new TrailerFetch(async () => ({ status: 'queued', nextAllowedAt: undefined }), async () => detail, () => {}, () => {}, clock);
    run.start(detail); await flush();
    for (let i = 0; i < 19; i++) await clock.advance(3000);
    assert.equal(run.fetching, true);
    await clock.advance(3000); assert.equal(run.message, 'No trailers found');
});

test('failed polls exhaust the two minute window and authority cancellation cannot publish late data', async () => {
    const clock = new ManualClock(); const detail = baseline();
    let calls = 0;
    const run = new TrailerFetch(async () => ({ status: 'queued', nextAllowedAt: undefined }), async () => { calls++; throw new Error('offline'); }, () => assert.fail('unexpected publication'), () => {}, clock);
    run.start(detail); await flush();
    await clock.advance(120000);
    assert.equal(run.message, 'No trailers found'); assert.equal(calls, 40);
    run.start(detail); await flush(); run.stop(false); run.resume();
    await clock.advance(120000); assert.equal(calls, 40); assert.equal(run.message, undefined);
});

test('a failed POST is never retried and distinguishes rate limits from transport errors', async () => {
    for (const rateLimited of [false, true]) {
        const clock = new ManualClock(); let calls = 0;
        const run = new TrailerFetch(async () => { calls++; throw rateLimited ? new ApiError({ kind: 'http', status: 429, retryAfterSeconds: undefined }) : new Error('offline'); }, async () => baseline(), () => assert.fail('unexpected publication'), () => {}, clock);
        run.start(baseline()); await flush();
        assert.equal(run.message, rateLimited ? 'Please wait a moment and try again' : "Couldn't reach the server — try again");
        await clock.advance(120000); assert.equal(calls, 1);
    }
});

test('interrupted start resumes without another POST', async () => {
    const clock = new ManualClock(); let posts = 0; let reads = 0;
    const detail = baseline();
    const run = new TrailerFetch(async () => { posts++; return { status: 'queued', nextAllowedAt: undefined }; }, async () => { reads++; return detail; }, () => {}, () => {}, clock);
    run.start(detail); await flush();
    run.stop();
    run.start(detail); await flush();
    await clock.advance(3000);
    assert.equal(posts, 1);
    assert.equal(reads >= 1, true);
});

test('remote-only YouTube discovery reports unplayable without publishing while unsupported sites keep polling', async () => {
    const youtube = { kind: 'trailer', site: 'YouTube', siteKey: 'yt_1', name: 'Trailer', language: undefined, isOfficial: true };
    const vimeo = { kind: 'trailer', site: 'Vimeo', siteKey: 'vm_1', name: 'Vimeo', language: undefined, isOfficial: false };
    const clock = new ManualClock();
    const base = { ...baseline(), videos: [youtube] };
    let poll = 0; let found = 0;
    const run = new TrailerFetch(
        async () => ({ status: 'queued', nextAllowedAt: undefined }),
        async () => {
            poll++;
            if (poll === 1) return { ...base, videos: [youtube, vimeo] };
            return { ...base, videos: [youtube, { ...youtube, siteKey: 'yt_2' }] };
        },
        () => { found++; },
        () => {},
        clock,
    );
    run.start(base); await flush();
    await clock.advance(3000);
    assert.equal(run.fetching, true, 'unsupported remote site neither triggers found nor unplayable');
    assert.equal(run.message, 'Finding trailers…');
    await clock.advance(3000);
    assert.equal(found, 0);
    assert.equal(run.fetching, false);
    assert.equal(run.message, 'No playable trailers here');
    await clock.advance(3000);
    assert.equal(run.message, undefined);
});
