/** The elements as POSIX shell text, one space between two. Two different vectors never give one text. */
export function shellText(elements: readonly string[]): string {
    return elements.map((element) => (/^[\w@%+=:,./-]+$/.test(element) ? element : `'${element.replaceAll("'", "'\\''")}'`)).join(" ");
}

/** The elements of a {@link shellText}. */
export function shellElements(text: string): string[] {
    return (text.match(/(?:'[^']*'|[^ '\\]+|\\'?)+/g) ?? []).map((element) => element.replace(/'\\''|'/g, (quote) => (quote === "'" ? "" : "'")));
}
