# Spec Delta

## REMOVED Requirements

### Requirement: Working memory holds the lasting facts across a compaction

**Reason**: A compaction is now a pass of the observation log on a small model, and no exchange of the chat agent runs. The observation log keeps the facts of the messages that a pass reads, and the working-memory record after each marker gives the current render.
**Migration**: None. The agent keeps its working memory with `update_working_memory` during its turns.
