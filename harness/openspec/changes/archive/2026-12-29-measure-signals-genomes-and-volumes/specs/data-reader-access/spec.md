## MODIFIED Requirements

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
- **WHEN** the body of a request is larger than 4 MB
- **THEN** the answer is 413 `bad_request`, and the reader does not read the rest

#### Scenario: A packed request
- **WHEN** a request has a `Content-Encoding`
- **THEN** the answer is 400 `bad_request`, because its length does not tell what it takes

#### Scenario: Large requests that do not end
- **WHEN** 8 requests above 1 MB are on their way, and one more comes
- **THEN** its answer is 503 `busy`, and the requests up to 1 MB still get their answers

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
