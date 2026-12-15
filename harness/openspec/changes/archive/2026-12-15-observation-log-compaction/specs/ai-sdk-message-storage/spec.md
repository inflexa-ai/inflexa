# Spec Delta

## MODIFIED Requirements

### Requirement: A compaction marks its messages

The harness MUST mark a compaction marker with these values in the harness `providerOptions` namespace:

- the kind `observation`
- the id of the compaction
- the trigger, `turn-start` or `mid-turn`
- `tokensBefore`, the input tokens of the last request before the compaction
- the duration of the compaction

A marker carries no figure of the new view, because no request reported one yet. A marker from before this change has no trigger, and it carries an estimate of the new view. The helper MUST still read such a marker, and it MUST ignore that estimate.

The harness writes no drop marker, no summary marker, and no exchange message. Older harness versions wrote them into stored threads. Thus the helper MUST still read a drop marker with the count of the turns that the view keeps, a summary marker with its figures, and the id of the compaction on each message of an exchange.

The text of an observation marker is a header line and then the full log. A pure helper MUST give the log of a marker: the text after the header of an observation marker, and the whole text of a summary marker.

A marker MUST carry the synthetic marker, and so does the stored request of an older exchange. Thus no turn-boundary reader reads one of them as a user start. They MUST NOT carry the record marker, because the display shows a marker through its own divider and shows no exchange message.

A mark on an assistant message MUST merge into the harness namespace, and it MUST keep each other namespace. Thus a signed thinking signature in the `anthropic` namespace survives the mark.

A pure helper set MUST make each mark and read it back. A message without the keys MUST read as no marker and as no exchange message. A provider reads only its own namespace, thus the keys ride in the stored row and never reach the wire.

#### Scenario: A marker round-trips

- **GIVEN** an observation marker that the store appended
- **WHEN** the row is read back and the helpers read it
- **THEN** it gives the kind `observation`, the id, the trigger, `tokensBefore`, the duration, and the log

#### Scenario: An older marker reads with no trigger

- **GIVEN** a stored summary marker with no trigger and with an estimate of the new view
- **WHEN** the helper reads the row
- **THEN** it gives a summary marker with no trigger and no estimate of the new view

#### Scenario: A stored summary marker gives its text as the log

- **GIVEN** a stored summary marker
- **WHEN** the helper reads its log
- **THEN** it gives the whole text of the marker

#### Scenario: A stored drop marker still reads

- **GIVEN** a stored drop marker that keeps 4 turns
- **WHEN** the helper reads the row
- **THEN** it gives the kind `drop` and 4 kept turns

#### Scenario: A marker opens no turn

- **GIVEN** a stored turn that holds an exchange and a marker after its user message
- **WHEN** the view rule or the tail retract looks for a turn boundary
- **THEN** the boundary is the user message, and neither the marker nor the request of the exchange is a boundary

#### Scenario: A mark keeps the signature

- **GIVEN** an assistant message with a reasoning part that carries an `anthropic` signature
- **WHEN** the harness marks the input tokens of its request on the message
- **THEN** the marked message carries the figure and the same signature

#### Scenario: A plain message is no marker

- **WHEN** the helpers read a message with no harness keys
- **THEN** they give no marker and no exchange id

#### Scenario: The marks never reach the wire

- **GIVEN** a request whose messages hold an observation marker
- **WHEN** the Anthropic provider renders the request
- **THEN** the body holds the text of the marker, and no key of the harness namespace
