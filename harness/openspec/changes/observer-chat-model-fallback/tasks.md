# Tasks

## 1. Tests first

- [x] 1.1 A test with a fake provider: the observer model answers 404, the pass runs on the chat model, one `warn` record names the fallback, and a later pass of the run compacts on the chat model with no second observer request
- [x] 1.2 A test: an observer request that fails with HTTP 422 fails the pass, and a later request over the hard cap runs no pass
- [x] 1.3 A test: an observer on the chat provider that answers 404 fails the pass
- [x] 1.4 A test: a reflector request that answers 404 moves to the chat model, and the marker holds the condensed log
- [x] 1.5 A test: an observer 404 and a chat model that fails too: no marker, and the run compacts no more
- [x] 1.6 A test: after a move of the chat route, the fallback goes to the current chat model
- [x] 1.7 Move the existing tests of a failed observer or reflector request from 404 to 422

## 2. The fallback

- [x] 2.1 `loop/run-loop.ts`: keep the model id of the chat route, and the fallback observer of the conversation
- [x] 2.2 `passRequest`: on a 404 that does not pause, of an observer provider that is not the chat provider, set the fallback, log it one time, and send the request again to the chat model
- [x] 2.3 Each later request of a pass uses the fallback
- [x] 2.4 Put the fallback behind `DBOS.patch`, with a test of a turn from before the patch
- [x] 2.5 Read the status from the provider error, with a test of a wrapped 404, and name the bound chat model in the log
