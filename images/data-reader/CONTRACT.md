# Contract of the data reader

The read is between an app and the reader. The grant is between a host and the reader. All numbers are little-endian.

## The read: app to reader

`POST /read`, `Content-Type: application/json`, with a body of at most 1 MB

```ts
type ReadRequest = {
  grant: string
  /** The most cells of an answer, 1 to 500,000. */
  limit: number
  /** Only the cells inside of the rectangle, with its edges. */
  region?: { map: string; x: [number, number]; y: [number, number] }
  read:
    | { kind: 'facts' }
    | { kind: 'map'; map: string }
    | { kind: 'column'; column: string }
    | { kind: 'feature'; feature: string; part: number } // 0 to featureParts - 1
    | { kind: 'features'; text: string } // 1 to 200 characters
}
```

### The answers

`facts` and `features` are `application/json`:

```ts
type Facts = {
  viewer: 'cells' // later also 'tiles', 'spectra', 'contacts', 'table', 'summary', each with its own facts and reads
  cells: number    // in the file
  matching: number // in the region, or equal to cells
  shown: number    // min(matching, limit)
  features: number
  featureParts: number // 0: a gene of this file is too large to read
  maps: { name: string; axes: { x: string; y: string } }[]
  columns: { name: string; kind: 'groups' | 'values' }[]
}
type Features = { names: string[] } // at most 50
```

`map`, `column`, and `feature` are `application/octet-stream`: the length of the header (`uint32`), the header (UTF-8 JSON), zeros up to a multiple of 8 bytes, and then each array at the next multiple of 8 bytes.

```ts
type Header = {
  cells: number; matching: number; shown: number
  names?: string[] // a column of groups
  arrays: { name: string; type: 'i1' | 'i2' | 'i4' | 'f4' | 'f8'; length: number }[]
}
```

| Read | Arrays |
| --- | --- |
| `map` | `x`, `y`: `f4`, `shown` entries |
| `column` of groups | `codes`: `i1`, `i2`, or `i4`, with -1 for no group. The names are in the header |
| `column` of values | `values`: `i1`, `i2`, `i4`, `f4`, or `f8`. A type that does not fit goes to `f8`, thus an integer above 2^53 is the nearest `f8`. A missing number is `NaN`, thus `f4` or `f8` |
| `feature` | `values`, as for a column, only the entries of the part |

### Which cells

1. `rows` is the list of the cells in the order of the file that are inside of the region, or all cells. A cell whose coordinate is `NaN` is in no region.
2. `m` is the length of `rows`, and `s` is `min(m, limit)`. Entry `i` of an answer is the cell `rows[floor(i * m / s)]`, for `i` from 0 to `s - 1`. Thus an answer has exactly `s` entries, spread over the whole file.
3. Part `p` of `k` of a feature has the entries from `floor(p * s / k)` up to and without `floor((p + 1) * s / k)`.

`featureParts` is for the limit and the region of its own request. The client sends the same two with each part.

### The errors

JSON `{ "error": string }`. Only the marked ones are worth a new try.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400, 413 | `bad_request` | the request does not have this form or this `Content-Type`, or it is larger than 1 MB |
| 401 | `grant_expired` | **again**, with a new grant. A grant can also end during a read. See "The end of a grant" |
| 401 | `grant_invalid` | the grant is missing or not valid |
| 404 | `not_found` | no such map, column, or feature |
| 409 | `file_changed` | open the file again |
| 422 | `too-large`, `unsupported` | the reader cannot show this file, and a new try gives the same answer |
| 502 | `storage_failed` | **again** |
| 503 | `busy` | **again**, after `Retry-After`. Also for a grant whose key the reader does not know yet |

### The end of a grant

A read starts only with a grant that has not ended. The reader stops the read 1 second before the grant ends. A piece of the answer that waits at that moment can still leave. The reader cancels pending storage work when it enforces the deadline. If the grant deadline interrupts the read before the reader prepares the success response, it returns 401 `grant_expired`. After preparation, it aborts the connection. A body shorter than its `Content-Length` is incomplete. To retry, obtain a new grant.

The property has these limits. The system can stop the service for a moment, and it can correct the clock. Event-loop delays, decoder cleanup, and forward clock corrections can delay completion past grant expiry. Data leaves the reader when the socket of the system takes it. Thus data that the socket has before the end can arrive later.

## The grant: host to app to reader

A host signs the grant after it checked the right of the person. It is a JWT, signed with RS256, with a `kid` of a key set that the host publishes only for this purpose:

```json
{
  "aud": "data-reader",
  "iat": 1798000000,
  "exp": 1798000300,
  "files": [
    {
      "path": "study.h5ad",
      "url": "https://storage.example/study.h5ad?signature=...",
      "headers": { "If-Match": "\"9b2c...\"" },
      "size": 802000000
    }
  ]
}
```

- `exp` is at most 300 seconds after `iat`. The reader refuses a longer grant. The signed download ends at `exp` or later.
- `files` has 1 to 200 entries: one for a file, and all members for a dataset. `path` is relative to the artifact, with no `..`, no backslash, and no control character. The first entry is the file that the person opened, or the entry point of the dataset.
- `url` and `headers` are a signed download of one exact version. The host is responsible for the address. An `http` address must be in a private network of IPv4 (10.0.0.0/8, 172.16.0.0/12, or 192.168.0.0/16). It can be the machine of the reader (loopback) only when `GRANT_KEYS_URL` is on this machine too. Each other storage needs `https`, with a certificate that proves its name. The reader connects to no link-local address. The reader sends exactly these headers and `Range`.
- The grant names no format. The reader finds it from the content and the name.
- The reader knows the key set from the setting `GRANT_KEYS_URL`. For a `kid` that it does not know, it fetches the set again, at most one time in 10 seconds. A new key can thus sign at once. It also fetches a set again that is older than 300 seconds. A key that the host removed thus opens nothing after this time.

A range must give 206 with a `Content-Range` that is exactly the asked range of `size` bytes. A 404 or a 412, or another full size, is `file_changed`. Each other answer is `storage_failed`.

[`tests/fixtures`](./tests/fixtures) holds one grant that a test key signed, and its key set. A host can use the same two files in its own tests.
