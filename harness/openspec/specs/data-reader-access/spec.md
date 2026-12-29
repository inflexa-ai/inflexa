# data-reader-access Specification

## Purpose

The data reader reads files that anyone can make. This capability says who can ask it for a file, what a hostile file can reach, and what the reader records.

## Requirements

### Requirement: Only a grant opens a file

The reader SHALL answer a read only with a grant that a host signed for the data reader, that has not expired, that lives at most 5 minutes, and that names the files of one artifact, each with its exact version, its size, and its signed download. The reader SHALL take the address of the storage only from the grant. It SHALL hold no credential of a storage and no secret of the host.

#### Scenario: A valid grant
- **WHEN** a client sends a read with a grant that is valid
- **THEN** the reader reads only the file versions that the grant names

#### Scenario: A grant that is not valid
- **WHEN** the grant is missing, has a wrong signature, names no algorithm or another one, or is for another service
- **THEN** the answer is 401 `grant_invalid`, and the reader sends no request to the storage

#### Scenario: An expired grant
- **WHEN** the grant has expired
- **THEN** the answer is 401 `grant_expired`, and the client can ask the host for a new one

#### Scenario: A new signing key
- **WHEN** the host signs with a key that the reader has not seen
- **THEN** the reader fetches the public keys again, at most one time in 10 seconds, and answers the read

#### Scenario: A key that is still unknown
- **WHEN** the key of a grant is not in the set, and the last fetch was less than 10 seconds ago
- **THEN** the answer is 503 `busy` with the time to wait, and not `grant_invalid`

#### Scenario: A key that the host removed
- **WHEN** a grant has a key that the host removed from the set more than 300 seconds ago
- **THEN** the answer is 401 `grant_invalid`

#### Scenario: A client that goes away during the fetch of the keys
- **WHEN** a client with an unknown key ends its request while the reader fetches the keys
- **THEN** the fetch runs to its end, and each other client gets the same answer as when no client goes away

#### Scenario: A link-local address
- **WHEN** the address of a storage is link-local, or its name leads to such an address at the time of the connection
- **THEN** the reader opens no connection, and the answer is 502 `storage_failed`

#### Scenario: An `http` address outside of a private network
- **WHEN** an `http` address, or the address that its name leads to at the time of the connection, is not in a private network of IPv4, and its origin is not the one of the key set
- **THEN** the reader opens no connection, and the answer is 502 `storage_failed`

#### Scenario: An `http` address at the origin of the key set
- **WHEN** an `http` address has the scheme, the host, and the port of the address of the key set, and it leads to loopback, to `0.0.0.0/8`, or to a private network of IPv4 at the time of the connection
- **THEN** the reader connects to it

#### Scenario: An `http` address on the machine of the reader
- **WHEN** an `http` address leads to loopback or to `0.0.0.0/8`, and its scheme, its host, or its port is not the one of the address of the key set
- **THEN** the reader opens no connection, and the answer is 502 `storage_failed`

#### Scenario: Another way to write the host of the key set
- **WHEN** an `http` address on the machine of the reader names the host of the key set with other capitals, with a final dot, or in another form of its IP address
- **THEN** the reader opens no connection, and the answer is 502 `storage_failed`

#### Scenario: No port and the default port
- **WHEN** one of the two addresses has no port and the other one has port 80, with the same host and `http`
- **THEN** they have the same origin

#### Scenario: A key set over `https`
- **WHEN** the address of the key set has `https`, and an address with `http` or `https` leads to loopback or to `0.0.0.0/8`
- **THEN** the reader opens no connection, also when the host and the port are the same, and also for the key set

#### Scenario: An `https` address on the machine of the reader
- **WHEN** an `https` address leads to loopback, to `0.0.0.0/8`, or to `::`
- **THEN** the reader opens no connection, with each address of the key set

#### Scenario: The name of the host leads to another address
- **WHEN** the origin of the key set has `http`, and its name leads to an address outside of loopback, `0.0.0.0/8`, and the private networks of IPv4
- **THEN** the reader opens no connection to it, neither for a range nor for the key set

#### Scenario: An `https` storage that does not prove its name
- **WHEN** the certificate of a storage does not prove its name
- **THEN** the reader sends no request, and the answer is 502 `storage_failed`

#### Scenario: A request of another type
- **WHEN** the `Content-Type` of a request is not `application/json`
- **THEN** the answer is 400 `bad_request`, thus a page of an unknown origin cannot start a read

