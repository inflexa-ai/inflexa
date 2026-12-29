# Design

## Decisions

**The server finds the three files, and not the client.** A client names one path. A list of paths would let it put any three files into one grant, and the server would have to prove again that they belong together.

**The rule for the names is the one of the harness**, which also makes the `dataset` of a folder in a list: exactly one matrix, one table of cells, and one table of features. Thus each folder that a list calls `10x` gets a grant. A folder with more text in front of the names is not a dataset there, and it gets none. The harness also reads the head of the matrix. The server does not: the reader refuses a file that is no matrix.

**Each file opens through the test of a file on its own.** A script can put a link at each name, thus the test of the folder proves nothing about its files. The server looks at each name that the rule knows, under the real path of the open folder and with no link followed, and it never lists the folder. Then it opens exactly three files. The folder stays open until then, and at the end its path must still lead to it. Thus a folder that a script replaces gives no grant with the files of both. `within` is resolved one time, because a script could else replace this folder between two opens.

**The version is the versions of the three files in one text.** A client treats it as opaque and sends it back. A new grant with it fails when one of the files changed, thus a page never puts the genes of one version beside the cells of another one. A folder that lost a file is a change for a client with a version (409), and no matrix for a client with none (400). Each part has the limits of the version of a file: a write that keeps the size and sets the old time back is not seen.
