# Design

## Decisions

**The functions of the redaction read the forms, and not their callers.** Thus a caller cannot forget it.

**The search finds places, and one step removes them.** It finds the places of the secrets in the text and in its composed form, and each place of the composed form has its place in the text. Places that overlap are one secret. The alternative, one replacement after the other, changes the text that the second search reads.

**The search runs again after a removal, until it finds nothing.** It stops after 8 rounds. A text that still holds a secret then goes as a whole, thus the time has a bound, and nothing stays.

**The composed form has no control character.** It is the form that the thread stores.

**A text with no secret comes back as it is.** A path and an entry of the memory keep their form, and a caller can compare the result with the text to find a secret.