#### Scenario: A request that is too large
- **WHEN** the body of a request is larger than 6 MB
- **THEN** the answer is 413 `bad_request`, and the reader does not read the rest

#### Scenario: A packed request
- **WHEN** a request has a `Content-Encoding`
- **THEN** the answer is 400 `bad_request`, because its length does not tell what it takes

#### Scenario: Large requests that do not end
- **WHEN** 8 requests above 1 MB are on their way, and one more comes
- **THEN** its answer is 503 `busy`, and the requests up to 1 MB still get their answers

### Requirement: A read ends before its grant

The reader SHALL stop a read 1 second before the end of its grant. When the reader enforces the deadline, it SHALL cancel pending storage work. File data leaves the reader when the operating system accepts it into the socket.

#### Scenario: A grant that ends during a read
- **WHEN** the deadline interrupts an authorized read before the reader prepares the success response
- **THEN** the reader sends no request to the storage after the end of the grant, and the answer is 401 `grant_expired`

#### Scenario: A grant that ends while the answer leaves
- **WHEN** the deadline interrupts a prepared success response
- **THEN** the reader aborts the connection and discards bytes still buffered in its transport

#### Scenario: The service stops for a moment
- **WHEN** event-loop delays and forward clock corrections exceed the one-second margin
- **THEN** the reader can enforce the deadline after grant expiry

### Requirement: The version of the file stays the same

Each range that the reader fetches SHALL be exactly the asked range of the version of the grant, with the declared full size. The reader SHALL follow no redirect.

#### Scenario: The file changes between two ranges
- **WHEN** the storage answers that the version no longer exists, refuses the condition of the version, or gives another full size
- **THEN** the read ends with `file_changed`, and no mixed answer goes out

#### Scenario: The storage ignores a range
- **WHEN** the storage answers a range with the whole file
- **THEN** the reader ends the transfer and answers `storage_failed`

### Requirement: A hostile file reaches nothing

The code that decodes a file SHALL run in a process of its own for each read. This process SHALL have no way to open a file, to open a network connection, to start a program, or to see the environment of the service. It SHALL get bytes only from the file versions of the grant. When the platform refuses the lock that takes these ways away, the reader SHALL say so in one line of its log and SHALL start, unless its host requires the lock. A host that requires it SHALL get a reader that does not start and says why. The process of a read then has no lock, but it SHALL keep an empty environment and its own limits of memory and time. A process that it starts can stay after the read. The reader SHALL NOT start with a lock that does not hold.

#### Scenario: A file that names another file
- **WHEN** an HDF5 file stores its map as external data in `/etc/passwd`
- **THEN** the answer is `unsupported`, and no byte of `/etc/passwd` goes out

#### Scenario: The platform refuses the lock
- **WHEN** the platform refuses the lock of the process
- **THEN** the log has one line that says so, the reads give the same answers, and a read that takes too much memory or time still ends alone

#### Scenario: A host that requires the lock
- **WHEN** a host sets `LOCK=required`, and the platform refuses the lock
- **THEN** the service does not start, and it says why

#### Scenario: A lock that does not hold
- **WHEN** the platform says that the lock is there, but the process can still open a file, or the lock fails for another reason than a refusal
- **THEN** the service does not start and says why

### Requirement: One file does not stop the others

A read SHALL end after 20 seconds, and its process SHALL have a limit of 1 GiB of memory. For a file that is named as an R file, the limit SHALL be 3 GiB, or what the machine has for one read when that is less, and never below 1 GiB. When a decoder crashes, does not end, or takes too much memory, only its own read SHALL fail. A read SHALL end when its client goes away.

#### Scenario: Four hostile files and one good one
- **WHEN** one file crashes the decoder, one never ends, one asks for 4 GiB, and one has a loop in its index, while a good file is read
- **THEN** the good read succeeds, and each hostile read gives `unsupported` or `too-large`

#### Scenario: The person closes the view
- **WHEN** a client ends its request during a read
- **THEN** the process of the read ends, and no more ranges are fetched

### Requirement: Each read leaves one log line

The reader SHALL write one JSON line for each read with: the kind of the read, the format, the layout of the matrix or of the pixels, the counts of cells, the bytes and requests to the storage, the bytes of the answer, the time in the storage, in the decoder, and in total, the memory, and the result with its reason. When a read is refused with `too-large` before the reader knows the format, the format SHALL come from the file name. The line SHALL hold no address, grant, file name, column name, feature name, or name of an image or a channel.

