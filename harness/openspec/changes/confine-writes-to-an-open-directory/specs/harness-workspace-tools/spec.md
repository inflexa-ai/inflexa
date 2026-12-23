## MODIFIED Requirements

### Requirement: The mutate seam refuses a symlink escape

The mutate seam MUST refuse a write whose real target escapes the write
prefix. The prefix check of `resolveForWrite` compares path strings, and a
symbolic link can turn an in-prefix string into an out-of-prefix target. The
real write prefix is the relative path of the working directory below the real
root of the workspace. Thus a symbolic link in place of the working directory,
or of a directory above it, does not move the prefix.

Before the byte-write, the seam MUST find the deepest ancestor of the resolved
path that exists, and compare the realpath of the target directory against the
real write prefix. Then the seam MUST open the target directory, prove that the
open directory is inside the real write prefix, and write through it. A script
that swaps a directory for a symbolic link after the check MUST NOT aim a byte
of the write outside the prefix, on Linux and on macOS. The temporary file MUST
be a new file, thus a link at its name does not aim the bytes elsewhere. A swap
during the write gives a refusal, or the write lands in the directory that the
seam proved.

If the target directory escapes the write prefix, the seam MUST refuse the write
with the `out_of_prefix` data variant. If the final component of the resolved
path is a symbolic link, the seam MUST refuse the write with the
`symlink_denied` data variant. The seam MUST make an absent parent directory
only inside the write prefix. Each refusal MUST be a data variant — never a
throw — and no bytes land.

#### Scenario: A symlinked ancestor that escapes the prefix is refused

- **GIVEN** a directory inside the working directory that is a symbolic link to
  a location outside the write prefix
- **WHEN** the model invokes `write_file` with a path under that directory
- **THEN** the realpath re-check refuses the write, the result is an
  `out_of_prefix` data variant, and no bytes land outside the prefix

#### Scenario: A working directory that is a symbolic link is refused

- **GIVEN** a step whose working directory, or the directory of its run, is a symbolic link to a directory under `data/inputs/`
- **WHEN** the model invokes `write_file` with a path in the working directory
- **THEN** the result is an `out_of_prefix` data variant, and the staged input stays unchanged

#### Scenario: A directory that is swapped during the write

- **GIVEN** a write whose bytes wait in the temporary file
- **WHEN** a script swaps the target directory for a symbolic link to a directory under `data/inputs/`
- **THEN** no byte lands under `data/inputs/`

#### Scenario: A directory that is swapped at any moment

- **WHEN** the target directory or the working directory becomes a symbolic link, right before or right after any file call that the landing makes itself
- **THEN** the result is `ok`, `out_of_prefix`, or `symlink_denied`, and only an `ok` has its bytes in the directory that the seam proved

#### Scenario: A link at the name of the temporary file

- **GIVEN** a hard link or a symbolic link to a staged input at the name of the temporary file of a write
- **WHEN** the write lands
- **THEN** the staged input stays unchanged

#### Scenario: A symlinked final component is refused

- **GIVEN** an in-prefix path whose final component is a symbolic link
- **WHEN** the model invokes `write_file` with that path
- **THEN** the tool result is a `symlink_denied` data variant, and no write
  occurs through the link

#### Scenario: A parent directory is made only inside the prefix

- **WHEN** a confined write names a path whose parent directories do not exist
- **THEN** the seam makes those directories inside the write prefix only, and
  the write then succeeds

#### Scenario: A link at the staged inputs that leads to itself

- **GIVEN** a symbolic link at `data/inputs` whose target is itself
- **WHEN** a chat writes `notes/a.md`, and then `data/inputs/a.md`
- **THEN** the first write lands, and the second one is `read_only`
