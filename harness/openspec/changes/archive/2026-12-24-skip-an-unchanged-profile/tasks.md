# Tasks

## 1. The tests that fail first

- [x] 1.1 Two triggers with no change, after a profile with notes and after one with no note: no model call, no embedding, the same result, `completed`
- [x] 1.2 A failed agent: no model call before the end of the wait, one after it, and the wait grows to 7 days
- [x] 1.3 A changed file, a refused credential, an outage with no finished model call, and a file that went and came back: the next trigger runs. An outage after a finished model call waits
- [x] 1.4 One failed embedding of three: after the wait, one text is embedded with no model call, and the next quiet day embeds nothing. A change of one file embeds only the texts that changed

## 2. The change

- [x] 2.1 The migration `20261224160000` and the accessors of the row (database task)
- [x] 2.2 The decision in the step of the listing, and the ending `unchanged`
- [x] 2.3 The class of a failure
- [x] 2.4 The digest of the embedded text, in the same migration (database task), and the write that reuses a vector

## 3. Proof

- [x] 3.1 The count of the model calls and the embeddings of two unchanged days, before and after
