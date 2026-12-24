# Design

## Context

`checkpoint.ts` knows the size of a receipt and the count of the roots. `verdict_text.ts` writes the hint, and it gets only the reason. `fold.ts` is frozen: its bytes must not change, but `kept()` is an estimate and no part of the document.

## Goals / Non-Goals

**Goals:** close the gaps of #1258.

**Non-Goals:** a change of a state, of a code, of a vector, or of a document. A new limit.

## Decisions

**D1. The reason says that no loss explains it.** One rule in `noteReceipt` decides both the `DECLARED_LOSS` and the new field, thus the text cannot have another opinion. The field is `true`, or it has no value. A row has one code of one log and can hold more than one receipt. The row loses the field when a loss can explain one of its receipts. Alternative: two rows for one code. That changes the count of the reasons.

**D2. Only `TWO_ROOTS` gets the field.** A loss explains a wrong consistency proof at each size, because a proof of this log does not connect a lost tree. The empty tree has no leaf to lose, thus no loss explains two roots of the size 0.

**D3. The estimate pays for the `Set`.** The second count of a value was also a payment for the `Set` that replaces a list, and it was not always sufficient. Now a value counts one time, and the change of a list into a `Set` has a cost of its own, 360 bytes. The highest need in the measurements is 321 bytes in Node and 269 in Bun. They cover 1 to 65 values in a list, and texts of 6 to 33 characters. The bytes of one attribute, in records with 4100 attributes, on Bun:

| The two lists | Live | Estimate before | Estimate |
| --- | --- | --- | --- |
| `w`, `[w,w]` | 475 | 384 | 555 |
| `w`, `[w,x]` | 501 | 573 | 744 |
| `w`, `x` | 500 | 384 | 744 |

A list with more overlap has a smaller estimate than before: 3 values in the other order had 1140, and now they have 933. Thus the estimate can be smaller or larger than before. The golden history has no list that becomes a `Set`, and its estimate stays the same.

`heapSize` of Bun includes `extraMemorySize`. A sum of the two counts each text two times.

**D4. The peak at the new limit.** A value that counts one time lets a hostile bundle keep more. The bundles below are just below the new limit, and the host reads asynchronously. Each peak is below 1.5 GB, thus the default stays 2^28.

| History | Bun, peak in MB | Node, peak in MB |
| --- | --- | --- |
| 1300 values of 100,000 wide characters, and 520 of them again in the other order | 1085 to 1209 | 855 |
| 260,000 values of 850 characters, and 90,000 of them again (limit 272,000,000) | 974 | 789 |
| 1,400,000 short values, and each of them five times again | 744 | 732 |
| 376,000 attributes, each with a word, and then a list of this word and one more (limit 284,000,000) | 693 | 587 |

**D5. `isWhole` compares the counts.** An empty list and an empty object have the same count, thus it also compares the two forms. No schema of the package adds a field, thus no input reaches this today. A test calls the function.

## Risks / Trade-offs

- [The estimate is of two engines of today] → as before, a cost for each kind, and a host can give another limit.
- [Tests measure the heap of Bun] → the growth of the kept `time` is 15.6 MB without the change and less than 0 with it, against a bound of 10 MB. The estimate of a `Set` has a margin of 90 bytes for each attribute in Bun.
