import { useEffect, useRef, useState } from 'preact/hooks';
import {
    InvalidMovieListError,
    MovieCategoryBrowseError,
    ProviderRequestError,
    providerGatewayMode,
} from '@iptvnator/tv/data-access';
import {
    Catalog,
    CatalogSort,
    ProviderClient,
    LatestRequest,
    type UserData,
} from '@iptvnator/tv/util';
import { Route } from './navigation';
const empty = (): Catalog => ({ items: [], total: 0, page: 0, categories: [] });
/** Only local labels and numeric status go on screen, never a provider's error text. */
function movieFailure(error: unknown, data: UserData, started: number) {
    const provider = data.sources.find((s) => s.id === data.activeId)?.provider;
    const label =
        provider === 'xtream'
            ? 'Xtream movie list'
            : provider === 'stalker'
              ? 'Stalker movie catalog'
              : 'Movie catalog';
    const request = `${label} (${providerGatewayMode(data)}) failed after ${Math.max(0, Math.round((Date.now() - started) / 1000))}s`;
    if (error instanceof InvalidMovieListError)
        return `${request}: the provider did not return a list of titles.`;
    if (error instanceof ProviderRequestError) {
        if (error.reason === 'incomplete')
            return `${request}: the transfer ended before the reply could be read.`;
        if (error.reason === 'invalid-json')
            return `${request}: the received reply was not a complete JSON document.`;
        if (error.reason === 'timeout' || error.status === 504)
            return `${request}: request timed out.`;
        if (error.status === 413)
            return `${request}: the response exceeded the size limit.`;
        if (
            Number.isInteger(error.status) &&
            error.status >= 400 &&
            error.status < 600
        )
            return `${request}: request status ${error.status}.`;
    }
    return `${request}. Check the connection and retry.`;
}
/** One active query survives detail navigation; a new query cancels its append lane. */
export function useCatalog(
    route: Route,
    provider: { current?: ProviderClient },
    ready: number,
    data: UserData,
    finishFocus: () => void,
    sort: CatalogSort,
    reportConnection: (message: string) => void = () => undefined,
    restoreItemId = ''
) {
    const active = ['movies', 'series', 'search', 'live'].includes(route.view);
    const key = JSON.stringify([
        data.activeId,
        route.kind,
        route.category,
        route.query,
        sort,
        ready,
    ]);
    const [state, setState] = useState({
        key: '',
        catalog: empty(),
        busy: false,
        error: '',
        more: false,
    });
    const lane = useRef(new LatestRequest());
    const snapshot = useRef(state);
    snapshot.current = state;
    const request = useRef(false);
    const previewNext = useRef<() => void>();
    const latest = useRef({
        key,
        route,
        provider,
        ready,
        active,
        finishFocus,
        sort,
        reportConnection,
    });
    latest.current = {
        key,
        route,
        provider,
        ready,
        active,
        finishFocus,
        sort,
        reportConnection,
    };
    async function load(append: boolean) {
        const current = latest.current;
        if (
            !current.active ||
            !current.ready ||
            !current.provider.current ||
            request.current
        )
            return;
        const previous = snapshot.current;
        const page =
            append && previous.key === current.key
                ? previous.catalog.page + 1
                : 0;
        const job = lane.current.start();
        previewNext.current = undefined;
        const started = Date.now();
        request.current = true;
        setState((s) => ({ ...s, busy: true, error: '' }));
        try {
            const result = await current.provider.current.catalog(
                current.route.kind,
                current.route.category,
                page,
                current.route.query,
                job.signal,
                current.sort,
                !append && current.route.kind === 'movie'
                    ? (catalog, next) => {
                          if (
                              !request.current ||
                              !lane.current.owns(job) ||
                              current.key !== latest.current.key ||
                              !latest.current.active
                          )
                              return;
                          previewNext.current = next;
                          setState({
                              key: current.key,
                              catalog,
                              busy: false,
                              error: '',
                              more: !!next,
                          });
                      }
                    : undefined
            );
            if (!lane.current.owns(job) || current.key !== latest.current.key)
                return;
            const items = page ? [...previous.catalog.items] : [];
            const seen = new Set(items.map((x) => x.id));
            result.items.forEach((item) => {
                if (!seen.has(item.id)) {
                    seen.add(item.id);
                    items.push(item);
                }
            });
            const progressed =
                page === 0 || items.length > previous.catalog.items.length;
            const next = {
                key: current.key,
                catalog: { ...result, items },
                busy: false,
                error: '',
                more:
                    progressed &&
                    result.items.length > 0 &&
                    (result.page + 1) * (result.pageSize || 60) < result.total,
            };
            snapshot.current = next;
            setState(next);
            current.reportConnection('');
            if (!page) current.finishFocus();
        } catch (error) {
            if (lane.current.owns(job) && current.key === latest.current.key) {
                if (error instanceof MovieCategoryBrowseError) {
                    // This is a catalog recovery action, not a lost connection.
                    // Reconnecting here would forget the categories and fetch the bad list again.
                    current.reportConnection('');
                    const message = current.route.category
                        ? `${movieFailure(error.failure, data, started)} Choose another category or retry.`
                        : 'The full movie list could not be read. Choose a movie category to request a smaller list.';
                    setState((s) => ({
                        ...s,
                        busy: false,
                        error: message,
                        catalog: {
                            ...s.catalog,
                            categories: error.categories,
                            movieCategoryOnly: true,
                            movieLoading: false,
                        },
                    }));
                    return;
                }
                const message =
                    current.route.kind === 'movie'
                        ? movieFailure(error, data, started)
                        : 'Could not load titles. Check the connection and retry.';
                if (!append) current.reportConnection(message);
                setState((s) => ({
                    ...s,
                    busy: false,
                    error: message,
                    catalog: { ...s.catalog, movieLoading: false },
                }));
            }
        } finally {
            if (lane.current.owns(job)) {
                request.current = false;
                previewNext.current = undefined;
            }
        }
    }
    useEffect(() => {
        lane.current.cancel();
        previewNext.current = undefined;
        request.current = false;
        if (!active || !ready) return;
        const previous = snapshot.current;
        if (
            previous.key === key &&
            previous.catalog.movieLoading &&
            previous.catalog.items.some((item) => item.id === restoreItemId)
        ) {
            // Back from a preview card: the transfer was cancelled for playback.
            // Keep the browsed pages, not an in-flight total or a stale load-more callback.
            setState({
                ...previous,
                busy: false,
                more: false,
                catalog: {
                    ...previous.catalog,
                    movieLoading: false,
                    moviePartial: true,
                    total: previous.catalog.items.length,
                },
            });
            finishFocus();
            return;
        }
        if (
            previous.key === key &&
            previous.catalog.items.length &&
            !previous.catalog.movieLoading
        ) {
            setState((s) => ({ ...s, busy: false }));
            finishFocus();
            return;
        }
        const initial = {
            key,
            catalog: empty(),
            busy: true,
            error: '',
            more: false,
        };
        snapshot.current = initial;
        setState(initial);
        const timer = setTimeout(() => void load(false), route.query ? 180 : 0);
        return () => {
            clearTimeout(timer);
            lane.current.cancel();
            request.current = false;
        };
    }, [key, active]);
    return {
        catalog: state.key === key ? state.catalog : empty(),
        catalogBusy: active && state.busy,
        catalogError: state.key === key ? state.error : '',
        hasMore: state.key === key && state.more,
        loadMore: () =>
            previewNext.current
                ? previewNext.current()
                : void load(snapshot.current.catalog.items.length > 0),
        catalogKey: key,
    };
}
