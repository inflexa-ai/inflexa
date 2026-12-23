import { needleOf, searchWordsOf, type SearchWord } from "../../state/search-words.js";

/** The words and the phrase of a typed text, as a caller of `searchFiles` gives them. */
export function searchedText(text: string): { readonly words: readonly SearchWord[]; readonly phrase: string } {
    return { words: searchWordsOf(text)._unsafeUnwrap(), phrase: needleOf(text) };
}
