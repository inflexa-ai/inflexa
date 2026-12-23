# Tasks

## 1. The tests that fail first

- [x] 1.1 The form: a title is required on a file and a dataset, at most 60 characters, and refused on a group
- [x] 1.2 The store: write a note with a title, then read it through `queryFileNotes`
- [x] 1.3 A step and a profile: the title of the submission reaches the stored note and the embedded text

## 2. The change

- [x] 2.1 The migration `20261224140000` adds the nullable column and extends the check of the target (database task)
- [x] 2.2 `NoteTargetSchema` with the words for the agent, `notedTargetOf`, and its inverse for the replay
- [x] 2.3 `state/file-notes.ts` writes and reads the title
- [x] 2.4 The embedded text of an item holds the title
- [x] 2.5 The doc of `FileNote.title` says what the store does now

## 3. Proof

- [x] 3.1 The eval cases `notes-*` before and after, with the tokens
- [x] 3.2 One real note of a step, before and after
