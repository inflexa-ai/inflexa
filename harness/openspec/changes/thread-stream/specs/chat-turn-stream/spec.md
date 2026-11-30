# Spec Delta

## ADDED Requirements

### Requirement: A reader reads a turn from an offset

`ChatTurns.read(turnId, { offset? })` MUST start at the given frame offset of the turn stream, and it MUST yield no frame before the offset. Each frame that the reader yields MUST carry its offset. A read with no offset MUST start at the first frame.

#### Scenario: A read from the middle

- **GIVEN** a turn whose stream holds 20 frames
- **WHEN** the host reads from the offset of the twelfth frame
- **THEN** the read yields the frames from the twelfth one, each with its offset
