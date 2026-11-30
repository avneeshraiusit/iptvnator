import type { XtreamClient } from '@iptvnator/portal/xtream/client';
import { rows, text, type Category } from '@iptvnator/tv/util';
import { InvalidMovieListError, ProviderRequestError } from './gateway';
import { PartialMovieListError, type MovieBatch } from './movie-array-stream';

type MovieRows = Record<string, unknown>[];

/** Not a successful empty catalog: callers searching the entire source must report it as incomplete. */
export class MovieCategoryBrowseError extends Error {
    constructor(
        readonly categories: Category[],
        readonly failure: unknown
    ) {
        super('Choose a movie category to request a smaller list.');
    }
}

function unreadableList(error: unknown) {
    return (
        error instanceof InvalidMovieListError ||
        (error instanceof ProviderRequestError &&
            (error.reason === 'incomplete' ||
                error.reason === 'invalid-json' ||
                error.status === 413))
    );
}

/** Source-local cache: never combine partial category lists into an "all movies" result. */
export class XtreamMovieCatalog {
    private all?: { data: MovieRows; partial: boolean };
    private selected?: { category: string; data: MovieRows; partial: boolean };
    private categories: Category[] = [];
    private labelsUnavailable = false;
    private recovery?: MovieCategoryBrowseError;

    constructor(
        private readonly client: XtreamClient,
        private readonly incremental = false
    ) {}

    private async fetchList(
        category: string,
        signal: AbortSignal,
        emit: MovieBatch
    ) {
        try {
            const reply = await this.client.request(
                'get_vod_streams',
                category ? { category_id: category } : {},
                signal,
                this.incremental ? emit : undefined
            );
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            if (!Array.isArray(reply)) throw new InvalidMovieListError();
            return { data: rows(reply), partial: false };
        } catch (error) {
            if (signal.aborted || !(error instanceof PartialMovieListError))
                throw error;
            return { data: error.movies, partial: true };
        }
    }

    private async fetchCategories(signal: AbortSignal) {
        const reply = await this.client.request(
            'get_vod_categories',
            {},
            signal
        );
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (!Array.isArray(reply)) throw new Error('Invalid movie categories.');
        return rows(reply).map((r) => ({
            id: text(r.category_id),
            name: text(r.category_name),
        }));
    }

    async load(
        category: string,
        page: number,
        signal: AbortSignal,
        preview?: (batch: MovieRows, categories: Category[]) => void
    ) {
        const emit: MovieBatch = (batch) => {
            if (this.incremental && !signal.aborted)
                preview?.(batch, this.categories);
        };
        let labels: Promise<void> | undefined;
        const refreshLabels = () =>
            (labels ??= this.fetchCategories(signal).then(
                (categories) => {
                    if (signal.aborted) return;
                    this.categories = categories;
                    this.labelsUnavailable = false;
                    emit([]);
                },
                () => {
                    if (!signal.aborted) this.labelsUnavailable = true;
                }
            ));
        // On LG a category selected while the full stream is loading need not wait for that stream.
        const scopedFirst = this.incremental && category && !this.all;
        const cached =
            category && (!this.all || this.all.partial)
                ? this.selected?.category === category && this.selected
                : this.all;
        if (cached && page === 0 && preview) emit(cached.data);
        if (this.incremental && !this.recovery && page === 0)
            void refreshLabels();
        if (!scopedFirst && !this.all && !this.recovery) {
            try {
                this.all = await this.fetchList('', signal, emit);
            } catch (error) {
                if (signal.aborted || !unreadableList(error)) throw error;
                await refreshLabels();
                if (signal.aborted)
                    throw new DOMException('Aborted', 'AbortError');
                const categories = this.categories.filter(
                    (c) =>
                        c.id.trim() &&
                        c.name.trim() &&
                        !['*', '-1'].includes(c.id)
                );
                if (!categories.length) throw error;
                this.categories = categories;
                this.recovery = new MovieCategoryBrowseError(categories, error);
            }
        }
        if (this.recovery && !category && !this.all) throw this.recovery;
        if (category && (!this.all || this.all.partial)) {
            if (this.selected?.category !== category) {
                try {
                    const list = await this.fetchList(category, signal, emit);
                    // Some panels omit the category ID in a category-specific reply.
                    const data = list.data.map((row) =>
                        text(row.category_id)
                            ? row
                            : { ...row, category_id: category }
                    );
                    this.selected = { category, data, partial: list.partial };
                } catch (error) {
                    if (signal.aborted || !unreadableList(error)) throw error;
                    if (labels) await labels;
                    if (signal.aborted || !this.categories.length) throw error;
                    throw new MovieCategoryBrowseError(this.categories, error);
                }
            }
            const selected = this.selected;
            if (labels) await labels;
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            return {
                data: selected.data,
                categories: this.categories,
                movieCategoryOnly: true,
                moviePartial: selected.partial,
            };
        }
        if (page === 0 || !this.labelsUnavailable) {
            await refreshLabels();
        }
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (!this.all) throw new InvalidMovieListError();
        return {
            data: this.all.data,
            moviePartial: this.all.partial,
            categories: this.categories,
            ...(this.labelsUnavailable
                ? { categoryNamesUnavailable: true }
                : {}),
        };
    }

    owns(data: MovieRows) {
        return data === this.all?.data || data === this.selected?.data;
    }

    clear() {
        this.all = undefined;
        this.selected = undefined;
        this.recovery = undefined;
        this.categories = [];
        this.labelsUnavailable = false;
    }
}
