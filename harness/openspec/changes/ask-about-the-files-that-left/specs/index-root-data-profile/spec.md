## ADDED Requirements

### Requirement: A look at a protected index root names the index roots whose words wait

After each look at an index root that its host protects, the harness MUST give the host the open index roots that a file left for this one, and whose words no attempt claimed. The host starts their profiles. It MUST give them also when the attempt of the protected index root has nothing to do. It MUST NOT call the host with no index root. A failure of the host MUST be logged and MUST NOT fail the look, and the next look MUST name them again.

#### Scenario: A file that moves into a protected index root
- **GIVEN** a described file of the open index root `src1`
- **WHEN** it moves to the protected index root `src2`, and the look at `src1` comes before the look at `src2`
- **THEN** the look at `src2` names `src1` to the host

#### Scenario: The other order
- **GIVEN** the same move
- **WHEN** the look at `src2` comes first
- **THEN** the attempt of `src1` finds its waiting words itself

#### Scenario: Words that an attempt claimed
- **GIVEN** waiting words of `src1` that an attempt claimed
- **WHEN** a look at `src2` runs again
- **THEN** it does not name `src1`
