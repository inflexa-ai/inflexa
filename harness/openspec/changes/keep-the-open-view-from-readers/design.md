# Design

## Decisions

**The view leaves the display, for each reader.** The agent reads the view, and no screen shows it. A check of the file for each reader at each read of a transcript would need the session of the reader in the store and in the stream. The app has no use for the answer.

**The type keeps the view out.** A frame, a chat message, and a stored display take `AttachedReference`, which has no view. Thus a new path to a reader does not compile with a view in it. The schema of a stored message and of a frame drops a view at the read.

**The names of the other tabs leave the contract.** The person does not look at those tabs, and the agent has no use for them. The alternative is a path beside each name, with a decision for each one. That is more contract for a text that nobody reads.

**The notes are a closed list, and the wire stays text.** The contract applies the list at each parse, thus a stored message obeys it too. The app and the host cut with one function, thus most notes come from it. The list also has the note of a chart that the agent drew before. A note that is not in the list becomes the note about earlier notes, thus the agent still knows that something is missing. A view never refuses a message, thus a strict schema for the notes is not possible: it would cost the open tab.

**The model gets the same record as before.** The record holds the open tab, the screen, and the notes. The paths of the open tab decide it.
