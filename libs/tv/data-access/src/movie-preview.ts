import {
    catalogTitleMatcher,
    text,
    type Catalog,
    type Category,
    type Media,
} from '@iptvnator/tv/util';

type Row = Record<string, unknown>;

/** While the list is arriving, preserve provider order and only expand pages the viewer needs. */
export function moviePreview(
    category: string,
    query: string,
    media: (row: Row, categoryName?: string) => Media,
    publish: (catalog: Catalog, next?: () => void) => void
) {
    const matches = catalogTitleMatcher(query);
    const matching: Row[] = [];
    let visible: Media[] = [];
    let categories: Category[] = [];
    let labels = new Map<string, string>();
    let limit = 60;
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const update = () => {
        clearTimeout(timer);
        timer = undefined;
        const end = Math.min(limit, matching.length);
        if (visible.length < end) {
            const added = matching
                .slice(visible.length, end)
                .map((row) =>
                    media(row, labels.get(text(row.category_id) || category))
                );
            visible = visible.concat(added);
        }
        publish(
            {
                items: visible,
                categories,
                total: matching.length,
                page: Math.ceil(limit / 60) - 1,
                movieLoading: true,
            },
            matching.length > limit ? next : undefined
        );
        last = Date.now();
    };
    const next = () => {
        if (limit >= matching.length) return;
        limit += 60;
        update();
    };
    return {
        get limit() {
            return limit;
        },
        dispose() {
            disposed = true;
            clearTimeout(timer);
        },
        receive(batch: Row[], incoming: Category[]) {
            if (disposed) return;
            const hadMovies = matching.length > 0;
            for (const row of batch) {
                if (
                    category &&
                    text(row.category_id) &&
                    text(row.category_id) !== category
                )
                    continue;
                if (matches(text(row.name ?? row.title))) matching.push(row);
            }
            const labelsChanged = categories !== incoming;
            if (labelsChanged) {
                categories = incoming;
                labels = new Map(categories.map((c) => [c.id, c.name]));
                visible = [];
            }
            if (!matching.length && !categories.length) return;
            if (
                labelsChanged ||
                (!hadMovies && matching.length) ||
                Date.now() - last >= 250
            )
                update();
            else if (!timer)
                timer = setTimeout(update, 250 - (Date.now() - last));
        },
    };
}
