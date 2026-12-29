## ADDED Requirements

### Requirement: The contacts between two places as numbers

A read `pairs` SHALL name a resolution and 1 to 50 parts of the map, each with at most 1,000,000 values. For each part the answer SHALL have the count of the values, the count of the ones with a contact, the sum, and the highest value with its bins. When the file has weights, the answer SHALL also have the mean and the highest value with the weights, over the bins that have one. A contact SHALL count one time, also when both halves of the map have it in the part.

#### Scenario: A part over the diagonal
- **WHEN** a part has the same bins as columns and as rows
- **THEN** the sum is the one of the stored contacts between these bins, and no contact counts two times

#### Scenario: A part that is too large
- **WHEN** a part has more than 1,000,000 values
- **THEN** the answer is 422 `too-large`
