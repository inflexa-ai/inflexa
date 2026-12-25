# Design

## Decisions

**The check does not change the form.** The host finds a file by its exact path, thus a different form can name no file or a different file. Two names that differ only in their form stay two targets, because the comparison of a message that the app sends again reads the exact text.
