# Tasks

Prerequisite: an image of the reader with the storage rule for the machine and the setting `HOST`. The build of 1.1 does not need it, and the test 4.1 does.

## 1. The container

- [x] 1.1 The variable `INFLEXA_DATA_READER_IMAGE` of a dev build, the arguments of the container for the two networks, the start, and the removal. Verify with tests of the arguments and of each reason of `reader_unavailable`
- [x] 1.2 `inflexa down` removes the reader. Verify with the test with the real image

## 2. The grant and the bytes

- [x] 2.1 The listener with the key and the open files, and the signed grant. Verify with tests: a replaced path, a changed file, the end of a grant, and another path
- [x] 2.2 The one start for all uses, the wait, the new start, and the stop. Verify with tests: two grants at the same time, a slow start, a container that ended, and a stop during a start

## 3. The routes

- [x] 3.1 `POST /api/v1/reader/grants` with the open of `GET /fs/read`. Verify with a test for each scenario of the grant
- [x] 3.2 `POST /api/v1/reader/read` as a stream. Verify with tests of a read, a refusal, an answer that ends early, and a request with no credential
- [x] 3.3 The server removes an old container at its start and the reader at its stop. Verify with the test with the real image

## 4. The real reader

- [x] 4.1 A test that runs when `INFLEXA_DATA_READER_IMAGE` names an image: the facts of a real file, no answer on an address of the local network, and no container after the stop and after `down`. Verify on this laptop and in a Linux engine with no VM
