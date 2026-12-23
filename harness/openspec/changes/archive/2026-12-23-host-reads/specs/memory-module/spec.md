# Spec Delta

## ADDED Requirements

### Requirement: About me gives pages of the active preferences

`readView("about-me")` MUST take a limit, and MUST give at most that many active preferences, the newest first, with `nextCursor`. The limit MUST be clamped to 1 to 200. `nextCursor` MUST be `null` on the last page. A preference that a later one replaced or dropped MUST NOT be on a page, and MUST NOT count toward the limit. A cursor that does not decode MUST give the error `invalid_cursor`.

#### Scenario: The pages hold each active preference one time

- **GIVEN** seven active preferences and three replaced ones
- **WHEN** a host reads each page with a limit of 3 and the cursor of the page before
- **THEN** the pages hold 3, 3, and 1 preferences, the newest first, and none of the replaced ones

#### Scenario: A new preference between two pages

- **GIVEN** a cursor of the first page
- **WHEN** the person states a new preference, and a host reads with the cursor
- **THEN** the page is the same as before the new preference

#### Scenario: A bad cursor

- **WHEN** a host reads with a cursor that does not decode
- **THEN** the view gives the error `invalid_cursor`, and no preference

### Requirement: Each read of the preferences has a bound

The harness MUST select the active preferences in the database. The memory card MUST read only the preferences that it shows. A recall of the preferences MUST rank at most the newest 1,000.

#### Scenario: The card of a person with many preferences

- **GIVEN** 30 active preferences and 30 replaced ones
- **WHEN** a fresh turn reads its card
- **THEN** the card holds the newest 20 active preferences, the oldest of them first

#### Scenario: A recall with the replaced preferences

- **GIVEN** a preference that a later one replaced
- **WHEN** a recall asks for the inactive entries too
- **THEN** the hits can hold the replaced preference, and a recall that does not ask for them never holds it

## MODIFIED Requirements

### Requirement: Typed read views serve Evidence, Catching up, and About me

`readView` MUST return typed view models (not prose): `"evidence"` (read-only goals, open questions, confirmed findings with run refs, contested pairs; no suggested goals or actions), `"catching-up"` (goal chain, run count, confirmed/open counts, new entries since `since`, latest confirmed finding), and `"about-me"` (a page of the active user preferences for `(orgId, userId)`).

#### Scenario: Evidence view is read-only and separates confirmed from contested

- **GIVEN** an analysis with one high-confidence finding, one unconfirmed medium finding, one low-confidence finding, one contested pair, and two open questions
- **WHEN** `readView("evidence")` is called
- **THEN** `confirmedFindings` contains only the high-confidence finding, `contestedPairs` contains the contested pair, `openQuestions` contains the two questions, and the low-confidence finding is absent

#### Scenario: Catching-up view summarizes changes since a timestamp

- **GIVEN** an analysis with two completed runs, one active goal, and one confirmed finding
- **WHEN** `readView("catching-up")` is called with a `since` timestamp before the latest finding
- **THEN** it returns the active goal chain, confirmed and open counts, non-zero `newEntriesSince`, and the latest confirmed finding
