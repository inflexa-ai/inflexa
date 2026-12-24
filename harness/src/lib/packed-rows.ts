/**
 * The rows of a table as the channel of a worker carries them: the cells of each row under `columns`. The serializer of
 * Node writes each key of each object, thus a row that is an object carries each column name again.
 */
export type PackedRows<Cell> = { readonly columns: readonly string[]; readonly cells: readonly (readonly (Cell | undefined)[])[] };

export function packRows<Cell>(rows: readonly Readonly<Record<string, Cell>>[], columns: readonly string[]): PackedRows<Cell> {
    // A cell that the row leaves out reads as no cell, not as a member that each object inherits.
    return { columns, cells: rows.map((row) => columns.map((column) => (Object.hasOwn(row, column) ? row[column] : undefined))) };
}

export function unpackRows<Cell>({ columns, cells }: PackedRows<Cell>): Record<string, Cell>[] {
    return cells.map((row) => {
        const kept: Record<string, Cell> = {};
        // A definition, not an assignment, thus a column named `__proto__` is a cell and not the prototype of the row.
        for (const [index, column] of columns.entries())
            if (row[index] !== undefined) Object.defineProperty(kept, column, { value: row[index], enumerable: true, writable: true, configurable: true });
        return kept;
    });
}
