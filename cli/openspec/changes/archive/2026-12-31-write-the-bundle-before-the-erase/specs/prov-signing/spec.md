## MODIFIED Requirements

### Requirement: The first write of the key is atomic and durable

The system SHALL write a new key so that the key file is absent or complete at each moment, and the process that makes the key SHALL sync the file before the file gets its name, and the folder of the file (on a platform that can sync a folder) before that process signs. On macOS, the sync of the folder SHALL empty the cache of the drive, because a plain sync stops there. A volume that has no such flush gets the plain sync. A file system that answers the plain sync of a folder with `EINVAL` has no sync of a folder, and no new try changes that, thus this answer SHALL NOT be an error. Each other failure of a sync is an error of the write. A process that found no key file SHALL sign nothing before a good sync of the folder, also when another call of the same process or another process made the key. After a sync that failed, it SHALL sync the folder again, and it MUST NOT remove the key, because another process can use it already. When more processes start at the same time with no key file, each SHALL use the one key that the file holds.

#### Scenario: The sync of the folder fails

- **WHEN** the key file gets its name, and the sync of its folder fails
- **THEN** each call of the process gives an error and signs nothing until a sync of the folder is good, and then it uses the key of the file

#### Scenario: A file system with no sync of a folder

- **WHEN** the file system answers the sync of the folder of the key file with `EINVAL`
- **THEN** the process uses the key of the file

#### Scenario: Another load makes the key

- **WHEN** a load of a process found no key file, and another process or another load then makes the key
- **THEN** no load of the process gives that key before a sync of the folder is good

#### Scenario: A kill during the first write

- **WHEN** the process is killed before the key file has its name
- **THEN** no key file exists, and the next start makes a key

#### Scenario: A kill after the key file has its name

- **WHEN** the process is killed directly after the key file has its name
- **THEN** the file holds a complete key, and the next start loads it

#### Scenario: Two processes at the first start

- **WHEN** two processes find no key file at the same time
- **THEN** both use the key that the file holds