#### Scenario: A gene that is refused
- **WHEN** a read of a gene is refused with `too-large`
- **THEN** its line has the layout of the matrix, the bytes that the read needed, and the reason

#### Scenario: A file that is refused for its size
- **WHEN** a read of `study.RDS` is refused with `too-large` before the reader sees its content
- **THEN** its line has the format `rds`, and no other part of the name

#### Scenario: A tile that the reader made
- **WHEN** a read asks for a tile of a level that the file does not have
- **THEN** its line says that the reader made the pixels, and holds no name from the file

### Requirement: The browser can call the reader

The reader SHALL permit browser calls only from the origins of its settings.

#### Scenario: Another origin
- **WHEN** a page of an origin that is not in the settings sends a read
- **THEN** the browser gets no permission to read the answer

### Requirement: The host chooses where the reader listens

The reader SHALL listen only on the IP address of its settings, and on each address of its machine when the settings name none.

#### Scenario: Only the same machine
- **WHEN** the setting is `127.0.0.1`
- **THEN** a client on the same machine reaches the reader, and a client on the network cannot connect to its port

#### Scenario: No address in the settings
- **WHEN** the settings name no address
- **THEN** the reader listens on each address of its machine

#### Scenario: A setting that is not an IP address
- **WHEN** the setting is empty, is not one IP address, or names an interface, as `::%1` does
- **THEN** the service does not start and says why

### Requirement: The reads fit the machine

The reader SHALL run at most 8 reads at the same time, and only as many as the memory of its machine or of its container holds, with the limit of each read. A read that finds no room SHALL wait in the order of its arrival, and SHALL end no other read. After 5 seconds the reader SHALL answer 503 `busy`. A read that this machine can never hold SHALL give `too-large` at once.

#### Scenario: A read of R on a busy machine
- **WHEN** a machine has room for four small reads, three of them run, and a read of an R file arrives
- **THEN** the read of R waits, the three reads end as usual, and then the read of R starts

#### Scenario: Small reads do not pass a waiting read
- **WHEN** a read of R waits for room, and more small reads arrive
- **THEN** they start after the read of R

#### Scenario: A machine that is small for R
- **WHEN** the machine has 2 GiB, and a client reads an R file that fits, and then one that needs more memory
- **THEN** the first one opens with the same answer as on a larger machine, the second one gives `too-large`, and the next read works

### Requirement: The name and the content agree

The memory of a read SHALL come from the name of the file in the grant, before the reader sees a byte. When the content is of R and the name is not, or the name is of R and the content is not, the answer SHALL be `unsupported`.

#### Scenario: An R file with the name of an H5AD file
- **WHEN** a file with the name `study.h5ad` has the content of an RDS file
- **THEN** the answer is `unsupported`, and the read had no more than 1 GiB

### Requirement: The same image runs as a function

The image SHALL answer the calls of a function URL of AWS Lambda as the service answers the same requests over HTTP.

#### Scenario: A call of a function
- **WHEN** the image runs as a function, and a function URL gets a `POST /read` with no grant
- **THEN** the answer is 400 `bad_request`, as from the service

#### Scenario: A read through a function
- **WHEN** the function streams its answers, and a function URL gets a read with a valid grant
- **THEN** the answer has the status, the headers, and the bytes that the service gives

#### Scenario: Another place than Lambda
- **WHEN** the image starts as a service
- **THEN** nothing starts the adapter

### Requirement: The files that a read can use

A read SHALL use only the first file of its grant, except for these kinds. A slide in a folder and a matrix folder of 10x can use each file of the grant. A genome file can use the second file, which is its index. A volume uses each slice of its series, and the last file when the read has a mask. The version and the size of each used file SHALL be the ones of the grant. A grant SHALL name at most 1,000 files.

#### Scenario: A grant with two files
- **WHEN** a grant has an H5AD file and a second file
- **THEN** the reader asks the storage only for the first one

#### Scenario: Another file beside an index
- **WHEN** a grant has an H5AD file and then a BAI
- **THEN** the facts are the ones of the H5AD file alone

#### Scenario: A member that changed
- **WHEN** a data file of a slide has another version than the grant names
- **THEN** the read is 409 `file_changed`

#### Scenario: A series of slices
- **WHEN** a grant has the 236 slices of a series and a mask
- **THEN** one read measures the scan in the mask
