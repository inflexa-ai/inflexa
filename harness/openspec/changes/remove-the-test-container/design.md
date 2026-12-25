# Design

## Decisions

1. **A child process removes the container** (`removeAtProcessEnd` in `test-container.ts`). It reads a pipe that the test process holds. The kernel closes the pipe when the test process ends, for each reason. No other child of the test process inherits the pipe. A hook in the test process is not sufficient: Bun runs no hook after `bun test --bail` or after a kill.
2. **The child starts between the creation and the start of the container** (`containerCreated` of `GenericContainer`). Thus a container whose start fails goes too.
3. **The child removes the container through testcontainers.** It finds the Docker from the same environment and the same settings file, with the same TLS settings, and it needs no docker command. A host string for the docker command would lose the TLS settings and read internals of the Docker client that have no declared type.
4. **The removal has no time limit.** The limit of ryuk is the cause of the leak. An error of Docker goes to the output of the run.
5. **The child is a shell until the pipe closes.** Then the shell starts Bun. A mode with many containers has many children, and Bun would hold its memory in each one for the whole run.
6. **Ryuk and its guard stay.** Ryuk covers a child that someone kills and a removal that fails. The testcontainers library starts ryuk in any case.

## Risks

- The removal fails, and ryuk fails too: the container stays, and the error is in the output.
- The Docker of the run refuses the first request of the child: testcontainers then tries the other places of a Docker. The removal fails, because no other Docker has that container id, or because there is no other Docker. Ryuk covers this. When Docker only answers late, the child waits.
