# Design

## Decisions

**The folder is a root of the read.** The real-path test of the read route already takes roots. The canonical form of `within` is the one root. The path must also be in the folder as text, because the client makes the path from the folder. This test comes before the disk, thus the answer for a path outside the folder does not tell whether the path exists.

**The limit and the rule for the links of an analysis both apply.** The limit alone follows a link in the path of the folder itself, because a person can open a report behind a link. With an `analysisId`, the rule for the links refuses such a link when an agent made it and it leads outside the project. Thus a client that shows a file of an analysis sends both values.

**The open proves the path.** A script can swap a folder of the path for a link after the test. The open that refuses each link (`openWithNoLink`) opens the tested path below the folder. On Windows, the final path of the descriptor then proves that the open file is in the folder and not only on its drive.

**An empty `within` is an error.** The other filters read an empty value as absent. Here that would remove the limit.

## Risks

- On Windows, the proof of the descriptor needs a runtime that gives its final path. Without it, only the test before the open applies.
- A link below the folder to an absent file gets 404, and a link to an existing file outside gets 403, as the rule for the links of an analysis gives them.
- With an `analysisId`, the walked path keeps the letter case of the request. A path in a different case than the disk gets 403 on a disk with no regard to case.
