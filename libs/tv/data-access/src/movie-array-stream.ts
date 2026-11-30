import { InvalidMovieListError, ProviderRequestError } from './gateway';

type Row = Record<string, unknown>;
export type MovieBatch = (rows: Row[]) => void;
export class PartialMovieListError extends ProviderRequestError {
    constructor(readonly movies: Row[]) {
        super(502, true, false, false, 'incomplete');
    }
}

// JSON structure is ASCII even when a title contains multi-byte UTF-8.
const QUOTE = 34,
    ESCAPE = 92,
    OPEN_OBJECT = 123,
    CLOSE_OBJECT = 125,
    OPEN_ARRAY = 91,
    CLOSE_ARRAY = 93,
    COMMA = 44;
const space = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;
const MAX_RECORD = 2 * 1024 * 1024;
const MAX_DEPTH = 256;

/** Frame top-level array elements, never resynchronizing on a brace inside a string or nested object. */
class MovieArray {
    private state: 'start' | 'first' | 'next' | 'value' | 'separator' | 'done' =
        'start';
    private closing: number[] = [];
    private quoted = false;
    private escaped = false;
    private decoder = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
    });
    private pieces: Uint8Array[] = [];
    private length = 0;
    private dropped = false;
    skipped = false;
    get complete() {
        return this.state === 'done' && !this.skipped;
    }

    private append(piece: Uint8Array) {
        this.length += piece.length;
        if (this.length > MAX_RECORD) {
            this.dropped = true;
            this.pieces = [];
        } else if (!this.dropped) this.pieces.push(piece);
    }
    private finishRow(batch: Row[]) {
        if (!this.dropped) {
            let bytes = this.pieces[0];
            if (this.pieces.length > 1) {
                bytes = new Uint8Array(this.length);
                let offset = 0;
                for (const piece of this.pieces) {
                    bytes.set(piece, offset);
                    offset += piece.length;
                }
            }
            let row;
            try {
                row = JSON.parse(this.decoder.decode(bytes));
            } catch {
                /* Skip this framed record only. */
            }
            const id = row?.stream_id ?? row?.id;
            if (
                row &&
                typeof row === 'object' &&
                !Array.isArray(row) &&
                (typeof id === 'number' || typeof id === 'string') &&
                Number.isSafeInteger(Number(id)) &&
                Number(id) > 0 &&
                typeof (row.name ?? row.title) === 'string' &&
                (row.name ?? row.title).trim()
            )
                batch.push(row);
            else this.skipped = true;
        } else this.skipped = true;
        this.length = 0;
        this.pieces = [];
        this.dropped = false;
        this.state = 'separator';
    }
    push(chunk: Uint8Array, batch: Row[]) {
        let start = this.state === 'value' ? 0 : -1;
        for (let i = 0; i < chunk.length; i++) {
            const c = chunk[i];
            if (this.state !== 'value') {
                if (space(c)) continue;
                if (this.state === 'start' && c === OPEN_ARRAY) {
                    this.state = 'first';
                    continue;
                }
                if (
                    (this.state === 'first' || this.state === 'separator') &&
                    c === CLOSE_ARRAY
                ) {
                    this.state = 'done';
                    continue;
                }
                if (this.state === 'separator' && c === COMMA) {
                    this.state = 'next';
                    continue;
                }
                if (this.state !== 'first' && this.state !== 'next')
                    throw new InvalidMovieListError();
                if (c === COMMA || c === CLOSE_ARRAY)
                    throw new InvalidMovieListError();
                this.state = 'value';
                start = i;
            }
            if (this.quoted) {
                if (this.escaped) this.escaped = false;
                else if (c === ESCAPE) this.escaped = true;
                else if (c === QUOTE) this.quoted = false;
            } else if (c === QUOTE) this.quoted = true;
            else if (c === OPEN_OBJECT || c === OPEN_ARRAY) {
                if (this.closing.length >= MAX_DEPTH)
                    throw new InvalidMovieListError();
                this.closing.push(
                    c === OPEN_OBJECT ? CLOSE_OBJECT : CLOSE_ARRAY
                );
            } else if (
                !this.closing.length &&
                (c === COMMA || c === CLOSE_ARRAY)
            ) {
                this.append(chunk.subarray(start, i));
                this.finishRow(batch);
                start = -1;
                i--; // Consume this delimiter in the separator state.
            } else if (c === CLOSE_OBJECT || c === CLOSE_ARRAY) {
                if (this.closing.pop() !== c) throw new InvalidMovieListError();
                if (!this.closing.length) {
                    this.append(chunk.subarray(start, i + 1));
                    this.finishRow(batch);
                    start = -1;
                }
            }
        }
        if (start >= 0) this.append(chunk.subarray(start));
    }
}

export async function readMovieArray(
    response: Response,
    signal: AbortSignal,
    emit: MovieBatch
) {
    const stream = response.body;
    if (!stream) throw new InvalidMovieListError();
    const reader = stream.getReader();
    const cancel = () => {
        void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', cancel);
    const parser = new MovieArray();
    const movies: Row[] = [];
    const seen = new Set<number>();
    let eof = false;
    const push = (bytes: Uint8Array) => {
        const batch: Row[] = [];
        try {
            parser.push(bytes, batch);
        } finally {
            if (batch.length && !signal.aborted) {
                const unique = batch.filter((row) => {
                    const id = Number(row.stream_id ?? row.id);
                    if (seen.has(id)) return false;
                    seen.add(id);
                    movies.push(row);
                    return true;
                });
                if (unique.length) emit(unique);
            }
        }
    };
    try {
        while (!signal.aborted) {
            const { done, value } = await reader.read();
            if (done) {
                eof = true;
                break;
            }
            push(value);
        }
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (!parser.complete) throw new InvalidMovieListError();
        return movies;
    } catch (error) {
        if (signal.aborted) throw error;
        if (movies.length) throw new PartialMovieListError(movies);
        if (error instanceof InvalidMovieListError) throw error;
        throw new ProviderRequestError(502, true, false, false, 'incomplete');
    } finally {
        signal.removeEventListener('abort', cancel);
        if (!eof) await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}
