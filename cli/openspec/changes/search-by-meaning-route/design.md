# Design

## Context

The route has `by=words`. `searchReadableFiles` of the harness takes a vector and the lowest similarity of the embedder. The embedder of the built-in model gives its measured value, and a custom model gives none.

## Decisions

**Two requests for one search.** A client sends `by=words` and `by=meaning` at the same time. Thus the hits by words never wait for a model, and a failure of one request leaves the other.

**`by=meaning` gives only the hits with an empty `why`.** With a vector, the harness also gives the matches by words, and they can take half of its limit. The route asks for two times the limit and drops them. Thus a page of hits by meaning can be full, and no file is in both answers.

**A failed embedding is an error, not a smaller answer.** The client asked for meaning only. The code `embedding_unavailable` lets it say so beside the hits by words. `unavailable` stays for a runtime that is not ready, and it has a `phase`.

**The route waits 20 s for the embedding.** The embedder takes no abort signal, thus a call that hangs can only be left. The connection has no idle limit during the wait.

## Risks

- A call that the route left runs on until the embedder ends it. The person who searches is the only client, thus such calls stay few.
