/**
 * Parse the records of a delimited file with one delimiter, per RFC 4180.
 *
 * A quoted field can hold the delimiter and a line break, and a pair of double quotes is one literal
 * quote. Any structural doubt gives back `undefined`, thus a parse fault falls through and is never a
 * guess. The doubt cases are a quote inside an unquoted field, text after a closing quote, and an
 * unterminated quoted field.
 *
 * The walk gives one record at a time, and a doubt gives one `undefined` and ends the walk. Thus a caller
 * that keeps only some records holds only those.
 */
export function* delimitedRecords(text: string, delimiter: string): Generator<string[] | undefined> {
    const n = text.length;
    if (n === 0) {
        return;
    }
    let i = 0;
    while (i <= n) {
        const record: string[] = [];
        for (;;) {
            let field = "";
            if (i < n && text[i] === '"') {
                i += 1;
                let closed = false;
                while (i < n) {
                    const ch = text.charAt(i);
                    if (ch === '"') {
                        if (text[i + 1] === '"') {
                            field += '"';
                            i += 2;
                        } else {
                            i += 1;
                            closed = true;
                            break;
                        }
                    } else {
                        field += ch;
                        i += 1;
                    }
                }
                if (!closed) {
                    yield undefined;
                    return;
                }
                if (i < n && text[i] !== delimiter && text[i] !== "\r" && text[i] !== "\n") {
                    yield undefined;
                    return;
                }
            } else {
                while (i < n) {
                    const ch = text.charAt(i);
                    if (ch === delimiter || ch === "\r" || ch === "\n") {
                        break;
                    }
                    if (ch === '"') {
                        yield undefined;
                        return;
                    }
                    field += ch;
                    i += 1;
                }
            }
            record.push(field);
            if (i < n && text[i] === delimiter) {
                i += 1;
                continue;
            }
            break;
        }
        yield record;
        if (i < n && text[i] === "\r") {
            i += 1;
        }
        if (i < n && text[i] === "\n") {
            i += 1;
        }
        if (i >= n) {
            break;
        }
    }
}
