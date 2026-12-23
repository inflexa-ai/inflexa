# Design

## Decisions

**The name of the file is the ID.** The server puts the name behind the fixed address of AlphaFold DB and gives the result to `parseStructureUrl` of the harness, the one grammar that also admits the card. Thus no input can select a different host or a different kind of object, and no second grammar exists. A name has at most 64 characters, thus it cannot carry other data to the host.

**The server reads the whole model before it answers.** The size is not known before the read, because AlphaFold DB sends the file compressed and in chunks. A stream would send the status 200 before the server knows that the file is too large. The limit is 16 MiB after the decompression, the same limit as the app has. A usual model has 0.1 to 2 MiB.

**A redirect is a failure.** The model must come from the one host.

**One time limit of 30 s** covers the request and the read. A page that closes ends the request too.

**At most 4 reads at one time**, thus the route holds at most 4 models in a read, and a chat with many cards does not flood the host. A further request waits in the queue, which holds at most 64 requests.

**No cache.** The app keeps a model in memory. A cache on the disk needs a limit and a deletion rule, and no measurement shows a need.

## Risks

- AlphaFold DB can refuse the server, for example with 403. The answer is then 503 and not 404, because a refusal does not show that the model is gone.
