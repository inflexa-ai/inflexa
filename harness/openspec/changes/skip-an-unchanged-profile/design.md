# Design

## Context

A trigger claims the row of the index root, and the workflow lists the files. The stored result holds the signature of the files (`inputSignature`). A refresh of the facts writes a result with the signature of now and no model, thus an equal signature does not say that an agent saw the files. The claim clears the error of the row.

## Goals / Non-Goals

**Goals:**

- A trigger for unchanged files costs one listing.
- A drive that always fails costs at most one attempt of the model a week.

**Non-Goals:**

- A count or a schedule in a host.
- A way to force an attempt for unchanged files.

## Decisions

**The row holds the last attempt.** Nullable columns of `cortex_index_root_profiles`: `attempt_digest`, `attempt_failures` (0 for a success), `attempt_at` (the time of its listing), and `attempt_error`. The end of an attempt writes them in its transaction. The signature in the result stays a record for a person.

**The decision is a part of the step that lists the files.** The step `index-root-profile.items` compares the digest of its listing with the row, and its recorded output says `run` or `unchanged`. A change inside a step needs no patch for a workflow that waits. An output of the earlier release has no such field, and it runs. It also has no time of its listing, thus the end of that profile records no attempt, and the next trigger runs.

**The digest covers the items, not the listed files.** A drive past the ceiling of the listing has a part that the listing does not name, and a new output of an analysis moves the place where the listing stops. A digest over the listed files changes with that place. Then a drive that always fails calls the model on each day. The digest is over the path and the version of each described item: from the listing, or from the stored item for a file that the listing did not reach. The signature in the result is the same value, because the profile covers these files too.

**An unchanged attempt puts the row back.** The new ending `unchanged` keeps the result and the attempt. The status becomes `failed` with `attempt_error` when there is one, else `completed`.

**The wait is 20, 44, 92, and then 164 hours.** That is 1, 2, 4, and 7 days less 4 hours. A daily trigger comes 24 hours after the last trigger, and the listing of an attempt, where the wait starts, comes after its trigger. With whole days, each wait takes one day more.

**Which failure counts** (Linus, 2026-12-24). A refused credential and a stop of the billing never count: a wait would hold back a person who gave a new key. An outage counts only when a model call of the attempt finished, because then the attempt cost money. A failure before the first model request does not count. Each other failure counts. A failure that does not count leaves the attempt of the row as it is.

**A missing embedding counts as a failure with no error.** The row stays `completed`. After the wait, the replay of the stored profile covers each file, thus it writes the notes again with no model call. A note that the store refuses, for example for a file with no item, is no failure, because a second write gets the same answer.

**A note keeps the vector of an equal text.** `cortex_file_notes.text_digest` holds the digest of the embedded text. Before a request, the write reads the digests of the notes that have a vector, and it sends only the other texts. The upsert keeps the stored vector when the new row has none and the digests are equal. Thus a repair embeds only the failed notes, and a change of one file embeds only the notes whose text changed. There is no second path for the repair.

**A success rests only while no described item is newer than its listing.** The sync deletes the item of a file that is gone, and the note goes with it (a foreign key with a cascade). The file can come back with the same version, and with the digest alone it would have no note for ever. An item that is back is a new row, thus its `changed_at` is after `attempt_at`. The step that lists the files asks this question after its sync, and it reads `attempt_at` from the clock of the database at that point. Thus it does not matter who deleted the item and when: an earlier attempt, a refresh, or a refresh with an old listing beside a profile that runs. An item that a refresh deletes and writes again between the sync and that question is not newer, but it is there, and the attempt writes its note after the question. No writer must know the attempt of the row. A new output of a known analysis is no described item, thus it ends no rest. After a failure the question has no effect, because the files are the same and the wait holds.

**A write that replaces the stored result clears the attempt.** A refresh over other files can drop a group from the result with no delete of an item. Thus the write of the facts clears the attempt when its digest is another one, and the empty completion always clears it. The two hold their guard against a profile that runs. A refresh with the same digest keeps the attempt, or each refresh would end the wait after a failure.

**Two rules, each in one place.** `countsAsFailure` in `tasks/data-profile.ts` says if a failure counts. It reads the cause of a pause, because that is the one list of the failures that a person or time repairs. The loop gives the event `iteration` for each finished model call, and the body reads it as a paid call. The write of the notes gives `true` when each part landed and no note that it wrote has a digest and no vector. An older note that stays after a cut listing does not count: the profile does not hold it, thus no later attempt embeds it. The row knows neither rule.

## Risks / Trade-offs

- A better prompt or a better model does not reach a drive with no change. → The replay did not run the model for such a drive before either.
- A change of the embedding model with equal dimensions keeps the old vectors of equal texts. The provider gives no name of its model, and a drive with no change kept its old vectors only until the next day before. → A host that changes its model clears `text_digest` and `attempt_digest`. The digest holds the dimensions, thus a change of the dimensions needs nothing.
- Two accessors of the row change in https://github.com/inflexa-ai/inflexa/pull/1200 too. → This change lands after it.
